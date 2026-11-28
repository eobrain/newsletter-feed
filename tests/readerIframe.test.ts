import { describe, expect, it } from 'vitest';
import { NewsletterAppView, replaceChildrenKeeping } from '../src/ui/appView';

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

async function openDemoMessage(root: HTMLElement, msgId: string): Promise<HTMLIFrameElement> {
  const view = new NewsletterAppView(root);
  view.mount();
  root.querySelector<HTMLButtonElement>('#btn-demo-mode')!.click();
  await flushPromises();
  root.querySelector<HTMLLIElement>(`.feed-item[data-msgid="${msgId}"]`)!.click();
  await flushPromises();
  const frame = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe');
  expect(frame).not.toBeNull();
  return frame!;
}

describe('reader iframe is not reloaded by unrelated re-renders', () => {
  it('keeps the same live iframe across star, rating, and search re-renders', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const frame = await openDemoMessage(root, 'demo-2');
    const srcdoc = frame.getAttribute('srcdoc');

    root.querySelector<HTMLButtonElement>('#btn-toggle-star')!.click();
    await flushPromises();
    expect(root.querySelector('#btn-toggle-star')?.textContent).toContain('Starred');

    root.querySelector<HTMLButtonElement>('#btn-item-up')!.click();
    await flushPromises();
    expect(root.querySelector('#btn-item-up')?.className).toContain('is-up');

    const search = root.querySelector<HTMLInputElement>('#feed-search-input')!;
    search.value = 'a';
    search.dispatchEvent(new Event('input'));
    await flushPromises();

    const current = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe');
    expect(current).toBe(frame);
    expect(frame.isConnected).toBe(true);
    expect(frame.getAttribute('srcdoc')).toBe(srcdoc);
    // Exactly one reader pane and one iframe (no duplicated siblings)
    expect(root.querySelectorAll('.reader-pane')).toHaveLength(1);
    expect(root.querySelectorAll('iframe')).toHaveLength(1);
    // Rest of the UI still re-rendered and stays interactive
    expect(root.querySelector<HTMLInputElement>('#feed-search-input')?.value).toBe('a');

    document.body.removeChild(root);
  });

  it('replaces the iframe when its content changes (load images, other message)', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const frame = await openDemoMessage(root, 'demo-2');

    // demo-7 (Orbital Mechanics Notes) contains a remote diagram image
    root.querySelector<HTMLLIElement>('.feed-item[data-msgid="demo-7"]')!.click();
    await flushPromises();

    const next = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe')!;
    expect(next).not.toBe(frame);
    expect(next.dataset.renderKey).toMatch(/^demo-7\|0\|/);

    root.querySelector<HTMLButtonElement>('#btn-load-images-once')!.click();
    await flushPromises();

    const withImages = root.querySelector<HTMLIFrameElement>('iframe.reader-iframe')!;
    expect(withImages).not.toBe(next);
    expect(withImages.dataset.renderKey).toMatch(/^demo-7\|1\|/);
    expect(withImages.getAttribute('srcdoc')).toContain('images.orbitalnotes.example');

    document.body.removeChild(root);
  });
});

describe('replaceChildrenKeeping', () => {
  function frag(html: string): DocumentFragment {
    const t = document.createElement('template');
    t.innerHTML = html;
    return t.content;
  }

  it('swaps everything except the kept element and syncs ancestor attributes', () => {
    const root = document.createElement('div');
    root.innerHTML = `<header>old</header><div class="w a"><aside>old list</aside><main><i id="keep" data-x="1"></i><p>old</p></main></div><span>toast</span>`;
    const keep = root.querySelector('#keep')!;
    const next = frag(`<header>new</header><div class="w b"><aside>new list</aside><main><i id="keep" data-x="2"></i><p>new</p></main></div>`);

    expect(replaceChildrenKeeping(root, next, keep, next.querySelector('#keep')!)).toBe(true);
    expect(root.querySelector('#keep')).toBe(keep);
    expect(keep.getAttribute('data-x')).toBe('1');
    expect(root.querySelector('.w')?.className).toBe('w b');
    expect(root.innerHTML).toBe(
      `<header>new</header><div class="w b"><aside>new list</aside><main><i id="keep" data-x="1"></i><p>new</p></main></div>`,
    );
  });

  it('refuses (and changes nothing) when the tree shape differs', () => {
    const root = document.createElement('div');
    root.innerHTML = `<main><i id="keep"></i></main>`;
    const before = root.innerHTML;
    const next = frag(`<section><i id="keep"></i></section>`);
    expect(replaceChildrenKeeping(root, next, root.querySelector('#keep')!, next.querySelector('#keep')!)).toBe(false);
    expect(root.innerHTML).toBe(before);
  });
});
