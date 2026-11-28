import { GmailLabel, MailTransport, RawGmailMessage } from '../types';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

const METADATA_HEADERS = [
  'From',
  'Subject',
  'Date',
  'List-Id',
  'List-Unsubscribe',
  'List-Unsubscribe-Post',
  'List-Archive',
  'Precedence',
  'Feedback-ID',
  'X-Campaign',
  'X-Mailchimp-Id',
];

const FORBIDDEN_MUTATION_LABELS = new Set(['TRASH', 'SPAM']);

export class GmailApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: string,
  ) {
    super(message);
    this.name = 'GmailApiError';
  }
}

/**
 * Guard enforcing the invariant that this app NEVER deletes, trashes, or marks
 * any message as spam.
 */
export function assertSafeLabelMutation(addLabelIds: string[], removeLabelIds: string[]): void {
  for (const id of addLabelIds) {
    if (FORBIDDEN_MUTATION_LABELS.has(id.toUpperCase())) {
      throw new Error(`Safety violation: refusing to apply forbidden label "${id}"`);
    }
  }
  // Ensure removeLabelIds are plain strings (no empty entries)
  for (const id of removeLabelIds) {
    if (!id.trim()) {
      throw new Error('Invalid empty label ID in removeLabelIds');
    }
  }
}

