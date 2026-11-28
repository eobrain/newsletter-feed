import { GmailLabel, MailTransport, RawGmailMessage } from '../types';
import { assertSafeLabelMutation } from './client';
import { LABEL_ITEM_DOWN, LABEL_ITEM_UP, LABEL_ROOT, encodeSourceKey } from './stateLabels';

function toBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

interface SeedItem {
  id: string;
  hoursAgo: number;
  from: string;
  listId?: string;
  listUnsub?: string;
  subject: string;
  snippet: string;
  html: string;
  labelIds: string[];
}

/**
 * In-memory Gmail-compatible transport for instant interactive preview and tests.
 * Uses the exact same label and message mutation semantics as Gmail REST v1.
 */
export class DemoMailTransport implements MailTransport {
  readonly isDemo = true;
  private labels: GmailLabel[] = [];
  private messages = new Map<string, RawGmailMessage>();
  private nextLabelSeq = 100;

  constructor(nowMs = Date.now()) {
    const likedSubKey = encodeSourceKey('list:404media.co');
    const demotedSubKey = encodeSourceKey('list:daily-deals.retailbuzz.example');

    this.labels = [
      { id: 'INBOX', name: 'INBOX', type: 'system' },
      { id: 'UNREAD', name: 'UNREAD', type: 'system' },
      { id: 'STARRED', name: 'STARRED', type: 'system' },
      { id: 'IMPORTANT', name: 'IMPORTANT', type: 'system' },
      { id: 'LBL_ROOT', name: LABEL_ROOT, type: 'user' },
      { id: 'LBL_UP', name: LABEL_ITEM_UP, type: 'user' },
      { id: 'LBL_DOWN', name: LABEL_ITEM_DOWN, type: 'user' },
      { id: 'LBL_SUB_1', name: `NewsletterFeed/Sub/up/${likedSubKey}`, type: 'user' },
      { id: 'LBL_SUB_2', name: `NewsletterFeed/Sub/down/${demotedSubKey}`, type: 'user' },
    ];

    const seeds: SeedItem[] = [
      {
        id: 'demo-1',
        hoursAgo: 0.4,
        from: 'RetailBuzz Deals <deals@retailbuzz.example>',
        listId: 'RetailBuzz Daily <daily-deals.retailbuzz.example>',
        listUnsub: '<https://retailbuzz.example/unsub>',
        subject: 'FLASH SALE: 40% off smart toaster ovens for the next 3 hours',
        snippet: 'Grab doorbuster savings on countertop appliances, travel mugs, and gift bundles before midnight.',
        html: `<h2>Weekend Doorbusters</h2><p>Save up to 40% on countertop ovens and travel gear through midnight.</p><img src="https://tracker.retailbuzz.example/open.gif" width="1" height="1" alt="" />`,
        labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      },
      {
        id: 'demo-2',
        hoursAgo: 2.5,
        from: '404 Media <newsletter@404media.co>',
        listId: '404 Media <404media.co>',
        listUnsub: '<https://www.404media.co/unsubscribe>',
        subject: 'How municipal license-plate readers quietly became a national search engine',
        snippet: 'Public-records disclosures show how local police queries cross state lines without a warrant or audit trail.',
        html: `<h1>How municipal license-plate readers quietly became a national search engine</h1>
               <p>Newly released audit logs from 140 agencies illustrate how local automated plate camera networks federate lookups nationwide by default.</p>
               <p>Researchers examining the retention policies noted that even cities with 30-day deletion rules remained searchable through external sharing agreements.</p>
               <blockquote>"Policy boundaries written for a single city database break down when every node can query the federation."</blockquote>
               <p><a href="https://www.404media.co">Read the full investigation on 404 Media</a></p>`,
        labelIds: ['INBOX', 'UNREAD', 'IMPORTANT'],
      },
      {
        id: 'demo-3',
        hoursAgo: 5.2,
        from: 'AI Policy Weekly <digest@aipolicyweekly.example>',
        listId: 'AI Policy Weekly <aipolicyweekly.example>',
        listUnsub: '<https://aipolicyweekly.example/unsubscribe>',
        subject: 'State privacy regulators compare notes on algorithmic transparency audits',
        snippet: 'Draft rulemaking in three states converges on structured pre-deployment risk assessments and user opt-out controls.',
        html: `<h1>State regulators compare notes on algorithmic audits</h1>
               <p>This week's briefing covers new rulemaking drafts focusing on user privacy controls, data minimization defaults, and independent evaluation standards.</p>
               <ul>
                 <li><strong>Pre-deployment documentation:</strong> clearer boundaries between model training and inference logs.</li>
                 <li><strong>User agency:</strong> plain-language controls without dark-pattern friction.</li>
               </ul>`,
        labelIds: ['INBOX', 'UNREAD'],
      },
      {
        id: 'demo-4',
        hoursAgo: 7.8,
        from: 'Techmeme <daily@techmeme.com>',
        listId: 'Techmeme Daily <daily.techmeme.com>',
        listUnsub: '<https://www.techmeme.com/newsletter>',
        subject: 'Browser vendors debate new sandbox primitives for client-side web apps',
        snippet: 'Plus: open-weights benchmark reproducibility, European cloud interoperability rules, and SQLite WASM updates.',
        html: `<h2>Top Stories</h2>
               <p><strong>Browser vendors propose stricter origin-isolated iframe capabilities</strong> — Engineers from major engines discussed declarative CSP profiles for untrusted HTML documents.</p>
               <p><strong>European cloud switching rules enter technical review</strong> — Egress fee caps and open API export formats take center stage.</p>`,
        labelIds: ['INBOX', 'UNREAD'],
      },
      {
        id: 'demo-5',
        hoursAgo: 11.0,
        from: 'Google Alerts <googlealerts-noreply@google.com>',
        subject: 'Google Alert - archaeogenetics ireland',
        snippet: 'Bronze Age coastal genomes from eastern Ireland clarify maritime trade networks across the Irish Sea.',
        html: `<h3>Google Alert — archaeogenetics ireland</h3>
               <p><strong>Bronze Age coastal genomes clarify Irish Sea exchange</strong><br/>
               A new open-access preprint analyzes 38 ancient genomes from Leinster coastal burials, tracing kinship and mobility.</p>`,
        labelIds: ['INBOX', 'UNREAD'],
      },
      {
        id: 'demo-6',
        hoursAgo: 16.5,
        from: 'GrowthHacks Weekly <hello@growthhacks.example>',
        listId: 'GrowthHacks <growthhacks.example>',
        listUnsub: '<https://growthhacks.example/unsub>',
        subject: '10 cold-outreach funnel templates to 10x your B2B SaaS pipeline',
        snippet: 'Copy-paste drip sequences, webinar urgency timers, and LinkedIn engagement pods that convert.',
        html: `<h2>10 Cold-Outreach Funnel Templates</h2><p>Boost your B2B SaaS conversion metrics with urgency countdown sequences.</p>`,
        labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      },
      {
        id: 'demo-7',
        hoursAgo: 20.0,
        from: 'Orbital Mechanics Notes <dispatch@orbitalnotes.substack.com>',
        listId: '<orbitalnotes.substack.com>',
        listUnsub: '<https://orbitalnotes.substack.com/action/disable_email>',
        subject: 'Why Europa Clipper’s magnetometer boom deployment mattered so much',
        snippet: 'Calibrating nano-Tesla field variations inside Jupiter’s radiation belts to measure subsurface ocean salinity.',
        html: `<h1>Europa Clipper's Magnetometer Calibration</h1>
               <p>Measuring induced magnetic fields around an icy moon requires separating weak ocean currents from Jupiter's magnetospheric plasma sheet.</p>
               <img src="https://images.orbitalnotes.example/europa-diagram.png" alt="Diagram of Europa induced magnetic field lines" />`,
        labelIds: ['INBOX', 'UNREAD'],
      },
      // Historical read / rated messages that train the topic & publication ranker
      {
        id: 'demo-hist-1',
        hoursAgo: 30,
        from: '404 Media <newsletter@404media.co>',
        listId: '404 Media <404media.co>',
        listUnsub: '<https://www.404media.co/unsubscribe>',
        subject: 'Inside the data broker market selling real-time mobile location privacy leaks',
        snippet: 'SDK telemetry embedded in weather and flashlight apps continues feeding ad-exchange location graphs.',
        html: `<p>Archived issue on mobile SDK location data brokers and privacy enforcement.</p>`,
        labelIds: ['LBL_UP', 'STARRED'], // Read, archived, liked, starred
      },
      {
        id: 'demo-hist-2',
        hoursAgo: 52,
        from: 'AI Policy Weekly <digest@aipolicyweekly.example>',
        listId: 'AI Policy Weekly <aipolicyweekly.example>',
        listUnsub: '<https://aipolicyweekly.example/unsubscribe>',
        subject: 'Evaluating frontier safety frameworks and public-interest transparency rules',
        snippet: 'Comparing independent audit access, privacy safeguards, and incident reporting thresholds.',
        html: `<p>Read issue on AI governance and privacy safeguards.</p>`,
        labelIds: ['INBOX', 'LBL_UP'], // Read, in inbox, liked
      },
      {
        id: 'demo-hist-3',
        hoursAgo: 68,
        from: 'GrowthHacks Weekly <hello@growthhacks.example>',
        listId: 'GrowthHacks <growthhacks.example>',
        listUnsub: '<https://growthhacks.example/unsub>',
        subject: '7 B2B SaaS webinar funnel hacks to crush Q4 quota',
        snippet: 'Pipeline velocity playbooks and automated drip sequences for outbound sales teams.',
        html: `<p>Previous GrowthHacks issue.</p>`,
        labelIds: ['INBOX', 'UNREAD', 'LBL_DOWN'], // Left unread & disliked
      },
      {
        id: 'demo-hist-4',
        hoursAgo: 74,
        from: 'Techmeme <daily@techmeme.com>',
        listId: 'Techmeme Daily <daily.techmeme.com>',
        listUnsub: '<https://www.techmeme.com/newsletter>',
        subject: 'Open-source maintainers adopt reproducible builds after package registry audit',
        snippet: 'New cryptographic attestations and sandboxed build runners cut supply-chain exposure.',
        html: `<p>Previous Techmeme digest (read).</p>`,
        labelIds: [], // Read & archived
      },
      // Non-newsletter transactional receipt (auto-excluded by detector, inspectable in Sources)
      {
        id: 'demo-tx-1',
        hoursAgo: 4,
        from: 'Cloud Billing <billing@cloudprovider.example>',
        subject: 'Your receipt from CloudProvider #94821',
        snippet: 'Payment received: $16.99 monthly hosting plan charged to card ending 5502.',
        html: `<p>Monthly automatic receipt.</p>`,
        labelIds: ['INBOX', 'UNREAD'],
      },
    ];

    for (const item of seeds) {
      const internalDate = String(Math.round(nowMs - item.hoursAgo * 3600 * 1000));
      const headers = [
        { name: 'From', value: item.from },
        { name: 'Subject', value: item.subject },
        { name: 'Date', value: new Date(Number(internalDate)).toUTCString() },
      ];
      if (item.listId) headers.push({ name: 'List-Id', value: item.listId });
      if (item.listUnsub) headers.push({ name: 'List-Unsubscribe', value: item.listUnsub });

      this.messages.set(item.id, {
        id: item.id,
        threadId: `thread-${item.id}`,
        labelIds: [...item.labelIds],
        snippet: item.snippet,
        internalDate,
        payload: {
          mimeType: 'multipart/alternative',
          headers,
          parts: [
            {
              mimeType: 'text/plain',
              body: { data: toBase64UrlUtf8(item.snippet) },
            },
            {
              mimeType: 'text/html',
              body: { data: toBase64UrlUtf8(item.html) },
            },
          ],
        },
      });
    }
  }

