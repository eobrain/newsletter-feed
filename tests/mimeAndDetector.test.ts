import { describe, expect, it } from 'vitest';
import { buildEmailMessage } from '../src/gmail/detector';
import {
  decodeBase64UrlText,
  decodeSnippetEntities,
  extractEmailBody,
  parseAddressHeader,
  parseUnsubscribeUrl,
} from '../src/gmail/mime';
import { RawGmailMessage } from '../src/types';

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('MIME decoding and newsletter detection', () => {
  it('decodes unpadded URL-safe base64 UTF-8 text including accented characters', () => {
    const original = 'Dia dhuit, Éamonn — “smart quotes” & €100';
    const b64url = toBase64Url(original);
    expect(decodeBase64UrlText(b64url, 'utf-8')).toBe(original);
  });

  it('extracts multipart/related HTML and resolves inline cid: images to data URIs', async () => {
    const rawPng = toBase64Url('fake-png-bytes');
    const msg: RawGmailMessage = {
      id: 'm1',
      threadId: 't1',
      payload: {
        mimeType: 'multipart/related',
        parts: [
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/plain', body: { data: toBase64Url('Plain fallback') } },
              {
                mimeType: 'text/html',
                body: { data: toBase64Url('<p>Hello <img src="cid:logo123@pub" /></p>') },
              },
            ],
          },
          {
            mimeType: 'image/png',
            headers: [{ name: 'Content-ID', value: '<logo123@pub>' }],
            body: { data: rawPng },
          },
        ],
      },
    };

    const body = await extractEmailBody(msg);
    expect(body.text).toBe('Plain fallback');
    expect(body.html).toContain('data:image/png;base64,');
    expect(body.html).not.toContain('cid:logo123@pub');
  });

  it('prefers https unsubscribe link over mailto when both are present', () => {
    const header = '<mailto:unsub@example.com?subject=unsubscribe>, <https://example.com/unsub?id=42>';
    expect(parseUnsubscribeUrl(header)).toBe('https://example.com/unsub?id=42');
  });

  it('parses RFC 5322 From headers cleanly', () => {
    expect(parseAddressHeader('"404 Media" <newsletter@404media.co>')).toEqual({
      name: '404 Media',
      email: 'newsletter@404media.co',
    });
    expect(parseAddressHeader('daily@techmeme.com')).toEqual({
      name: 'daily@techmeme.com',
      email: 'daily@techmeme.com',
    });
  });

  it('splits Google Alerts into distinct topic subscriptions and filters out receipts', () => {
    const alertA = buildEmailMessage(
      {
        id: 'a1',
        threadId: 'ta1',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'From', value: 'Google Alerts <googlealerts-noreply@google.com>' },
            { name: 'Subject', value: 'Google Alert - glasnevin' },
          ],
        },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'auto' },
    );

    const alertB = buildEmailMessage(
      {
        id: 'a2',
        threadId: 'ta2',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'From', value: 'Google Alerts <googlealerts-noreply@google.com>' },
            { name: 'Subject', value: 'Google Alert - istio' },
          ],
        },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'auto' },
    );

    expect(alertA.isNewsletter).toBe(true);
    expect(alertB.isNewsletter).toBe(true);
    expect(alertA.sourceId).toBe('alert:glasnevin');
    expect(alertB.sourceId).toBe('alert:istio');
    expect(alertA.sourceEncodedKey).not.toBe(alertB.sourceEncodedKey);

    const receipt = buildEmailMessage(
      {
        id: 'r1',
        threadId: 'tr1',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'From', value: 'Billing <billing@vendor.example>' },
            { name: 'Subject', value: 'Your receipt from Vendor #1029' },
            { name: 'List-Unsubscribe', value: '<https://vendor.example/prefs>' },
          ],
        },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'auto' },
    );
    expect(receipt.isNewsletter).toBe(false);

    // User explicit include override promotes even non-detected senders
    const forcedIncluded = buildEmailMessage(
      {
        id: 'r1',
        threadId: 'tr1',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'From', value: 'Billing <billing@vendor.example>' },
            { name: 'Subject', value: 'Your receipt from Vendor #1029' },
          ],
        },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'include' },
    );
    expect(forcedIncluded.isNewsletter).toBe(true);
  });

  it('splits LinkedIn Newsletters from newsletters-noreply@linkedin.com by author/publication', () => {
    const li1 = buildEmailMessage(
      {
        id: 'li1',
        threadId: 'tli1',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'From', value: '"Luiza Jarovsky" <newsletters-noreply@linkedin.com>' },
            { name: 'Subject', value: 'AI Governance Weekly' },
          ],
        },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'auto' },
    );
    const li2 = buildEmailMessage(
      {
        id: 'li2',
        threadId: 'tli2',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'From', value: '"OECD.AI Newsletter" <newsletters-noreply@linkedin.com>' },
            { name: 'Subject', value: 'Monthly Policy Roundup' },
          ],
        },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'auto' },
    );

    expect(li1.isNewsletter).toBe(true);
    expect(li2.isNewsletter).toBe(true);
    expect(li1.sourceEncodedKey).not.toBe(li2.sourceEncodedKey);
    expect(li1.sourceTitle).toBe('Luiza Jarovsky (LinkedIn)');
  });
});