export class ConcurrencyGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      // The releasing task hands its slot straight to us (see below), so
      // `active` already counts this task when we wake.
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        // Transfer the slot without decrementing. Decrementing first would
        // let a caller arriving before `next` resumes take the slot too.
        next();
      } else {
        this.active--;
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface GmailClientOptions {
  getAccessToken: () => Promise<string>;
  /**
   * Gmail answered 401 for `rejectedToken`. Return a fresh token to retry
   * once, or null to fail the request.
   */
  onUnauthorized?: (rejectedToken: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  maxConcurrency?: number;
}

export class GmailRestTransport implements MailTransport {
  readonly isDemo = false;
  private readonly gate: ConcurrencyGate;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: GmailClientOptions) {
    this.gate = new ConcurrencyGate(opts.maxConcurrency ?? 14);
    this.fetchFn = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async requestJson<T>(
    path: string,
    init: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown } = {},
  ): Promise<T> {
    const method = init.method ?? 'GET';
    // Hard architectural guard: only GET, POST (create/modify), and PATCH (rename label) are permitted.
    if (path.includes('/trash') || path.includes('/delete') || path.includes('/batchDelete')) {
      throw new Error(`Safety violation: forbidden Gmail endpoint "${path}"`);
    }

    return this.gate.run(async () => {
      let attempt = 0;
      let refreshedAfter401 = false;

      while (true) {
        const token = await this.opts.getAccessToken();
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        };
        let serializedBody: string | undefined;
        if (init.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          serializedBody = JSON.stringify(init.body);
        }

        const resp = await this.fetchFn(`${GMAIL_API_BASE}${path}`, {
          method,
          headers,
          body: serializedBody,
        });

        if (resp.status === 401 && !refreshedAfter401 && this.opts.onUnauthorized) {
          refreshedAfter401 = true;
          const renewed = await this.opts.onUnauthorized(token);
          if (renewed) {
            continue;
          }
        }

        const isRateLimit = resp.status === 429 || resp.status === 503 || resp.status === 502;
        if ((isRateLimit || resp.status === 403) && attempt < 4) {
          const text = await resp.clone().text().catch(() => '');
          const retryable403 =
            resp.status === 403 && /rateLimitExceeded|userRateLimitExceeded|quota/i.test(text);
          if (isRateLimit || retryable403) {
            const delayMs = Math.min(4000, 250 * 2 ** attempt + Math.random() * 150);
            attempt++;
            await sleep(delayMs);
            continue;
          }
        }

        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new GmailApiError(
            `Gmail API ${method} ${path} failed (${resp.status})`,
            resp.status,
            errText,
          );
        }

        if (resp.status === 204) {
          return undefined as T;
        }
        return (await resp.json()) as T;
      }
    });
  }

  async getProfile(): Promise<{ emailAddress: string }> {
    return this.requestJson<{ emailAddress: string }>('/profile');
  }

  async listLabels(): Promise<GmailLabel[]> {
    const res = await this.requestJson<{ labels?: GmailLabel[] }>('/labels');
    return res.labels ?? [];
  }

  async createLabel(name: string): Promise<GmailLabel> {
    return this.requestJson<GmailLabel>('/labels', {
      method: 'POST',
      body: {
        name,
        labelListVisibility: 'labelHide',
        messageListVisibility: 'hide',
      },
    });
  }

  async renameLabel(id: string, newName: string): Promise<GmailLabel> {
    return this.requestJson<GmailLabel>(`/labels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        id,
        name: newName,
        labelListVisibility: 'labelHide',
        messageListVisibility: 'hide',
      },
    });
  }

  async listRecentMessages(
    windowDays: number,
    maxResults = 180,
  ): Promise<{ id: string; threadId: string }[]> {
    const q = `newer_than:${windowDays}d -in:chats -in:drafts -in:sent -in:trash -in:spam`;
    const out: { id: string; threadId: string }[] = [];
    let pageToken: string | undefined;

    while (out.length < maxResults) {
      const pageSize = Math.min(250, maxResults - out.length);
      const params = new URLSearchParams({
        q,
        maxResults: String(pageSize),
      });
      if (pageToken) params.set('pageToken', pageToken);

      const res = await this.requestJson<{
        messages?: { id: string; threadId: string }[];
        nextPageToken?: string;
      }>(`/messages?${params.toString()}`);

      if (res.messages) {
        out.push(...res.messages);
      }
      if (!res.nextPageToken || !res.messages || res.messages.length === 0) {
        break;
      }
      pageToken = res.nextPageToken;
    }

    return out.slice(0, maxResults);
  }

  async listMessageIdsByQuery(query: string, maxResults = 250, labelIds: string[] = []): Promise<string[]> {
    const params = new URLSearchParams({
      q: query,
      maxResults: String(Math.min(500, maxResults)),
    });
    for (const id of labelIds) params.append('labelIds', id);
    const res = await this.requestJson<{ messages?: { id: string }[] }>(
      `/messages?${params.toString()}`,
    );
    return (res.messages ?? []).map((m) => m.id);
  }

  async getMessageMetadata(id: string): Promise<RawGmailMessage> {
    const params = new URLSearchParams({ format: 'metadata' });
    for (const h of METADATA_HEADERS) {
      params.append('metadataHeaders', h);
    }
    return this.requestJson<RawGmailMessage>(
      `/messages/${encodeURIComponent(id)}?${params.toString()}`,
    );
  }

  async getMessageFull(id: string): Promise<RawGmailMessage> {
    return this.requestJson<RawGmailMessage>(
      `/messages/${encodeURIComponent(id)}?format=full`,
    );
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<string> {
    const res = await this.requestJson<{ data?: string }>(
      `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    return res.data ?? '';
  }

  async modifyMessageLabels(
    id: string,
    addLabelIds: string[],
    removeLabelIds: string[],
  ): Promise<string[]> {
    assertSafeLabelMutation(addLabelIds, removeLabelIds);
    const res = await this.requestJson<{ labelIds?: string[] }>(
      `/messages/${encodeURIComponent(id)}/modify`,
      {
        method: 'POST',
        body: { addLabelIds, removeLabelIds },
      },
    );
    return res.labelIds ?? [];
  }

  async batchModifyMessageLabels(
    ids: string[],
    addLabelIds: string[],
    removeLabelIds: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    assertSafeLabelMutation(addLabelIds, removeLabelIds);
    await this.requestJson<void>('/messages/batchModify', {
      method: 'POST',
      body: { ids, addLabelIds, removeLabelIds },
    });
  }
}
