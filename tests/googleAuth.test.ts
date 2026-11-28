import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuthSession, SessionExpiredError, SILENT_RENEWAL_TIMEOUT_MS } from '../src/auth/googleAuth';
import { GmailRestTransport } from '../src/gmail/client';
import { NewsletterAppView } from '../src/ui/appView';

interface PendingTokenRequest {
  prompt?: string;
  hint?: string;
  grant: (token: string, expiresInSec?: number) => void;
  fail: (type?: string) => void;
}

/**
 * Fake Google Identity Services token client. Each requestAccessToken call is
 * queued until the test grants or fails it (or `autoGrant` answers it).
 */
class FakeGis {
  requests: PendingTokenRequest[] = [];
  autoGrant: ((req: PendingTokenRequest) => void) | null = null;

  install(): void {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient: (config) => ({
            requestAccessToken: (override) => {
              const req: PendingTokenRequest = {
                prompt: override?.prompt,
                hint: override?.hint,
                grant: (token, expiresInSec = 3600) =>
                  config.callback({ access_token: token, expires_in: expiresInSec }),
                fail: (type = 'popup_failed_to_open') => config.error_callback?.({ type }),
              };
              this.requests.push(req);
              this.autoGrant?.(req);
            },
          }),
          revoke: (_token, done) => done?.(),
        },
      },
    };
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let gis: FakeGis;

beforeEach(() => {
  gis = new FakeGis();
  gis.install();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.google;
  document.body.innerHTML = '';
});

/** Signed-in session whose token is already inside the renewal margin. */
async function signedInWithExpiringToken(): Promise<GoogleAuthSession> {
  const auth = new GoogleAuthSession('client.apps.googleusercontent.com');
  const signIn = auth.requestInteractiveSignIn();
  gis.requests[0].grant('token-1', 10);
  await signIn;
  auth.setUserEmailHint('reader@example.com');
  gis.requests = [];
  return auth;
}

describe('GoogleAuthSession token renewal', () => {
  it('concurrent callers with an expiring token share one silent renewal', async () => {
    const auth = await signedInWithExpiringToken();

    const tokens = Promise.all([auth.getValidAccessToken(), auth.getValidAccessToken(), auth.getValidAccessToken()]);
    await flush();
    expect(gis.requests).toHaveLength(1);
    expect(gis.requests[0]).toMatchObject({ prompt: '', hint: 'reader@example.com' });

    gis.requests[0].grant('token-2');
    expect(await tokens).toEqual(['token-2', 'token-2', 'token-2']);
    expect(await auth.getValidAccessToken()).toBe('token-2');
    expect(gis.requests).toHaveLength(1);
  });

  it('a burst of 401s for the same token renews once; a late 401 for the old token reuses the new one', async () => {
    const auth = new GoogleAuthSession('client.apps.googleusercontent.com');
    const signIn = auth.requestInteractiveSignIn();
    gis.requests[0].grant('token-1');
    await signIn;
    auth.setUserEmailHint('reader@example.com');

    const renewed = Promise.all([auth.handleUnauthorized('token-1'), auth.handleUnauthorized('token-1')]);
    await flush();
    expect(gis.requests).toHaveLength(2);
    gis.requests[1].grant('token-2');
    expect(await renewed).toEqual(['token-2', 'token-2']);

    expect(await auth.handleUnauthorized('token-1')).toBe('token-2');
    expect(gis.requests).toHaveLength(2);
  });

  it('when silent renewal fails, callers get SessionExpiredError and the UI is told once', async () => {
    const auth = await signedInWithExpiringToken();
    const listener = vi.fn();
    auth.onReauthRequired(listener);

    const results = Promise.allSettled([auth.getValidAccessToken(), auth.getValidAccessToken()]);
    await flush();
    gis.requests[0].fail();
    const settled = await results;

    expect(settled.every((r) => r.status === 'rejected' && r.reason instanceof SessionExpiredError)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a silent renewal that never answers times out instead of hanging every request', async () => {
    const auth = await signedInWithExpiringToken();
    const listener = vi.fn();
    auth.onReauthRequired(listener);
    vi.useFakeTimers();

    const result = auth.getValidAccessToken().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(SILENT_RENEWAL_TIMEOUT_MS + 1);
    expect(await result).toBeInstanceOf(SessionExpiredError);
    expect(listener).toHaveBeenCalledTimes(1);

    // The failed renewal is not cached: the next call tries again.
    void auth.getValidAccessToken().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(gis.requests).toHaveLength(2);
  });

  it('reauthenticate asks for the same account', async () => {
    const auth = await signedInWithExpiringToken();
    const pending = auth.reauthenticate();
    expect(gis.requests[0]).toMatchObject({ prompt: '', hint: 'reader@example.com' });
    gis.requests[0].grant('token-3');
    expect(await pending).toBe('token-3');
  });
});

describe('GmailRestTransport 401 handling', () => {
  it('passes the rejected token to onUnauthorized and retries with the new one', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization')!;
      seen.push(auth);
      return auth === 'Bearer fresh'
        ? new Response(JSON.stringify({ emailAddress: 'reader@example.com' }), { status: 200 })
        : new Response('', { status: 401 });
    });
    let current = 'stale';
    const onUnauthorized = vi.fn(async (rejected: string) => {
      expect(rejected).toBe('stale');
      current = 'fresh';
      return current;
    });
    const transport = new GmailRestTransport({
      getAccessToken: async () => current,
      onUnauthorized,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(await transport.getProfile()).toEqual({ emailAddress: 'reader@example.com' });
    expect(onUnauthorized).toHaveBeenCalledWith('stale');
    expect(seen).toEqual(['Bearer stale', 'Bearer fresh']);
  });
});

