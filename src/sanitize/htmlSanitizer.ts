/**
 * Sanitize untrusted newsletter HTML and wrap it in a clean, responsive document
 * rendered inside `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">`.
 *
 * Defense-in-depth:
 * 1. Strips active content (`<script>`, `<object>`, `<embed>`, `<form>`, `<meta>`, `<iframe>`, etc.).
 * 2. Strips event handlers (`on*`) and dangerous URI schemes (`javascript:`, `vbscript:`, `data:text/html`).
 * 3. Blocks remote `http(s)` images, media, and tracking pixels by default until allowed.
 * 4. Adds a Content-Security-Policy `<meta>` so the browser refuses any remote
 *    fetch the markup pass missed.
 */

const FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'meta',
  'base',
  'noscript',
  'portal',
];

const URL_ATTRIBUTES = ['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background'];

/** Attributes whose remote URL is fetched automatically when the document renders. */
const REMOTE_FETCH_ATTRIBUTES = ['src', 'poster', 'href', 'xlink:href', 'background', 'data'];
const LINK_TAGS: ReadonlySet<string> = new Set(['a', 'area']);
const LINK_ATTRIBUTES: ReadonlySet<string> = new Set(['href', 'xlink:href']);

/**
 * Content-Security-Policy for the rendered email document. This is the
 * backstop for anything the DOM/regex pass above misses (CSS escapes such as
 * `u\72l(...)`, `@\69mport`, unknown elements): with remote content blocked,
 * the browser itself refuses every network fetch except `data:` images.
 */
