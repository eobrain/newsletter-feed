import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoMailTransport } from '../src/gmail/demoTransport';
import { NewsletterAppView } from '../src/ui/appView';

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

async function startDemo(): Promise<HTMLElement> {
  const root = document.createElement('div');
  document.body.appendChild(root);
  new NewsletterAppView(root).mount();
  root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
  await flushPromises();
  return root;
}

const toastText = (root: HTMLElement) => root.querySelector('.toast-bar')?.textContent ?? '';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('failed Gmail actions are reported and rolled back on screen', () => {
  it('star from the feed list: shows an error toast and re-renders the rolled-back star', async () => {
    const root = await startDemo();
    vi.spyOn(DemoMailTransport.prototype, 'modifyMessageLabels').mockRejectedValue(new Error('Gmail is down'));

    const item = root.querySelector<HTMLLIElement>('.feed-item')!;
    const id = item.dataset.msgid!;
    const starBtn = () => root.querySelector<HTMLButtonElement>(`[data-quick-star][data-msgid="${id}"]`)!;
    expect(starBtn().textContent).toBe('☆');

    starBtn().click();
    await flushPromises();

    expect(toastText(root)).toBe('Could not update star in Gmail: Gmail is down');
    expect(starBtn().textContent).toBe('☆');
  });

  it('archive from the reader: shows an error toast and keeps the Archive button', async () => {
    const root = await startDemo();
    root.querySelector<HTMLLIElement>('.feed-item')!.click();
    await flushPromises();
    expect(root.querySelector('#btn-toggle-archive')?.textContent).toBe('Archive');

    vi.spyOn(DemoMailTransport.prototype, 'modifyMessageLabels').mockRejectedValue(new Error('quota'));
    root.querySelector<HTMLButtonElement>('#btn-toggle-archive')!.click();
    await flushPromises();

    expect(toastText(root)).toBe('Could not archive in Gmail: quota');
    expect(root.querySelector('#btn-toggle-archive')?.textContent).toBe('Archive');
  });

  it('keyboard shortcut s: failure is reported instead of an unhandled rejection', async () => {
    const root = await startDemo();
    root.querySelector<HTMLLIElement>('.feed-item')!.click();
    await flushPromises();

    vi.spyOn(DemoMailTransport.prototype, 'modifyMessageLabels').mockRejectedValue(new Error('offline'));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    await flushPromises();

    expect(toastText(root)).toBe('Could not update star in Gmail: offline');
    expect(root.querySelector('#btn-toggle-star')?.textContent).toContain('☆ Star');
  });

  it('settings: a failed preference save is reported, and the window-days spinner clears', async () => {
    const root = await startDemo();
    vi.spyOn(DemoMailTransport.prototype, 'createLabel').mockRejectedValue(new Error('label quota'));
    vi.spyOn(DemoMailTransport.prototype, 'renameLabel').mockRejectedValue(new Error('label quota'));
    vi.spyOn(DemoMailTransport.prototype, 'listLabels').mockResolvedValue([]);

    root.querySelector<HTMLButtonElement>('#btn-settings')!.click();
    const archive = root.querySelector<HTMLInputElement>('#chk-archive-on-read')!;
    archive.checked = !archive.checked;
    archive.dispatchEvent(new Event('change'));
    await flushPromises();
    expect(toastText(root)).toMatch(/^Could not save preference to Gmail: /);

    const sel = root.querySelector<HTMLSelectElement>('#sel-window-days')!;
    sel.value = '7';
    sel.dispatchEvent(new Event('change'));
    await flushPromises();
    expect(toastText(root)).toMatch(/^Could not load that window from Gmail: /);
    expect(root.querySelector<HTMLButtonElement>('#btn-refresh')?.disabled).toBe(false);
  });
});