  async getProfile(): Promise<{ emailAddress: string }> {
    return { emailAddress: 'demo-reader@gmail.com' };
  }

  async listLabels(): Promise<GmailLabel[]> {
    return this.labels.map((l) => ({ ...l }));
  }

  async createLabel(name: string): Promise<GmailLabel> {
    const existing = this.labels.find((l) => l.name === name);
    if (existing) return { ...existing };
    const created: GmailLabel = {
      id: `LBL_CUSTOM_${++this.nextLabelSeq}`,
      name,
      type: 'user',
      labelListVisibility: 'labelHide',
      messageListVisibility: 'hide',
    };
    this.labels.push(created);
    return { ...created };
  }

  async renameLabel(id: string, newName: string): Promise<GmailLabel> {
    const target = this.labels.find((l) => l.id === id);
    if (!target) throw new Error(`Label not found: ${id}`);
    target.name = newName;
    return { ...target };
  }

  async listRecentMessages(windowDays: number): Promise<{ id: string; threadId: string }[]> {
    const cutoff = Date.now() - windowDays * 24 * 3600 * 1000;
    return Array.from(this.messages.values())
      .filter((m) => Number(m.internalDate || 0) >= cutoff)
      .sort((a, b) => Number(b.internalDate || 0) - Number(a.internalDate || 0))
      .map((m) => ({ id: m.id, threadId: m.threadId }));
  }

