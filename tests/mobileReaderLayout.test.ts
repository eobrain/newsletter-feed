import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeEmailToSrcdoc } from '../src/sanitize/htmlSanitizer';
import { NewsletterAppView } from '../src/ui/appView';

function flush(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface MockMediaController {
  setNarrow(narrow: boolean): void;
  listenerCount(): number;
}

function installViewportMatchMedia(initialNarrow: boolean): MockMediaController {
  let narrow = initialNarrow;
  const narrowListeners = new Set<(ev: MediaQueryListEvent) => void>();
  const darkListeners = new Set<(ev: MediaQueryListEvent) => void>();

  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string): MediaQueryList => {
      const isNarrowQuery = query === '(max-width: 820px)';
      const listeners = isNarrowQuery ? narrowListeners : darkListeners;
      return {
        media: query,
        get matches() {
          return isNarrowQuery ? narrow : false;
        },
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
          if (typeof cb === 'function') {
            listeners.add(cb as (ev: MediaQueryListEvent) => void);
          }
        },
        removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
          if (typeof cb === 'function') {
            listeners.delete(cb as (ev: MediaQueryListEvent) => void);
          }
        },
        dispatchEvent: () => true,
      } as MediaQueryList;
    }),
  );

  return {
    setNarrow(next: boolean) {
      narrow = next;
      const ev = { matches: next, media: '(max-width: 820px)' } as MediaQueryListEvent;
      for (const fn of Array.from(narrowListeners)) {
        fn(ev);
      }
    },
    listenerCount() {
      return narrowListeners.size + darkListeners.size;
    },
  };
}