export function buildEmailCsp(allowRemoteContent: boolean): string {
  const remote = allowRemoteContent ? ' https: http:' : '';
  return [
    "default-src 'none'",
    `img-src data:${remote}`,
    `media-src${allowRemoteContent ? remote : " 'none'"}`,
    `font-src data:${remote}`,
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

function isDangerousScheme(url: string): boolean {
  const cleaned = url.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (cleaned.startsWith('javascript:') || cleaned.startsWith('vbscript:')) {
    return true;
  }
  if (cleaned.startsWith('data:') && !/^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(cleaned)) {
    return true;
  }
  return false;
}

function isRemoteHttpUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//');
}

function isLikelyTrackingPixel(el: Element): boolean {
  const w = el.getAttribute('width');
  const h = el.getAttribute('height');
  if ((w === '1' || w === '0') && (h === '1' || h === '0')) return true;
  const style = (el.getAttribute('style') || '').toLowerCase();
  if (/width\s*:\s*[01](px)?\b/.test(style) && /height\s*:\s*[01](px)?\b/.test(style)) {
    return true;
  }
  return false;
}

function stripCssRemoteUrls(cssText: string, onBlocked: () => void): string {
  // `image-set()` accepts bare strings as well as url(), e.g. image-set("https://x/a.png" 1x)
  const withoutImageSets = cssText.replace(
    /(?:-webkit-)?image-set\(([^()]*(?:\([^()]*\)[^()]*)*)\)/gi,
    (full, args: string) => {
      const candidates: string[] = [];
      for (const m of args.matchAll(/(['"])(.*?)\1/g)) {
        candidates.push(m[2].trim());
      }
      for (const m of args.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) {
        candidates.push(m[2].trim());
      }
      if (candidates.some(isRemoteHttpUrl)) {
        onBlocked();
        return 'none';
      }
      if (candidates.some(isDangerousScheme)) {
        return 'none';
      }
      return full;
    },
  );
  return withoutImageSets.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (full, _quote: string, rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (isDangerousScheme(trimmed)) {
      return 'none';
    }
    if (isRemoteHttpUrl(trimmed)) {
      onBlocked();
      return 'none';
    }
    return full;
  });
}

/**
 * Remove `@import` rules, repeating until none remain so that removing one
 * occurrence cannot splice the surrounding text into a new one
 * (e.g. `@im@import x;port url(...)`).
 */
function stripCssImports(cssText: string): string {
  let prev: string;
  let css = cssText;
  do {
    prev = css;
    css = css.replace(/@import\b[^;]*;?/gi, '');
  } while (css !== prev);
  return css;
}

/**
 * `<style>` content is raw text that the serializer emits unescaped, so any
 * `</style` sequence (whether present after our edits or created by them)
 * would close the element when the srcdoc is parsed again and let the rest of
 * the CSS be read as live markup. Replace every `<` with the equivalent CSS
 * escape `\3C `, which renders identically inside CSS strings and can never
 * form a tag.
 */
function neutralizeStyleBreakout(cssText: string): string {
  return cssText.replace(/</g, '\\3C ');
}

export interface ArticleLeadHeader {
  subject: string;
  sourceTitle: string;
  dateFormatted: string;
}

export interface SanitizedEmailDocument {
  srcdoc: string;
  blockedRemoteImageCount: number;
}

export function sanitizeEmailToSrcdoc(params: {
  html: string | null;
  text: string | null;
  allowRemoteImages: boolean;
  darkMode: boolean;
  articleHeader?: ArticleLeadHeader;
}): SanitizedEmailDocument {
  const { html, text, allowRemoteImages, darkMode, articleHeader } = params;
  let blockedRemoteImageCount = 0;

  let sanitizedMarkup = '';

  if (html && html.trim()) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    // Remove forbidden elements completely
    for (const tag of FORBIDDEN_TAGS) {
      for (const el of Array.from(doc.querySelectorAll(tag))) {
        el.remove();
      }
    }

    // Remove external stylesheet / preload links
    for (const link of Array.from(doc.querySelectorAll('link'))) {
      link.remove();
    }

    // Sanitize <style> tags (prevent @import or remote background beacons when images blocked)
    for (const styleEl of Array.from(doc.querySelectorAll('style'))) {
      let css = styleEl.textContent || '';
      css = stripCssImports(css);
      if (!allowRemoteImages) {
        css = stripCssRemoteUrls(css, () => {
          blockedRemoteImageCount++;
        });
      }
      styleEl.textContent = neutralizeStyleBreakout(css);
    }

    // Walk every element in the document
    const allElements = Array.from(doc.body.querySelectorAll('*'));
    for (const el of allElements) {
      const tag = el.tagName.toLowerCase();

      // Strip event handlers and risky attributes
      for (const attr of Array.from(el.attributes)) {
        const attrName = attr.name.toLowerCase();
        if (attrName.startsWith('on') || attrName === 'srcdoc' || attrName === 'ping') {
          el.removeAttribute(attr.name);
          continue;
        }
        if (URL_ATTRIBUTES.includes(attrName) && isDangerousScheme(attr.value)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (attrName === 'style') {
          let inlineCss = attr.value;
          if (/expression\s*\(|javascript:/i.test(inlineCss)) {
            el.removeAttribute(attr.name);
            continue;
          }
          if (!allowRemoteImages) {
            inlineCss = stripCssRemoteUrls(inlineCss, () => {
              blockedRemoteImageCount++;
            });
            el.setAttribute('style', inlineCss);
          }
        }
      }

      // Open safe links (including <area> image maps and SVG <a xlink:href>) in a new tab
      if (LINK_TAGS.has(tag)) {
        const href = el.getAttribute('href') ?? el.getAttribute('xlink:href');
        if (href && !href.trim().startsWith('#')) {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
      }

      // Remote image handling
      if (!allowRemoteImages) {
        if (tag === 'img') {
          const src = el.getAttribute('src') || '';
          const srcset = el.getAttribute('srcset') || '';
          if (isRemoteHttpUrl(src) || (srcset && /https?:\/\/|\/\//i.test(srcset))) {
            blockedRemoteImageCount++;
            if (isLikelyTrackingPixel(el)) {
              el.remove();
              continue;
            }
            el.removeAttribute('src');
            el.removeAttribute('srcset');
            const alt = (el.getAttribute('alt') || '').trim();
            if (alt) {
              el.setAttribute('data-blocked-alt', alt);
              const badge = doc.createElement('span');
              badge.className = 'sift-blocked-img';
              badge.textContent = `[Image: ${alt}]`;
              el.replaceWith(badge);
            } else {
              el.remove();
            }
            continue;
          }
        }

        if (tag === 'source') {
          const srcset = el.getAttribute('srcset') || '';
          if (/https?:\/\/|\/\//i.test(srcset) || isRemoteHttpUrl(el.getAttribute('src') || '')) {
            blockedRemoteImageCount++;
            el.remove();
            continue;
          }
        }

        // Any other attribute that makes the browser fetch a remote resource:
        // <video poster/src>, <audio src>, <track src>, <svg><image href>, <use href>,
        // legacy `background`, etc. Links (`<a>`/`<area>` href/xlink:href) only load on click.
        let blockedHere = false;
        for (const attrName of REMOTE_FETCH_ATTRIBUTES) {
          if (LINK_ATTRIBUTES.has(attrName) && LINK_TAGS.has(tag)) continue;
          const value = el.getAttribute(attrName);
          if (value && isRemoteHttpUrl(value)) {
            el.removeAttribute(attrName);
            blockedHere = true;
          }
        }
        if (blockedHere) blockedRemoteImageCount++;
      } else if (tag === 'img') {
        el.setAttribute('referrerpolicy', 'no-referrer');
        el.setAttribute('loading', 'lazy');
      }
    }

    // Preserve any safe <style> blocks from <head>
    const headStyles = Array.from(doc.head.querySelectorAll('style'))
      .map((s) => s.outerHTML)
      .join('\n');
    sanitizedMarkup = `${headStyles}\n${doc.body.innerHTML}`;
  } else if (text && text.trim()) {
    sanitizedMarkup = `<pre class="sift-plain-text">${escapeHtml(linkifyPlainText(text))}</pre>`;
  } else {
    sanitizedMarkup = `<p class="sift-empty-body">This message has no readable body content.</p>`;
  }

  const wrapperBg = darkMode ? '#161920' : '#ffffff';
  const wrapperFg = darkMode ? '#e5e7eb' : '#1e293b';
  const linkColor = darkMode ? '#60a5fa' : '#1d4ed8';
  const leadSubtleFg = darkMode ? '#94a3b8' : '#64748b';
  const leadBorder = darkMode ? '#2b303c' : '#e2e8f0';

  let leadMarkup = '';
  if (articleHeader) {
    const subjectText = articleHeader.subject.trim() || '(No subject)';
    const bylineParts = [articleHeader.sourceTitle, articleHeader.dateFormatted]
      .map((part) => part.trim())
      .filter(Boolean);
    leadMarkup =
      `<div class="sift-article-lead" role="region" aria-label="Article header">` +
      `<div class="sift-article-title" role="heading" aria-level="1">${escapeHtml(subjectText)}</div>` +
      (bylineParts.length > 0
        ? `<div class="sift-article-byline">${escapeHtml(bylineParts.join(' · '))}</div>`
        : '') +
      `</div>\n`;
  }

  const srcdoc = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${buildEmailCsp(allowRemoteImages)}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    background: ${wrapperBg};
    color: ${wrapperFg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Georgia, sans-serif;
    font-size: 16px;
    line-height: 1.62;
    word-wrap: break-word;
    overflow-wrap: anywhere;
  }
  .sift-email-canvas {
    max-width: 760px;
    margin: 0 auto;
    padding: 24px 20px 56px;
    box-sizing: border-box;
  }
  .sift-email-canvas.sift-has-lead {
    padding: 14px 16px 48px;
  }
  .sift-article-lead {
    display: block !important;
    margin: 0 0 18px !important;
    padding: 6px 8px 14px !important;
    border-radius: 6px 6px 0 0 !important;
    background: ${wrapperBg} !important;
    color: ${wrapperFg} !important;
    border-bottom: 1px solid ${leadBorder} !important;
    text-align: left !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif !important;
  }
  .sift-article-title {
    display: block !important;
    margin: 0 0 6px !important;
    padding: 0 !important;
    color: ${wrapperFg} !important;
    font-family: inherit !important;
    font-size: 19px !important;
    font-weight: 700 !important;
    line-height: 1.3 !important;
    letter-spacing: -0.01em !important;
  }
  .sift-article-byline {
    display: block !important;
    margin: 0 !important;
    padding: 0 !important;
    color: ${leadSubtleFg} !important;
    font-family: inherit !important;
    font-size: 12.5px !important;
    font-weight: 400 !important;
    line-height: 1.4 !important;
  }
  img, video, svg {
    max-width: 100% !important;
    height: auto !important;
  }
  table {
    max-width: 100% !important;
  }
  a {
    color: ${linkColor};
  }
  pre.sift-plain-text {
    white-space: pre-wrap;
    font-family: inherit;
    font-size: 15.5px;
    line-height: 1.65;
    margin: 0;
  }
  .sift-blocked-img {
    display: inline-block;
    padding: 4px 9px;
    margin: 4px 0;
    border-radius: 6px;
    font-size: 12.5px;
    color: #64748b;
    border: 1px dashed #cbd5e1;
    background: rgba(148, 163, 184, 0.08);
  }
  .sift-empty-body {
    color: #64748b;
    font-style: italic;
  }
</style>
</head>
<body>
  <div class="sift-email-canvas${articleHeader ? ' sift-has-lead' : ''}">${leadMarkup}${sanitizedMarkup}</div>
</body>
</html>`;

  return { srcdoc, blockedRemoteImageCount };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function linkifyPlainText(text: string): string {
  // Keep plain text safe; links are rendered as readable text unless HTML was supplied
  return text;
}