describe('session expired banner', () => {
  /** Minimal Gmail API that accepts only tokens in `valid`. */
  function stubGmail(valid: Set<string>, email = 'reader@example.com') {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      if (!valid.has(token)) return new Response('', { status: 401 });
      const path = String(url);
      const body = path.endsWith('/profile')
        ? { emailAddress: email }
        : path.includes('/labels')
          ? { labels: [] }
          : { messages: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('appears when renewal fails, and "Sign in again" restores the session and resyncs', async () => {
    const valid = new Set(['token-1']);
    const fetchMock = stubGmail(valid);
    gis.autoGrant = (req) => {
      if (req.prompt === 'select_account') req.grant('token-1');
    };

    const root = document.createElement('div');
    document.body.appendChild(root);
    new NewsletterAppView(root).mount();
    root.querySelector<HTMLButtonElement>('#btn-google-signin')!.click();
    await vi.waitFor(() => expect(root.querySelector('#btn-refresh')).not.toBeNull());
    expect(root.querySelector('.session-banner')).toBeNull();

    // Google revokes the token; silent renewal is refused.
    valid.clear();
    gis.autoGrant = (req) => req.fail();
    root.querySelector<HTMLButtonElement>('#btn-refresh')!.click();
    await vi.waitFor(() => expect(root.querySelector('.session-banner')).not.toBeNull());

    // The user signs in again (a click, so the popup is allowed).
    gis.autoGrant = (req) => {
      valid.add('token-2');
      req.grant('token-2');
    };
    const callsBefore = fetchMock.mock.calls.length;
    root.querySelector<HTMLButtonElement>('#btn-reauth')!.click();
    await vi.waitFor(() => expect(root.querySelector('.toast-bar')?.textContent).toBe('Synced with Gmail'));
    expect(root.querySelector('.session-banner')).toBeNull();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(gis.requests.at(-1)).toMatchObject({ prompt: '', hint: 'reader@example.com' });
  });

  it('signing in again as a different account starts a fresh session for that account', async () => {
    const accountByToken = new Map([['token-1', 'reader@example.com']]);
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      const email = accountByToken.get(token);
      if (!email) return new Response('', { status: 401 });
      const path = String(url);
      const body = path.endsWith('/profile') ? { emailAddress: email } : path.includes('/labels') ? { labels: [] } : { messages: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    gis.autoGrant = (req) => req.grant('token-1');

    const root = document.createElement('div');
    document.body.appendChild(root);
    new NewsletterAppView(root).mount();
    root.querySelector<HTMLButtonElement>('#btn-google-signin')!.click();
    await vi.waitFor(() => expect(root.querySelector('.account-pill')?.textContent?.trim()).toBe('reader@example.com'));

    accountByToken.clear();
    gis.autoGrant = (req) => req.fail();
    root.querySelector<HTMLButtonElement>('#btn-refresh')!.click();
    await vi.waitFor(() => expect(root.querySelector('#btn-reauth')).not.toBeNull());

    gis.autoGrant = (req) => {
      accountByToken.set('token-other', 'other@example.com');
      req.grant('token-other');
    };
    root.querySelector<HTMLButtonElement>('#btn-reauth')!.click();
    await vi.waitFor(() => expect(root.querySelector('.account-pill')?.textContent?.trim()).toBe('other@example.com'));
    expect(root.querySelector('.session-banner')).toBeNull();
    expect(root.querySelector('.toast-bar')?.textContent).toBe('Signed in as other@example.com');
  });
});
