/**
 * Google Identity Services (GIS) OAuth 2.0 Token Model wrapper.
 *
 * Requests only `https://www.googleapis.com/auth/gmail.modify`:
 * - Enough to read messages, toggle UNREAD / STARRED / INBOX, and manage
 *   hidden `NewsletterFeed/*` user labels.
 * - Cannot permanently delete messages (`https://mail.google.com/` is NOT requested).
 * - Keeps tokens strictly in memory (zero email or state persistence in Web Storage).
 */

export const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

export const DEFAULT_GOOGLE_CLIENT_ID =
  '1040938254276-065lhj3tlkl34gblvvour5d3arcvqv77.apps.googleusercontent.com';

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: GisTokenResponse) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => GisTokenClient;
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

export function resolveConfiguredClientId(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get('client_id')?.trim();
  if (fromQuery) return fromQuery;

  const envId = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim();
  if (envId) return envId;

  return DEFAULT_GOOGLE_CLIENT_ID;
}

export class GoogleAuthSession {
  private accessToken: string | null = null;
  private expiresAtMs = 0;
  private userEmailHint: string | undefined;
  private clientId: string;

  constructor(initialClientId: string) {
    this.clientId = initialClientId.trim();
  }

  getClientId(): string {
    return this.clientId;
  }

  setClientId(clientId: string): void {
    this.clientId = clientId.trim();
  }

  setUserEmailHint(email: string): void {
    this.userEmailHint = email;
  }

  isAuthenticated(): boolean {
    return Boolean(this.accessToken && Date.now() < this.expiresAtMs - 15_000);
  }

  private ensureGisLoaded(): NonNullable<NonNullable<Window['google']>['accounts']>['oauth2'] {
    const oauth2 = window.google?.accounts?.oauth2;
    if (!oauth2) {
      throw new Error(
        'Google Identity Services failed to load. Check your connection or content blocker for accounts.google.com.',
      );
    }
    return oauth2;
  }

  requestInteractiveSignIn(): Promise<string> {
    return this.requestToken({ prompt: 'select_account' });
  }

  async getValidAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.expiresAtMs - 30_000) {
      return this.accessToken;
    }
    // Attempt silent renewal if we have an email hint
    const renewed = await this.trySilentRefresh();
    if (renewed) return renewed;
    throw new Error('Session expired. Please sign in with Google again.');
  }

  async trySilentRefresh(): Promise<string | null> {
    if (!this.clientId || !this.userEmailHint) return null;
    try {
      return await this.requestToken({ prompt: '', hint: this.userEmailHint });
    } catch {
      return null;
    }
  }

  private requestToken(opts: { prompt: string; hint?: string }): Promise<string> {
    if (!this.clientId) {
      return Promise.reject(
        new Error('A Google OAuth 2.0 Web Client ID (*.apps.googleusercontent.com) is required.'),
      );
    }
    let oauth2: ReturnType<GoogleAuthSession['ensureGisLoaded']>;
    try {
      oauth2 = this.ensureGisLoaded();
    } catch (err) {
      return Promise.reject(err);
    }

    return new Promise<string>((resolve, reject) => {
      const client = oauth2!.initTokenClient({
        client_id: this.clientId,
        scope: GMAIL_MODIFY_SCOPE,
        callback: (resp) => {
          if (resp.error || !resp.access_token) {
            reject(new Error(resp.error_description || resp.error || 'Authorization was declined.'));
            return;
          }
          const ttlSec = typeof resp.expires_in === 'number' ? resp.expires_in : 3600;
          this.accessToken = resp.access_token;
          this.expiresAtMs = Date.now() + ttlSec * 1000;
          resolve(resp.access_token);
        },
        error_callback: (err) => {
          reject(new Error(err.message || err.type || 'OAuth popup closed before completing sign-in.'));
        },
      });

      client.requestAccessToken({
        prompt: opts.prompt,
        ...(opts.hint ? { hint: opts.hint } : {}),
      });
    });
  }

  signOut(): Promise<void> {
    const token = this.accessToken;
    this.accessToken = null;
    this.expiresAtMs = 0;
    this.userEmailHint = undefined;

    if (!token || !window.google?.accounts?.oauth2?.revoke) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      window.google!.accounts!.oauth2!.revoke(token, () => resolve());
    });
  }
}