function mountApp(): { root: HTMLElement; view: NewsletterAppView } {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const view = new NewsletterAppView(root);
  view.mount();
  return { root, view };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('Mobile reader Option A layout & scrollable in-srcdoc article lead', () => {
  it('renders an escaped scrollable lead header inside srcdoc only when articleHeader is passed', () => {
    const withLead = sanitizeEmailToSrcdoc({
      html: '<p>Body paragraph</p>',
      text: null,
      allowRemoteImages: false,
      darkMode: false,
      articleHeader: {
        subject: 'Breaking <script>alert(1)</script> Headline',
        sourceTitle: '404 Media <img src=x onerror=alert(2)>',
        dateFormatted: 'Sat, Nov 28, 10:15 AM',
      },
    });

    expect(withLead.srcdoc).not.toContain('<script>');
    expect(withLead.srcdoc).not.toContain('<img');
    const doc = new DOMParser().parseFromString(withLead.srcdoc, 'text/html');
    expect(doc.querySelectorAll('script')).toHaveLength(0);
    expect(doc.querySelectorAll('img')).toHaveLength(0);
    const lead = doc.querySelector('.sift-article-lead');
    expect(lead).not.toBeNull();
    expect(doc.querySelector('.sift-article-title')?.textContent).toBe(
      'Breaking <script>alert(1)</script> Headline',
    );
    expect(doc.querySelector('.sift-article-byline')?.textContent).toBe(
      '404 Media <img src=x onerror=alert(2)> · Sat, Nov 28, 10:15 AM',
    );

    const withoutLead = sanitizeEmailToSrcdoc({
      html: '<p>Body paragraph</p>',
      text: null,
      allowRemoteImages: false,
      darkMode: false,
    });
    const desktopDoc = new DOMParser().parseFromString(withoutLead.srcdoc, 'text/html');
    expect(desktopDoc.querySelector('.sift-article-lead')).toBeNull();
  });

  it('hides global topbar in mobile Article mode, injects scrollable lead in srcdoc, and preserves live iframe across mobile ratings and sheet open', async () => {
    installViewportMatchMedia(true);
    const { root } = mountApp();

    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    // In Feed state on mobile, topbar is not marked as hidden
    expect(root.querySelector('.topbar')?.classList.contains('topbar-reading-article')).toBe(false);

    // Open demo-2 ("404 Media")
    root.querySelector<HTMLLIElement>('.feed-item[data-msgid="demo-2"]')!.click();
    await flush();

    expect(root.querySelector('.topbar')?.classList.contains('topbar-reading-article')).toBe(true);
    expect(root.querySelector('.mobile-reader-bar')).not.toBeNull();
    expect(root.querySelector('#btn-mobile-source')?.textContent).toContain('404 Media');

    const frame = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe')!;
    expect(frame).not.toBeNull();
    expect(frame.dataset.renderKey).toMatch(/^demo-2\|0\|0\|1$/);
    const frameDoc = new DOMParser().parseFromString(frame.getAttribute('srcdoc') ?? '', 'text/html');
    expect(frameDoc.querySelector('.sift-article-title')?.textContent).toContain(
      'municipal license-plate readers',
    );
    expect(frameDoc.querySelector('.sift-article-byline')?.textContent).toContain('404 Media');

    // 1-tap thumbs up on mobile bar keeps the live iframe untouched
    const upBtn = root.querySelector<HTMLButtonElement>('#btn-mobile-item-up')!;
    expect(upBtn.getAttribute('aria-pressed')).toBe('false');
    upBtn.click();
    await flush();

    expect(root.querySelector('#btn-mobile-item-up')?.classList.contains('is-up')).toBe(true);
    expect(root.querySelector('#btn-mobile-item-up')?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('iframe.reader-iframe')).toBe(frame);

    // Opening the More bottom sheet also keeps the live iframe untouched
    root.querySelector<HTMLButtonElement>('#btn-mobile-more')!.click();
    await flush();
    expect(root.querySelector('#mobile-sheet-backdrop')).not.toBeNull();
    expect(root.querySelector('iframe.reader-iframe')).toBe(frame);

    // Star inside the sheet adds the star indicator on the mobile top bar while keeping the iframe
    root.querySelector<HTMLButtonElement>('#btn-sheet-star')!.click();
    await flush();
    expect(root.querySelector('#btn-sheet-star')?.textContent).toContain('Starred');
    expect(root.querySelector('.mobile-bar-star-indicator')).not.toBeNull();
    expect(root.querySelector('iframe.reader-iframe')).toBe(frame);

    // Escape closes the bottom sheet first, keeping the article open; second Escape returns to Feed
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flush();
    expect(root.querySelector('#mobile-sheet-backdrop')).toBeNull();
    expect(root.querySelector('.workspace')?.classList.contains('mobile-reading')).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flush();
    expect(root.querySelector('.workspace')?.classList.contains('mobile-reading')).toBe(false);
    expect(root.querySelector('.topbar')?.classList.contains('topbar-reading-article')).toBe(false);
  });

  it('shows the 1-tap load-images icon on mobile only when remote images were blocked', async () => {
    installViewportMatchMedia(true);
    const { root } = mountApp();

    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    // demo-2 has no remote images -> icon absent
    root.querySelector<HTMLLIElement>('.feed-item[data-msgid="demo-2"]')!.click();
    await flush();
    expect(root.querySelector('#btn-mobile-load-images')).toBeNull();

    // Return to feed via mobile back button, then open demo-7 (has blocked remote diagram)
    root.querySelector<HTMLButtonElement>('#btn-mobile-back')!.click();
    await flush();
    root.querySelector<HTMLLIElement>('.feed-item[data-msgid="demo-7"]')!.click();
    await flush();

    const loadImgBtn = root.querySelector<HTMLButtonElement>('#btn-mobile-load-images');
    expect(loadImgBtn).not.toBeNull();
    loadImgBtn!.click();
    await flush();

    expect(root.querySelector('#btn-mobile-load-images')).toBeNull();
    const frame = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe')!;
    expect(frame.getAttribute('srcdoc')).toContain('images.orbitalnotes.example');
  });

  it('supports newsletter rating and sender exclusion from the mobile bottom sheet and adapts when crossing 820px', async () => {
    const media = installViewportMatchMedia(true);
    const { root, view } = mountApp();

    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    // Open demo-3 ("AI Policy Weekly", initially neutral newsletter rating)
    root.querySelector<HTMLLIElement>('.feed-item[data-msgid="demo-3"]')!.click();
    await flush();

    // Tap publication title on mobile bar to open sheet
    root.querySelector<HTMLButtonElement>('#btn-mobile-source')!.click();
    await flush();
    expect(root.querySelector('#mobile-sheet-title')?.textContent).toContain('AI Policy Weekly');
    expect(root.querySelector('.mobile-sheet-meta')?.textContent).toContain('Predicted interest:');
    expect(root.querySelector('#link-sheet-unsubscribe')).not.toBeNull();

    // Boost newsletter from sheet
    expect(root.querySelector('#btn-sheet-sub-up')?.classList.contains('is-up')).toBe(false);
    root.querySelector<HTMLButtonElement>('#btn-sheet-sub-up')!.click();
    await flush();
    expect(root.querySelector('#btn-sheet-sub-up')?.classList.contains('is-up')).toBe(true);

    // Crossing from narrow (<= 820px) to desktop (> 820px) closes mobile sheet and removes duplicate in-srcdoc lead
    media.setNarrow(false);
    await flush();
    expect(root.querySelector('#mobile-sheet-backdrop')).toBeNull();
    const desktopFrame = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe')!;
    expect(desktopFrame.dataset.renderKey).toMatch(/^demo-3\|0\|0\|0$/);
    expect(desktopFrame.getAttribute('srcdoc')).not.toContain('<div class="sift-article-lead"');

    // Cross back to narrow and exclude sender via "Not a newsletter"
    media.setNarrow(true);
    await flush();
    root.querySelector<HTMLButtonElement>('#btn-mobile-more')!.click();
    await flush();
    root.querySelector<HTMLButtonElement>('#btn-sheet-not-newsletter')!.click();
    await flush();

    expect(root.querySelector('#mobile-sheet-backdrop')).toBeNull();
    expect(root.querySelector('.workspace')?.classList.contains('mobile-reading')).toBe(false);

    expect(media.listenerCount()).toBe(2);
    view.destroy();
    expect(media.listenerCount()).toBe(0);
  });

  it('dismisses only the More sheet on browser Back (preserving the open article and live iframe) and manages modal focus', async () => {
    installViewportMatchMedia(true);
    const { root } = mountApp();

    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();

    root.querySelector<HTMLLIElement>('.feed-item[data-msgid="demo-2"]')!.click();
    await flush();

    const frame = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe')!;
    expect(frame).not.toBeNull();

    // Open sheet via More button -> focus moves onto "Done" inside the modal sheet
    const moreBtn = root.querySelector<HTMLButtonElement>('#btn-mobile-more')!;
    moreBtn.focus();
    moreBtn.click();
    await flush();
    expect(root.querySelector('#mobile-sheet-backdrop')).not.toBeNull();
    expect(document.activeElement).toBe(root.querySelector('#btn-close-mobile-sheet'));

    // Activating a button inside the sheet keeps focus on that button across re-renders
    const starBtn = root.querySelector<HTMLButtonElement>('#btn-sheet-star')!;
    starBtn.focus();
    starBtn.click();
    await flush();
    expect(document.activeElement).toBe(root.querySelector('#btn-sheet-star'));

    // First browser Back dismisses ONLY the sheet, keeps the article & live iframe, and restores focus to More
    window.history.back();
    await flush();
    expect(root.querySelector('#mobile-sheet-backdrop')).toBeNull();
    expect(root.querySelector('.workspace')?.classList.contains('mobile-reading')).toBe(true);
    expect(root.querySelector('iframe.reader-iframe')).toBe(frame);
    expect(document.activeElement).toBe(root.querySelector('#btn-mobile-more'));

    // Opening via the publication title button and closing via "Done" restores focus to the title button
    root.querySelector<HTMLButtonElement>('#btn-mobile-source')!.click();
    await flush();
    expect(document.activeElement).toBe(root.querySelector('#btn-close-mobile-sheet'));
    root.querySelector<HTMLButtonElement>('#btn-close-mobile-sheet')!.click();
    await flush();
    expect(document.activeElement).toBe(root.querySelector('#btn-mobile-source'));

    // Next browser Back exits Article -> Feed, and one more Back exits Feed -> Initial
    window.history.back();
    await flush();
    expect(root.querySelector('.workspace')?.classList.contains('mobile-reading')).toBe(false);
    expect(root.querySelector('.workspace')).not.toBeNull();

    window.history.back();
    await flush();
    expect(root.querySelector('#btn-google-signin')).not.toBeNull();
    expect(root.querySelector('.workspace')).toBeNull();
  });
});
