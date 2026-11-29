import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewsletterAppView } from '../src/ui/appView';

function flush(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mountApp(): HTMLElement {
  const root = document.createElement('div');
  document.body.appendChild(root);
  new NewsletterAppView(root).mount();
  return root;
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
    const root = mountApp();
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
    const root = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
  });

  it('replaces rather than stacks history entries when switching between articles', async () => {
    const root = mountApp();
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
    const root = mountApp();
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
    const root = mountApp();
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

    const root = mountApp();
    root.querySelector<HTMLButtonElement>('#btn-google-signin')!.click();
    await flush();
    expect(isFeedScreen(root)).toBe(true);

    window.history.back();
    await flush();
    expect(isInitialScreen(root)).toBe(true);
    expect(revoke).not.toHaveBeenCalled();

    delete window.google;
  });
});