describe('decodeSnippetEntities', () => {
  it('decodes common named and numeric entities and collapses whitespace', () => {
    expect(decodeSnippetEntities('Tom &amp; Jerry&#39;s &quot;Q&nbsp;&amp;&nbsp;A&quot; &lt;3 &#x1F600;  \n done')).toBe(
      'Tom & Jerry\'s "Q & A" <3 😀 done',
    );
    expect(decodeSnippetEntities('it&apos;s &#8212; fine')).toBe("it's — fine");
  });

  it('decodes each entity only once (no double-decoding of &amp;lt;)', () => {
    expect(decodeSnippetEntities('a &amp;lt;b&amp;gt; &amp;amp; &amp;#39;')).toBe('a &lt;b&gt; &amp; &#39;');
  });

  it('never throws on invalid code points; they become U+FFFD', () => {
    expect(decodeSnippetEntities('x &#99999999; y')).toBe('x � y');
    expect(decodeSnippetEntities('x &#x110000; y')).toBe('x � y');
    expect(decodeSnippetEntities('x &#999999999999999999999999; y')).toBe('x � y');
    expect(decodeSnippetEntities('nul &#0; surrogate &#xD800;')).toBe('nul � surrogate �');
  });

  it('leaves unknown entities and bare ampersands untouched', () => {
    expect(decodeSnippetEntities('AT&T &copy; &bogus; & more')).toBe('AT&T &copy; &bogus; & more');
  });

  it('buildEmailMessage survives a snippet with an invalid numeric entity', () => {
    const msg = buildEmailMessage(
      {
        id: 'bad-entity',
        threadId: 't',
        labelIds: ['INBOX', 'UNREAD'],
        snippet: 'Big news &#99999999; inside',
        payload: { headers: [{ name: 'From', value: 'News <news@example.com>' }] },
      },
      { itemUpLabelId: null, itemDownLabelId: null, getRuleForKey: () => 'auto' },
    );
    expect(msg.snippet).toBe('Big news � inside');
  });
});

describe('extractEmailBody inline cid: images', () => {
  const imagePart = (cid: string, data: string) => ({
    mimeType: 'image/png',
    headers: [{ name: 'Content-ID', value: `<${cid}>` }],
    body: { data: toBase64Url(data) },
  });
  const dataUri = (data: string) => `data:image/png;base64,${btoa(data)}`;

  it('does not let cid:img1 match inside cid:img10', async () => {
    const html = `<img src="cid:img1"><img src='cid:img10'><div style="background:url(cid:img1)"></div><img src=cid:img10>`;
    const msg: RawGmailMessage = {
      id: 'm',
      threadId: 't',
      payload: {
        mimeType: 'multipart/related',
        parts: [
          { mimeType: 'text/html', body: { data: toBase64Url(html) } },
          imagePart('img1', 'AAA'),
          imagePart('img10', 'BBB'),
        ],
      },
    };

    const body = await extractEmailBody(msg);

    expect(body.html).toBe(
      `<img src="${dataUri('AAA')}"><img src='${dataUri('BBB')}'>` +
        `<div style="background:url(${dataUri('AAA')})"></div><img src=${dataUri('BBB')}>`,
    );
  });

  it('handles Content-IDs with regex metacharacters and leaves unknown cids alone', async () => {
    const html = `<img src="cid:logo.1+x@mail.example"><img src="cid:logo.1+x@mail.example.org"><img src="cid:missing">`;
    const msg: RawGmailMessage = {
      id: 'm2',
      threadId: 't2',
      payload: {
        mimeType: 'multipart/related',
        parts: [
          { mimeType: 'text/html', body: { data: toBase64Url(html) } },
          imagePart('logo.1+x@mail.example', 'CCC'),
        ],
      },
    };

    const body = await extractEmailBody(msg);

    expect(body.html).toBe(
      `<img src="${dataUri('CCC')}"><img src="cid:logo.1+x@mail.example.org"><img src="cid:missing">`,
    );
  });
});
