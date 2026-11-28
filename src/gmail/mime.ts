import { EmailBody, MailTransport, RawGmailHeader, RawGmailMessage, RawGmailPart } from '../types';

export function getHeader(headers: RawGmailHeader[] | undefined, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name.toLowerCase() === target) {
      return h.value;
    }
  }
  return null;
}

export function getAllHeaders(headers: RawGmailHeader[] | undefined, name: string): string[] {
  if (!headers) return [];
  const target = name.toLowerCase();
  return headers.filter((h) => h.name.toLowerCase() === target).map((h) => h.value);
}

/** Decode Gmail's URL-safe base64 (`-` and `_`, optional padding) into raw bytes. */
export function decodeBase64UrlBytes(data: string): Uint8Array {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function extractCharset(contentTypeHeader: string | null): string {
  if (!contentTypeHeader) return 'utf-8';
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentTypeHeader);
  if (!match) return 'utf-8';
  const raw = match[1].trim().toLowerCase();
  if (raw === 'utf8' || raw === 'utf-8') return 'utf-8';
  return raw;
}

export function decodeBase64UrlText(data: string, charset = 'utf-8'): string {
  const bytes = decodeBase64UrlBytes(data);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

export function base64UrlToStandardBase64(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return normalized + '='.repeat(padLen);
}

/** Decode HTML entities commonly present in Gmail `snippet` strings. */
export function decodeSnippetEntities(snippet: string): string {
  if (!snippet) return '';
  // Single pass, so text produced by one decode is never decoded again
  // (`&amp;lt;` -> `&lt;`, not `<`).
  return snippet
    .replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec?: string, hex?: string, name?: string) => {
      if (dec !== undefined) return codePointToString(Number.parseInt(dec, 10));
      if (hex !== undefined) return codePointToString(Number.parseInt(hex, 16));
      return NAMED_SNIPPET_ENTITIES[name!.toLowerCase()] ?? match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const NAMED_SNIPPET_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/**
 * Like String.fromCodePoint, but never throws: out-of-range values, NUL and
 * lone surrogates become U+FFFD, as an HTML parser would render them.
 */
function codePointToString(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '�';
  }
  return String.fromCodePoint(cp);
}

/**
 * Parse RFC 5322 `From` header such as:
 * - `"404 Media" <newsletter@404media.co>`
 * - `Techmeme <daily@techmeme.com>`
 * - `newsletter@example.com`
 */
export function parseAddressHeader(rawFrom: string | null): { name: string; email: string } {
  if (!rawFrom) {
    return { name: 'Unknown Sender', email: 'unknown@unknown' };
  }
  const trimmed = rawFrom.trim();
  const angleMatch = /^(.*?)\s*<\s*([^<>\s]+@[^<>\s]+)\s*>$/.exec(trimmed);
  if (angleMatch) {
    const email = angleMatch[2].trim().toLowerCase();
    const rawName = angleMatch[1]
      .trim()
      .replace(/^["']+|["']+$/g, '')
      .trim();
    const name = rawName || email;
    return { name, email };
  }
  const bareEmailMatch = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+)/.exec(trimmed);
  if (bareEmailMatch) {
    const email = bareEmailMatch[1].toLowerCase();
    return { name: email, email };
  }
  return { name: trimmed, email: trimmed.toLowerCase() };
}

/**
 * Parse RFC 2919 `List-Id` header such as `Techmeme Daily <daily.techmeme.com>`
 */
export function parseListIdHeader(rawListId: string | null): { label: string | null; id: string | null } {
  if (!rawListId) return { label: null, id: null };
  const trimmed = rawListId.trim();
  const angleMatch = /^(.*?)\s*<\s*([^<>]+)\s*>$/.exec(trimmed);
  if (angleMatch) {
    const label = angleMatch[1].trim().replace(/^["']+|["']+$/g, '').trim() || null;
    const id = angleMatch[2].trim().toLowerCase() || null;
    return { label, id };
  }
  return { label: null, id: trimmed.toLowerCase() || null };
}

/**
 * Extract safe external unsubscribe link from RFC 2369 `List-Unsubscribe`,
 * preferring `https://` over `mailto:`.
 */
export function parseUnsubscribeUrl(rawHeader: string | null): string | null {
  if (!rawHeader) return null;
  const bracketMatches = [...rawHeader.matchAll(/<\s*([^<>]+?)\s*>/g)].map((m) => m[1].trim());
  const candidates = bracketMatches.length > 0 ? bracketMatches : [rawHeader.trim()];

  const httpsUrl = candidates.find((u) => /^https:\/\//i.test(u));
  if (httpsUrl) return httpsUrl;

  const httpUrl = candidates.find((u) => /^http:\/\//i.test(u));
  if (httpUrl) return httpUrl;

  const mailtoUrl = candidates.find((u) => /^mailto:/i.test(u));
  if (mailtoUrl) return mailtoUrl;

  return null;
}

/**
 * Matches `cid:<cid>` references to exactly this Content-ID. The lookahead
 * requires the reference to end there (closing quote, whitespace, `)` in CSS
 * `url()`, `>` or end of text), so `cid:img1` does not also match inside
 * `cid:img10`.
 */
function buildCidReferenceRegex(cid: string): RegExp {
  const escaped = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`cid:${escaped}(?=["'\\s)>]|$)`, 'gi');
}

interface InlineAsset {
  cid: string;
  mimeType: string;
  data?: string;
  attachmentId?: string;
}

/**
 * Recursively walk a Gmail MIME tree to extract `text/html`, `text/plain`,
 * and inline `cid:` image parts (`multipart/related`).
 */
export async function extractEmailBody(
  message: RawGmailMessage,
  transport?: MailTransport,
): Promise<EmailBody> {
  const htmlParts: string[] = [];
  const textParts: string[] = [];
  const inlineAssets: InlineAsset[] = [];

  function walk(part: RawGmailPart | undefined): void {
    if (!part) return;
    const mime = (part.mimeType || '').toLowerCase();
    const contentType = getHeader(part.headers, 'Content-Type');
    const charset = extractCharset(contentType);
    const contentIdRaw = getHeader(part.headers, 'Content-ID');

    if (contentIdRaw && mime.startsWith('image/')) {
      const cid = contentIdRaw.trim().replace(/^<|>$/g, '');
      if (cid) {
        inlineAssets.push({
          cid,
          mimeType: mime,
          data: part.body?.data,
          attachmentId: part.body?.attachmentId,
        });
      }
    }

    if (mime === 'text/html' && part.body?.data) {
      htmlParts.push(decodeBase64UrlText(part.body.data, charset));
      return;
    }

    if (mime === 'text/plain' && part.body?.data && !part.filename) {
      textParts.push(decodeBase64UrlText(part.body.data, charset));
      return;
    }

    if (part.parts && part.parts.length > 0) {
      for (const child of part.parts) {
        walk(child);
      }
      return;
    }

    // Fallback when top-level payload has body.data without explicit mimeType
    if (!mime && part.body?.data) {
      textParts.push(decodeBase64UrlText(part.body.data, charset));
    }
  }

  walk(message.payload);

  let html = htmlParts.length > 0 ? htmlParts.join('\n') : null;
  const text = textParts.length > 0 ? textParts.join('\n\n') : null;

  // Resolve inline `cid:` images referenced in the HTML body
  if (html && inlineAssets.length > 0) {
    for (const asset of inlineAssets) {
      const cidRegex = buildCidReferenceRegex(asset.cid);
      if (!cidRegex.test(html)) continue;

      let rawBase64Url = asset.data;
      if (!rawBase64Url && asset.attachmentId && transport) {
        try {
          rawBase64Url = await transport.getAttachment(message.id, asset.attachmentId);
        } catch {
          // Ignore individual inline attachment failure cleanly
        }
      }
      if (rawBase64Url) {
        const b64 = base64UrlToStandardBase64(rawBase64Url);
        const dataUri = `data:${asset.mimeType};base64,${b64}`;
        html = html.replace(buildCidReferenceRegex(asset.cid), () => dataUri);
      }
    }
  }

  return {
    messageId: message.id,
    html,
    text,
  };
}
