import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewsletterAppView } from '../src/ui/appView';

function flush(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mountApp(): { root: HTMLElement; view: NewsletterAppView } {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const view = new NewsletterAppView(root);
  view.mount();
  return { root, view };
}

const isInitialScreen = (root: HTMLElement) =>
  root.querySelector('#btn-google-signin') !== null && root.querySelector('.workspace') === null;

const isFeedScreen = (root: HTMLElement) => {
  const ws = root.querySelector('.workspace');
  return (
    ws !== null &&
    !ws.classList.contains('mobile-reading') &&
    root.querySelector('.list-pane') !== null &&
    root.querySelector('.reader-empty') !== null &&
    root.querySelector('iframe.reader-iframe') === null
  );
};

const isArticleScreen = (root: HTMLElement) => {
  const ws = root.querySelector('.workspace');
  return (
    ws !== null &&
    ws.classList.contains('mobile-reading') &&
    root.querySelector('.reader-subject') !== null
  );
};

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('Browser Back/Forward navigation (Initial <-> Feed <-> Article)', () => {
  it('follows Initial -> Feed -> Article -> Back -> Feed -> Back -> Initial', async () => {
    const { root } = mountApp();
    expect(isInitialScreen(root)).toBe(true);

    // Initial --authorize--> Feed
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();
    expect(isFeedScreen(root)).toBe(true);
    expect(root.querySelector('.reader-empty')?.textContent).toContain('Select an issue to read');

    // Feed --select article--> Article
    const firstItem = root.querySelector<HTMLLIElement>('.feed-item')!;
    const firstId = firstItem.dataset.msgid!;
    firstItem.click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);
    expect(root.querySelector('iframe.reader-iframe')).not.toBeNull();

    // Article --back--> Feed
    window.history.back();
    await flush();
    expect(isFeedScreen(root)).toBe(true);
    // Just-read article is no longer pinned in unread Feed once back in Feed state
    const unreadIds = Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item')).map(
      (el) => el.dataset.msgid,
    );
    expect(unreadIds).not.toContain(firstId);

    // Feed --back--> Initial
    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
    expect(root.querySelector('#btn-google-signin')?.textContent).toContain('Authorize with Gmail');
  });

  it('moves directly from Feed to Initial on browser Back when no article was opened', async () => {
    const { root } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
  });

  it('replaces rather than stacks history entries when switching between articles', async () => {
    const { root } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    const items = () => Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item'));
    items()[0].click();
    await flush();
    items()[1].click();
    await flush();
    items()[2].click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    // Single Back returns to Feed (not previous article)
    window.history.back();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    // Second Back returns to Initial
    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
  });

  it('keeps browser history aligned after clicking "← Back to list" or pressing Escape', async () => {
    const { root } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    // Open article, then click in-app back button
    root.querySelector<HTMLLIElement>('.feed-item')!.click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    root.querySelector<HTMLButtonElement>('#btn-mobile-back')!.click();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    // Re-open another article, then press Escape
    root.querySelector<HTMLLIElement>('.feed-item')!.click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    // Now a single browser Back moves from Feed -> Initial
    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
  });

  it('supports browser Forward from Feed back to Article while session is active, but stays on Initial once exited', async () => {
    const { root } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    const first = root.querySelector<HTMLLIElement>('.feed-item')!;
    const subjectText = first.querySelector('.item-subject')?.textContent ?? '';
    first.click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    // Back to Feed, then Forward restores the Article
    window.history.back();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    window.history.forward();
    await flush();
    expect(isArticleScreen(root)).toBe(true);
    expect(root.querySelector('.reader-subject')?.textContent).toBe(subjectText);

    // Back -> Feed -> Back -> Initial; Forward without an active session stays on Initial
    window.history.back();
    await flush();
    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);

    window.history.forward();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
  });

  it('does not revoke the Google OAuth grant when navigating Back to Initial (unlike explicit Sign out)', async () => {
    const revoke = vi.fn((_tok: string, done?: () => void) => done?.());
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient: (cfg) => ({
            requestAccessToken: () => cfg.callback({ access_token: 'tok-abc', expires_in: 3600 }),
          }),
          revoke,
        },
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => {
        const path = String(url);
        const body = path.endsWith('/profile')
          ? { emailAddress: 'reader@example.com' }
          : path.includes('/labels')
            ? { labels: [] }
            : { messages: [] };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

    const { root } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-google-signin')!.click();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
    expect(revoke).not.toHaveBeenCalled();

    delete window.google;
  });

  it('keeps history aligned when an article is opened while loadInitial is still streaming later chunks', async () => {
    let releaseTailChunk!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTailChunk = resolve;
    });

    // Generate 45 messages (> firstBatchSize of 36) so loadInitial renders the
    // first batch and awaits the remaining 9 messages in chunk 2.
    const stubs = Array.from({ length: 45 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      threadId: `t-${idx + 1}`,
    }));

    window.google = {
      accounts: {
        oauth2: {
          initTokenClient: (cfg) => ({
            requestAccessToken: () => cfg.callback({ access_token: 'tok-stream', expires_in: 3600 }),
          }),
          revoke: (_tok, done) => done?.(),
        },
      },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => {
        const path = String(url);
        if (path.endsWith('/profile')) {
          return new Response(JSON.stringify({ emailAddress: 'reader@example.com' }), { status: 200 });
        }
        if (path.includes('/labels')) {
          return new Response(JSON.stringify({ labels: [] }), { status: 200 });
        }
        const metaMatch = /\/messages\/(m-\d+)\?/.exec(path);
        if (metaMatch) {
          const msgId = metaMatch[1];
          const num = Number.parseInt(msgId.slice(2), 10);
          if (num > 36) {
            await tailGate;
          }
          if (path.includes('format=full')) {
            return new Response(
              JSON.stringify({
                id: msgId,
                threadId: `t-${num}`,
                labelIds: ['INBOX'],
                payload: { mimeType: 'text/plain', body: { data: btoa(`Body ${num}`) } },
              }),
              { status: 200 },
            );
          }
          if (path.endsWith('/modify')) {
            return new Response(JSON.stringify({ labelIds: ['INBOX'] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: msgId,
              threadId: `t-${num}`,
              labelIds: ['INBOX', 'UNREAD'],
              snippet: `Snippet ${num}`,
              internalDate: String(1_760_000_000_000 - num * 60_000),
              payload: {
                headers: [
                  { name: 'From', value: '404 Media <newsletter@404media.co>' },
                  { name: 'Subject', value: `Issue #${num}` },
                  { name: 'List-Unsubscribe', value: '<https://404media.co/unsub>' },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (path.endsWith('/modify')) {
          return new Response(JSON.stringify({ labelIds: ['INBOX'] }), { status: 200 });
        }
        return new Response(JSON.stringify({ messages: stubs }), { status: 200 });
      }),
    );

    const { root } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-google-signin')!.click();

    // Wait for first batch of 36 to render while tail chunk (37..45) is still held
    await vi.waitFor(() => expect(root.querySelectorAll('.feed-item').length).toBe(36));
    expect(isFeedScreen(root)).toBe(true);

    // Click an article MID-LOAD before loadInitial finishes
    root.querySelector<HTMLLIElement>('.feed-item')!.click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    // Now let the remaining chunk finish loading
    releaseTailChunk();
    await vi.waitFor(() => expect(root.querySelector('#btn-refresh')?.textContent).not.toContain('/45)'));
    expect(isArticleScreen(root)).toBe(true);

    // First Back moves Article -> Feed
    window.history.back();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    // Second Back moves Feed -> Initial
    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);

    delete window.google;
  });

  it('switches out of Sources tab when navigating Forward into an Article and detaches listeners on destroy()', async () => {
    const { root, view } = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    root.querySelector<HTMLLIElement>('.feed-item')!.click();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    // Back to Feed, then switch to Sources tab, then Forward into Article
    window.history.back();
    await flush();
    root.querySelector<HTMLButtonElement>('[data-tab="subscriptions"]')!.click();
    await flush();
    expect(root.querySelector('.subscriptions-pane')).not.toBeNull();

    window.history.forward();
    await flush();
    expect(isArticleScreen(root)).toBe(true);

    // destroy() removes window listeners cleanly
    view.destroy();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?' }));
    expect(root.querySelector('#shortcuts-title')).toBeNull();
  });
});
