import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConcurrencyGate } from '../src/gmail/client';
import { DemoMailTransport } from '../src/gmail/demoTransport';
import { MailboxEngine } from '../src/gmail/mailboxEngine';
import { NewsletterAppView } from '../src/ui/appView';

const flush = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ConcurrencyGate', () => {
  it('never runs more than `limit` tasks, even when a caller arrives as a slot is handed over', async () => {
    const gate = new ConcurrencyGate(2);
    let running = 0;
    let maxRunning = 0;
    const track = (work: Promise<void>) => async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      try {
        await work;
      } finally {
        running--;
      }
    };

    let releaseA!: () => void;
    const workA = new Promise<void>((r) => (releaseA = r));
    const forever = new Promise<void>(() => {});

    let taskA!: Promise<void>;
    const runA = gate.run(() => (taskA = track(workA)()));
    void gate.run(track(forever));
    void gate.run(track(forever)); // queued: C
    // This reaction is queued together with the gate's own continuation for
    // A, so it runs after A's slot is released but before C has resumed.
    void taskA.then(() => {
      void gate.run(track(forever)); // E
    });

    releaseA();
    await runA;
    await flush(0);

    expect(maxRunning).toBe(2);
  });

  it('still runs every queued task, including after a failure', async () => {
    const gate = new ConcurrencyGate(1);
    const order: string[] = [];
    const results = await Promise.allSettled([
      gate.run(async () => {
        order.push('a');
        throw new Error('boom');
      }),
      gate.run(async () => void order.push('b')),
      gate.run(async () => void order.push('c')),
    ]);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
  });
});

describe('keyboard shortcuts ignore modifier combinations', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  async function startWithSelection(): Promise<{ root: HTMLElement; id: string }> {
    const root = document.createElement('div');
    document.body.appendChild(root);
    new NewsletterAppView(root).mount();
    root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
    await flush();
    const item = root.querySelector<HTMLLIElement>('.feed-item')!;
    item.click();
    await flush();
    return { root, id: item.dataset.msgid! };
  }

  const press = (key: string, init: KeyboardEventInit = {}) =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...init }));
  const starLabel = (root: HTMLElement) => root.querySelector('#btn-toggle-star')?.textContent ?? '';
  const archiveLabel = (root: HTMLElement) => root.querySelector('#btn-toggle-archive')?.textContent ?? '';

  it('Ctrl+S, Cmd+S and Alt+S do not toggle the star; plain s does', async () => {
    const { root } = await startWithSelection();
    expect(starLabel(root)).toContain('☆ Star');

    press('s', { ctrlKey: true });
    press('s', { metaKey: true });
    press('s', { altKey: true });
    await flush();
    expect(starLabel(root)).toContain('☆ Star');

    press('s');
    await flush();
    expect(starLabel(root)).toContain('★');
  });

  it('Ctrl+E and Cmd+R are left to the browser', async () => {
    const { root } = await startWithSelection();
    const ctrlE = new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, cancelable: true });
    window.dispatchEvent(ctrlE);
    const cmdR = new KeyboardEvent('keydown', { key: 'r', metaKey: true, cancelable: true });
    window.dispatchEvent(cmdR);
    await flush();
    expect(ctrlE.defaultPrevented).toBe(false);
    expect(cmdR.defaultPrevented).toBe(false);
    expect(archiveLabel(root)).toBe('Archive');
  });

  it('AltGr+] (reported as Ctrl+Alt) still rates the issue', async () => {
    const { root, id } = await startWithSelection();
    press(']', { ctrlKey: true, altKey: true, modifierAltGraph: true } as KeyboardEventInit);
    await flush();
    expect(root.querySelector(`[data-quick-rate="up"][data-msgid="${id}"]`)?.classList.contains('active-up')).toBe(true);
  });
});

describe('sync picks up Liked/Disliked changes made elsewhere', () => {
  it('a rating added, changed or removed on another device shows after refresh', async () => {
    const transport = new DemoMailTransport();
    const here = new MailboxEngine(transport);
    const elsewhere = new MailboxEngine(transport);
    await here.loadInitial();
    await elsewhere.loadInitial();
    const id = here.getAllMessages().find((m) => m.itemFeedback === null)!.id;
    const feedbackHere = () => here.getMessageById(id)!.itemFeedback;

    await elsewhere.setItemFeedback(id, 'up');
    expect(feedbackHere()).toBeNull();
    await here.refresh();
    expect(feedbackHere()).toBe('up');

    await elsewhere.setItemFeedback(id, 'down');
    await here.refresh();
    expect(feedbackHere()).toBe('down');

    await elsewhere.setItemFeedback(id, null);
    await here.refresh();
    expect(feedbackHere()).toBeNull();
  });

  it('asks Gmail for Liked/Disliked messages by label id', async () => {
    const transport = new DemoMailTransport();
    const engine = new MailboxEngine(transport);
    await engine.loadInitial();
    await engine.setItemFeedback(engine.getAllMessages()[0].id, 'up');
    const spy = vi.spyOn(transport, 'listMessageIdsByQuery');
    await engine.refresh();
    const labelArgs = spy.mock.calls.map((c) => c[2] ?? []).filter((l) => l.length > 0);
    expect(labelArgs).toHaveLength(2);
    vi.restoreAllMocks();
  });
});