  async listMessageIdsByQuery(query: string, _maxResults?: number, labelIds: string[] = []): Promise<string[]> {
    const wantUnread = query.includes('is:unread');
    const wantStarred = query.includes('is:starred');
    const wantInbox = query.includes('in:inbox');
    return Array.from(this.messages.values())
      .filter((m) => {
        const ids = m.labelIds ?? [];
        if (!labelIds.every((l) => ids.includes(l))) return false;
        if (wantUnread && !ids.includes('UNREAD')) return false;
        if (wantStarred && !ids.includes('STARRED')) return false;
        if (wantInbox && !ids.includes('INBOX')) return false;
        return true;
      })
      .map((m) => m.id);
  }

  async getMessageMetadata(id: string): Promise<RawGmailMessage> {
    const msg = this.messages.get(id);
    if (!msg) throw new Error(`Message not found: ${id}`);
    return {
      id: msg.id,
      threadId: msg.threadId,
      labelIds: [...(msg.labelIds ?? [])],
      snippet: msg.snippet,
      internalDate: msg.internalDate,
      payload: {
        headers: [...(msg.payload?.headers ?? [])],
      },
    };
  }

  async getMessageFull(id: string): Promise<RawGmailMessage> {
    const msg = this.messages.get(id);
    if (!msg) throw new Error(`Message not found: ${id}`);
    return structuredClone(msg);
  }

  async getAttachment(): Promise<string> {
    return '';
  }

  async modifyMessageLabels(
    id: string,
    addLabelIds: string[],
    removeLabelIds: string[],
  ): Promise<string[]> {
    assertSafeLabelMutation(addLabelIds, removeLabelIds);
    const msg = this.messages.get(id);
    if (!msg) throw new Error(`Message not found: ${id}`);
    const removeSet = new Set(removeLabelIds);
    const next = new Set((msg.labelIds ?? []).filter((l) => !removeSet.has(l)));
    for (const a of addLabelIds) next.add(a);
    msg.labelIds = Array.from(next);
    return [...msg.labelIds];
  }

  async batchModifyMessageLabels(
    ids: string[],
    addLabelIds: string[],
    removeLabelIds: string[],
  ): Promise<void> {
    assertSafeLabelMutation(addLabelIds, removeLabelIds);
    for (const id of ids) {
      await this.modifyMessageLabels(id, addLabelIds, removeLabelIds);
    }
  }
}
