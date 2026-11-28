import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoMailTransport } from '../src/gmail/demoTransport';
import { MailboxEngine } from '../src/gmail/mailboxEngine';
import { NewsletterAppView } from '../src/ui/appView';

function wait(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startDemo(): Promise<HTMLElement> {
  const root = document.createElement('div');
  document.body.appendChild(root);
  new NewsletterAppView(root).mount();
  root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
  await wait();
  return root;
}

const slider = (root: HTMLElement) => root.querySelector<HTMLInputElement>('#blend-slider')!;
const feedOrder = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLLIElement>('.feed-item')).map((li) => li.dataset.msgid);

function drag(el: HTMLInputElement, value: number): void {
  el.value = String(value);
  el.dispatchEvent(new Event('input'));
}

function release(el: HTMLInputElement): void {
  el.dispatchEvent(new Event('change'));
}

/** Slider save debounce (300 ms) plus margin. */
const SAVE_DELAY = 400;

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('blend slider', () => {
  it('re-ranks the list live while dragging, without replacing the slider or saving', async () => {
    const root = await startDemo();
    const rename = vi.spyOn(DemoMailTransport.prototype, 'renameLabel');
    const create = vi.spyOn(DemoMailTransport.prototype, 'createLabel');
    const el = slider(root);

    drag(el, 0);
    const newest = feedOrder(root);
    drag(el, 100);
    const best = feedOrder(root);
    await wait(SAVE_DELAY);

    expect(best).not.toEqual(newest);
    expect(slider(root)).toBe(el);
    expect(el.value).toBe('100');
    expect(root.querySelector('#blend-caption')?.textContent).toBe('Best match first');
    expect(rename).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('list items stay clickable after a live re-rank', async () => {
    const root = await startDemo();
    drag(slider(root), 100);
    const first = root.querySelector<HTMLLIElement>('.feed-item')!;
    first.click();
    await wait();
    expect(root.querySelector('.feed-item.selected')?.getAttribute('data-msgid')).toBe(first.dataset.msgid);
  });

  it('saves once on release and keeps the same slider element', async () => {
    const root = await startDemo();
    const rename = vi.spyOn(DemoMailTransport.prototype, 'renameLabel');
    const create = vi.spyOn(DemoMailTransport.prototype, 'createLabel');
    const el = slider(root);

    drag(el, 20);
    release(el);
    drag(el, 30);
    release(el);
    await wait(SAVE_DELAY);

    const calls = rename.mock.calls.length + create.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    const names = [...rename.mock.calls.map((c) => c[1]), ...create.mock.calls.map((c) => c[0])];
    expect(names.some((n) => /b30_/.test(String(n)))).toBe(true);
    expect(names.some((n) => /b20_/.test(String(n)))).toBe(false);
    expect(slider(root)).toBe(el);

    // A later full render still shows the saved value.
    root.querySelector<HTMLButtonElement>('[data-tab="read"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-tab="feed"]')!.click();
    expect(slider(root).value).toBe('30');
  });

  it('a failed save shows a toast and rolls the slider and ranking back', async () => {
    const root = await startDemo();
    const startValue = slider(root).value;
    const startOrder = feedOrder(root);
    vi.spyOn(DemoMailTransport.prototype, 'renameLabel').mockRejectedValue(new Error('label quota'));
    vi.spyOn(DemoMailTransport.prototype, 'createLabel').mockRejectedValue(new Error('label quota'));

    const target = startValue === '0' ? 100 : 0;
    drag(slider(root), target);
    expect(feedOrder(root)).not.toEqual(startOrder);
    release(slider(root));
    await wait(SAVE_DELAY);

    expect(root.querySelector('.toast-bar')?.textContent).toMatch(
      /^Could not save ranking preference to Gmail: /,
    );
    expect(slider(root).value).toBe(startValue);
    expect(feedOrder(root)).toEqual(startOrder);
  });
});

describe('MailboxEngine blend prefs', () => {
  it('updatePrefs re-ranks with the new blend before the Gmail save completes', async () => {
    const transport = new DemoMailTransport();
    const engine = new MailboxEngine(transport);
    await engine.loadInitial();
    await engine.updatePrefs({ blend: 0 });
    const newest = engine.getRanking().unreadFeed.map((r) => r.email.id);

    let finishSave!: () => void;
    const gate = new Promise<void>((resolve) => (finishSave = resolve));
    const realRename = transport.renameLabel.bind(transport);
    vi.spyOn(transport, 'renameLabel').mockImplementation(async (...args) => {
      await gate;
      return realRename(...args);
    });

    const pending = engine.updatePrefs({ blend: 100 });
    expect(engine.getPrefs().blend).toBe(100);
    expect(engine.getRanking().unreadFeed.map((r) => r.email.id)).not.toEqual(newest);

    finishSave();
    await pending;
    expect(engine.getPrefs().blend).toBe(100);
  });

  it('saving another pref while a blend is previewed keeps the previewed blend', async () => {
    const transport = new DemoMailTransport();
    const engine = new MailboxEngine(transport);
    await engine.loadInitial();
    engine.previewBlend(15);
    const saved = await engine.updatePrefs({ archiveOnRead: !engine.getPrefs().archiveOnRead });
    expect(saved.blend).toBe(15);
  });
});
