import { describe, expect, it } from 'vitest';
import { NewsletterAppView } from '../src/ui/appView';

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

describe('MailboxEngine + NewsletterAppView integration', () => {
  it('loads sample Gmail inbox, removes read emails from Main Feed when advancing, and shows them in Read tab', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const view = new NewsletterAppView(root);
    view.mount();

    // Sign-in screen renders initially
    const demoBtn = root.querySelector<HTMLButtonElement>('#btn-demo-mode');
    expect(demoBtn).not.toBeNull();
    demoBtn!.click();

    await flushPromises();

    // Main Feed shows unread newsletters (demo-1..demo-7 plus demo-hist-3 = 8 unread; receipt is auto-excluded)
    const feedItems = Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item'));
    expect(feedItems.length).toBe(8);
    // Disliked older unread issue ranks at the very bottom
    expect(feedItems[feedItems.length - 1].dataset.msgid).toBe('demo-hist-3');

    // Top item should be the favored 404 Media newsletter rather than the brand-new demoted RetailBuzz flash sale
    const firstId = feedItems[0].dataset.msgid!;
    expect(firstId).toBe('demo-2');

    // Click first item -> opens reader and marks it read in Gmail, keeping it anchored while active
    feedItems[0].click();
    await flushPromises();

    expect(root.querySelector('.reader-subject')?.textContent).toContain('municipal license-plate readers');

    // Click second item -> first item now leaves the Main Feed (unread count drops from 7 -> 5 after reading second too)
    const updatedItems = Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item'));
    const secondId = updatedItems[1].dataset.msgid!;
    updatedItems[1].click();
    await flushPromises();

    const remainingFeedIds = Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item')).map(
      (el) => el.dataset.msgid,
    );
    expect(remainingFeedIds).not.toContain(firstId);
    expect(remainingFeedIds).toContain(secondId); // Currently active item remains visible until moving on

    // Switch to Read tab -> both read items are accessible there!
    const readTabBtn = root.querySelector<HTMLButtonElement>('[data-tab="read"]')!;
    readTabBtn.click();
    await flushPromises();

    const readIds = Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item')).map(
      (el) => el.dataset.msgid,
    );
    expect(readIds).toContain(firstId);
    expect(readIds).toContain(secondId);

    // Click "Keep unread" on currently selected message -> moves it back to Main Feed
    const unreadBtn = root.querySelector<HTMLButtonElement>('#btn-toggle-unread')!;
    unreadBtn.click();
    await flushPromises();

    const readIdsAfterRestore = Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item')).map(
      (el) => el.dataset.msgid,
    );
    expect(readIdsAfterRestore).not.toContain(secondId);

    document.body.removeChild(root);
  });
});
