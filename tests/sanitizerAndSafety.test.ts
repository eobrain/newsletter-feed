import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GMAIL_MODIFY_SCOPE } from '../src/auth/googleAuth';
import { GmailRestTransport, assertSafeLabelMutation } from '../src/gmail/client';
import { buildEmailCsp, sanitizeEmailToSrcdoc } from '../src/sanitize/htmlSanitizer';

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (full.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('HTML sanitizer & non-deletion / Gmail-only-state safety guarantees', () => {
  it('strips scripts, inline handlers, javascript: links, and tracking pixels while keeping safe markup', () => {
    const dirtyHtml = `
      <html>
        <head>
          <script>window.parent.stealToken()</script>
          <meta http-equiv="refresh" content="0;url=https://evil.example" />
          <link rel="stylesheet" href="https://tracker.example/leak.css" />
        </head>
        <body>
          <h1 onclick="alert(1)">Weekly Digest</h1>
          <a href="javascript:alert(2)">Bad Link</a>
          <a href="https://good.example/article">Good Link</a>
          <img src="https://tracker.example/pixel.gif" width="1" height="1" />
          <img src="https://cdn.example/chart.png" alt="Quarterly chart" />
          <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" alt="Inline cid chart" />
        </body>
      </html>
    `;

    const blocked = sanitizeEmailToSrcdoc({
      html: dirtyHtml,
      text: null,
      allowRemoteImages: false,
      darkMode: false,
    });

    expect(blocked.srcdoc).not.toContain('<script');
    expect(blocked.srcdoc).not.toContain('onclick');
    expect(blocked.srcdoc).not.toContain('javascript:');
    expect(blocked.srcdoc).not.toMatch(/http-equiv="refresh"/i);
    expect(blocked.srcdoc).not.toContain('evil.example');
    const blockedDoc = new DOMParser().parseFromString(blocked.srcdoc, 'text/html');
    const httpEquivMetas = blockedDoc.querySelectorAll('meta[http-equiv]');
    expect(httpEquivMetas).toHaveLength(1);
    expect(httpEquivMetas[0].getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(blocked.srcdoc).not.toContain('tracker.example');
    expect(blocked.srcdoc).not.toContain('cdn.example/chart.png');
    expect(blocked.srcdoc).toContain('[Image: Quarterly chart]');
    expect(blocked.srcdoc).toContain('data:image/png;base64,');
    expect(blocked.srcdoc).toContain('target="_blank"');
    expect(blocked.blockedRemoteImageCount).toBe(2);

    const allowed = sanitizeEmailToSrcdoc({
      html: dirtyHtml,
      text: null,
      allowRemoteImages: true,
      darkMode: true,
    });
    expect(allowed.blockedRemoteImageCount).toBe(0);
    expect(allowed.srcdoc).toContain('https://cdn.example/chart.png');
    expect(allowed.srcdoc).toContain('referrerpolicy="no-referrer"');
  });

  it('rejects TRASH and SPAM mutations at runtime', () => {
    expect(() => assertSafeLabelMutation(['TRASH'], [])).toThrow(/Safety violation/);
    expect(() => assertSafeLabelMutation(['spam'], [])).toThrow(/Safety violation/);
    expect(() => assertSafeLabelMutation(['STARRED'], ['UNREAD', 'INBOX'])).not.toThrow();
  });

  it('requests only gmail.modify OAuth scope and never exposes delete/trash or localStorage in src/', async () => {
    expect(GMAIL_MODIFY_SCOPE).toBe('https://www.googleapis.com/auth/gmail.modify');

    const transport = new GmailRestTransport({
      getAccessToken: async () => 'test-token',
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    await expect(transport.modifyMessageLabels('m1', ['TRASH'], [])).rejects.toThrow(/Safety violation/);

    const srcFiles = collectTsFiles(join(process.cwd(), 'src'));
    expect(srcFiles.length).toBeGreaterThan(5);

    for (const file of srcFiles) {
      const code = readFileSync(file, 'utf8');
      expect(code).not.toMatch(/\blocalStorage\b/);
      expect(code).not.toMatch(/\bindexedDB\b/);
      expect(code).not.toMatch(/requestJson[^(]*\([^)]*\/delete\b/);
      expect(code).not.toMatch(/requestJson[^(]*\([^)]*\/trash\b/);
      expect(code).not.toMatch(/requestJson[^(]*\([^)]*batchDelete\b/);
    }
  });
});

describe('HTML sanitizer <style> hardening', () => {
  function reparse(srcdoc: string): Document {
    return new DOMParser().parseFromString(srcdoc, 'text/html');
  }

  it('does not let @import removal splice a closing </style> tag into live markup', () => {
    const html = `<html><body>
      <style><@import x;/style><img src="https://tracker.example/p.gif"><a href="https://phish.example">Log in</a></style>
      <p>Hello</p>
    </body></html>`;
    const { srcdoc } = sanitizeEmailToSrcdoc({ html, text: null, allowRemoteImages: false, darkMode: false });
    const doc = reparse(srcdoc);

    expect(doc.querySelectorAll('img')).toHaveLength(0);
    expect(doc.querySelector('a[href="https://phish.example"]')).toBeNull();
    expect(doc.querySelector('p')?.textContent).toBe('Hello');
  });

  it('neutralizes </style> sequences in head and body styles even with remote images allowed', () => {
    const html = `<html><head><style>.a{content:"<@import y;/style><img src=https://t.example/h.gif>"}</style></head>
      <body><style>.b{}<@import z;/style><img src="https://t.example/b.gif"></style></body></html>`;
    const { srcdoc } = sanitizeEmailToSrcdoc({ html, text: null, allowRemoteImages: true, darkMode: false });
    const doc = reparse(srcdoc);

    expect(doc.querySelectorAll('img')).toHaveLength(0);
    // Both style blocks survive as styles (plus the wrapper's own style)
    expect(doc.querySelectorAll('style')).toHaveLength(3);
  });

  it('strips @import rules that are reassembled after removing a nested one', () => {
    const html = `<style>@im@import url(https://a.example/x.css);port url(https://tracker.example/y.css);</style><p>x</p>`;
    const { srcdoc } = sanitizeEmailToSrcdoc({ html, text: null, allowRemoteImages: true, darkMode: false });

    expect(srcdoc).not.toMatch(/@import/i);
  });

  it('keeps ordinary CSS intact', () => {
    const html = `<style>.hero { color: #123456; font-weight: bold; }</style><p class="hero">x</p>`;
    const { srcdoc } = sanitizeEmailToSrcdoc({ html, text: null, allowRemoteImages: false, darkMode: false });

    expect(srcdoc).toContain('.hero { color: #123456; font-weight: bold; }');
  });
});

describe('HTML sanitizer remote media & CSP', () => {
  const remoteMediaHtml = `
    <video poster="https://t.example/poster.jpg" src="https://t.example/v.mp4">
      <source src="https://t.example/v2.mp4" type="video/mp4" />
      <track src="https://t.example/subs.vtt" />
    </video>
    <audio src="https://t.example/a.mp3"></audio>
    <svg><image href="https://t.example/svg.png" /><image xlink:href="https://t.example/svg2.png" /><use href="https://t.example/sprite.svg#i" /></svg>
    <div style="background-image: image-set('https://t.example/is.png' 1x)">a</div>
    <div style="background-image: -webkit-image-set(url(https://t.example/wis.png) 1x)">b</div>
    <a href="https://good.example/article">Read more</a>
  `;

  it('strips remote poster/src/href fetches and image-set() when images are blocked', () => {
    const { srcdoc, blockedRemoteImageCount } = sanitizeEmailToSrcdoc({
      html: remoteMediaHtml,
      text: null,
      allowRemoteImages: false,
      darkMode: false,
    });

    expect(srcdoc).not.toMatch(/t\.example/);
    expect(blockedRemoteImageCount).toBeGreaterThanOrEqual(8);
    // Ordinary links are not fetches and must survive
    expect(srcdoc).toContain('https://good.example/article');
  });

  it('keeps remote media when the user allows remote content', () => {
    const { srcdoc } = sanitizeEmailToSrcdoc({
      html: remoteMediaHtml,
      text: null,
      allowRemoteImages: true,
      darkMode: false,
    });

    expect(srcdoc).toContain('https://t.example/poster.jpg');
    expect(srcdoc).toContain('https://t.example/svg.png');
  });

  it('emits a CSP meta that forbids remote fetches unless remote content is allowed', () => {
    const blocked = sanitizeEmailToSrcdoc({ html: '<p>x</p>', text: null, allowRemoteImages: false, darkMode: false });
    const doc = new DOMParser().parseFromString(blocked.srcdoc, 'text/html');
    const meta = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]');

    expect(meta?.getAttribute('content')).toBe(buildEmailCsp(false));
    // CSP must precede every <style> so it applies before anything loads
    expect(doc.head.firstElementChild?.nextElementSibling).toBe(meta);

    const blockedCsp = buildEmailCsp(false);
    expect(blockedCsp).toContain("default-src 'none'");
    expect(blockedCsp).toContain('img-src data:;');
    expect(blockedCsp).toContain("media-src 'none'");
    expect(blockedCsp).not.toMatch(/https:/);

    const allowedCsp = buildEmailCsp(true);
    expect(allowedCsp).toContain('img-src data: https: http:');
    expect(allowedCsp).toContain('media-src https: http:');
    expect(allowedCsp).not.toMatch(/script-src|connect-src/);
  });

  it('applies the plain-text and empty-body paths too', () => {
    const plain = sanitizeEmailToSrcdoc({ html: null, text: 'hello', allowRemoteImages: false, darkMode: false });
    expect(plain.srcdoc).toContain(buildEmailCsp(false));
  });

  it('preserves SVG <a xlink:href> and <area href> links without counting them as blocked fetches, and opens them in a new tab', () => {
    const linkHtml = `
      <svg><a xlink:href="https://good.example/svg-post"><text>Diagram</text></a></svg>
      <map name="hero"><area href="https://good.example/map-post" alt="Region" /></map>
    `;
    const { srcdoc, blockedRemoteImageCount } = sanitizeEmailToSrcdoc({
      html: linkHtml,
      text: null,
      allowRemoteImages: false,
      darkMode: false,
    });

    expect(blockedRemoteImageCount).toBe(0);
    const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
    const svgLink = doc.querySelector('svg a');
    const areaLink = doc.querySelector('area');

    expect(svgLink?.getAttribute('xlink:href')).toBe('https://good.example/svg-post');
    expect(svgLink?.getAttribute('target')).toBe('_blank');
    expect(svgLink?.getAttribute('rel')).toBe('noopener noreferrer');

    expect(areaLink?.getAttribute('href')).toBe('https://good.example/map-post');
    expect(areaLink?.getAttribute('target')).toBe('_blank');
    expect(areaLink?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('strips disallowed schemes in bare-string image-set() while keeping safe data: raster images', () => {
    const cssHtml = `
      <div id="bad" style="background-image: image-set('data:image/svg+xml,<svg/>' 1x)">a</div>
      <div id="good" style="background-image: image-set('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' 1x)">b</div>
    `;
    const { srcdoc, blockedRemoteImageCount } = sanitizeEmailToSrcdoc({
      html: cssHtml,
      text: null,
      allowRemoteImages: false,
      darkMode: false,
    });

    expect(blockedRemoteImageCount).toBe(0);
    expect(srcdoc).not.toContain('image/svg+xml');
    expect(srcdoc).toContain('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
  });
});
