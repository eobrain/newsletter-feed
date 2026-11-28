import {
  EmailBody,
  EmailMessage,
  ItemFeedback,
  MailTransport,
  RawGmailMessage,
  ReaderPrefs,
  SubscriptionFeedback,
  SubscriptionRule,
} from '../types';
import { assertSafeLabelMutation } from './client';
import { buildEmailMessage } from './detector';
import { extractEmailBody } from './mime';
import { GmailStateStore } from './stateLabels';
import { rankEmailsAndSubscriptions, RankingOutput } from '../ranking/predictor';

export interface SyncProgress {
  loaded: number;
  total: number;
  phase: 'connecting' | 'fetching' | 'ready';
}

export class MailboxEngine {
  private userEmail = '';
  private stateStore!: GmailStateStore;
  private readonly rawMetadataById = new Map<string, RawGmailMessage>();
  private readonly bodyCacheById = new Map<string, EmailBody>();
  private messages: EmailMessage[] = [];
  private ranking: RankingOutput | null = null;
  private skippedMessageCount = 0;
  /** Blend being previewed or saved; overrides the stored value until saved. */
  private blendOverride: number | null = null;

  constructor(public readonly transport: MailTransport) {}

  getUserEmail(): string {
    return this.userEmail;
  }

  /** Messages whose metadata could not be fetched during the last load/refresh. */
  getSkippedMessageCount(): number {
    return this.skippedMessageCount;
  }

  /**
   * Fetch metadata for `ids` concurrently, caching each one that succeeds.
   * A single message failing (e.g. 404 because it was deleted between the
   * list call and the get call) must not abort the whole load; it is counted
   * in `skippedMessageCount` and, since it isn't cached, retried on the next
   * refresh().
   */
  private async fetchMetadataBatch(ids: string[]): Promise<{ failed: number; firstError?: unknown }> {
    const results = await Promise.allSettled(
      ids.map(async (id) => {
        const raw = await this.transport.getMessageMetadata(id);
        this.rawMetadataById.set(id, raw);
      }),
    );
    let failed = 0;
    let firstError: unknown;
    for (const r of results) {
      if (r.status === 'rejected') {
        if (failed === 0) firstError = r.reason;
        failed++;
      }
    }
    this.skippedMessageCount += failed;
    return { failed, firstError };
  }

  /**
   * Stored prefs, with any blend that is being previewed or is still being
   * saved to Gmail applied on top, so the UI and ranking show it at once.
   */
  getPrefs(): ReaderPrefs {
    const stored = this.stateStore.getPrefs();
    return this.blendOverride === null ? stored : { ...stored, blend: this.blendOverride };
  }

  /**
   * Re-rank locally with `blend` without saving it (e.g. while the blend
   * slider is being dragged). Pass `null` to drop the preview.
   */
  previewBlend(blend: number | null): void {
    this.blendOverride = blend;
    this.recomputeRanking();
  }

  getAllMessages(): EmailMessage[] {
    return this.messages;
  }

  getMessageById(id: string): EmailMessage | undefined {
    return this.messages.find((m) => m.id === id);
  }

  getRanking(): RankingOutput {
    if (!this.ranking) {
      this.recomputeRanking();
    }
    return this.ranking!;
  }

  private rebuildMessagesAndRanking(): void {
    const upId = this.stateStore.getItemUpLabelId();
    const downId = this.stateStore.getItemDownLabelId();

    const built: EmailMessage[] = [];
    for (const raw of this.rawMetadataById.values()) {
      built.push(
        buildEmailMessage(raw, {
          itemUpLabelId: upId,
          itemDownLabelId: downId,
          getRuleForKey: (key) => this.stateStore.getSubscriptionRule(key),
        }),
      );
    }
    built.sort((a, b) => b.timestampMs - a.timestampMs);
    this.messages = built;
    this.recomputeRanking();
  }

  recomputeRanking(nowMs?: number): RankingOutput {
    const prefs = this.getPrefs();
    this.ranking = rankEmailsAndSubscriptions(this.messages, {
      nowMs,
      blend: prefs.blend,
      getSubscriptionFeedback: (key) => this.stateStore.getSubscriptionFeedback(key),
      getSubscriptionRule: (key) => this.stateStore.getSubscriptionRule(key),
    });
    return this.ranking;
  }

  async loadInitial(onProgress?: (progress: SyncProgress) => void): Promise<void> {
    onProgress?.({ loaded: 0, total: 0, phase: 'connecting' });
    const [profile, labels] = await Promise.all([
      this.transport.getProfile(),
      this.transport.listLabels(),
    ]);
    this.userEmail = profile.emailAddress;
    this.stateStore = new GmailStateStore(this.transport, labels);

    const prefs = this.stateStore.getPrefs();
    const stubs = await this.transport.listRecentMessages(prefs.windowDays, 180);
    const total = stubs.length;
    onProgress?.({ loaded: 0, total, phase: 'fetching' });

    if (total === 0) {
      this.rawMetadataById.clear();
      this.rebuildMessagesAndRanking();
      onProgress?.({ loaded: 0, total: 0, phase: 'ready' });
      return;
    }

    // Fetch first batch immediately for fast time-to-first-feed, then stream remainder
    const firstBatchSize = Math.min(36, total);
    const firstBatch = stubs.slice(0, firstBatchSize);
    const remaining = stubs.slice(firstBatchSize);

    this.skippedMessageCount = 0;
    let loaded = 0;
    const firstResult = await this.fetchMetadataBatch(firstBatch.map((s) => s.id));
    loaded += firstBatch.length;
    // Nothing at all could be fetched (expired session, offline, ...): surface it
    if (firstResult.failed === firstBatch.length) {
      throw firstResult.firstError;
    }
    this.rebuildMessagesAndRanking();
    onProgress?.({ loaded, total, phase: remaining.length === 0 ? 'ready' : 'fetching' });

    if (remaining.length > 0) {
      const chunkSize = 48;
      for (let i = 0; i < remaining.length; i += chunkSize) {
        const chunk = remaining.slice(i, i + chunkSize);
        // The feed is already showing, so a failed later chunk only leaves
        // gaps; refresh() retries anything that isn't cached.
        await this.fetchMetadataBatch(chunk.map((s) => s.id));
        loaded += chunk.length;
        this.rebuildMessagesAndRanking();
        onProgress?.({
          loaded,
          total,
          phase: i + chunkSize >= remaining.length ? 'ready' : 'fetching',
        });
      }
    }
  }

  /**
   * Fast delta refresh:
   * - Reloads user labels (syncing newsletter ratings, rules, and preferences from other devices).
   * - Fetches metadata only for newly arrived messages in the window.
   * - Reconciles UNREAD, STARRED, and INBOX system states across all cached messages in 3 fast list queries.
   */
  async refresh(): Promise<void> {
    const labels = await this.transport.listLabels();
    this.stateStore.refreshFromLabels(labels);
    const prefs = this.stateStore.getPrefs();

    const baseFilter = `newer_than:${prefs.windowDays}d -in:chats -in:drafts -in:sent -in:trash -in:spam`;
    // Liked/Disliked are hidden user labels; list them by id (Gmail search
    // syntax for nested label names is fragile). Skip a label that does not
    // exist yet: no message can carry it.
    const upId = this.stateStore.getItemUpLabelId();
    const downId = this.stateStore.getItemDownLabelId();
    const idsWithLabel = (labelId: string | null): Promise<string[] | null> =>
      labelId ? this.transport.listMessageIdsByQuery(baseFilter, 250, [labelId]) : Promise.resolve(null);
    const [stubs, unreadIds, starredIds, inboxIds, upIds, downIds] = await Promise.all([
      this.transport.listRecentMessages(prefs.windowDays, 180),
      this.transport.listMessageIdsByQuery(`is:unread ${baseFilter}`, 250),
      this.transport.listMessageIdsByQuery(`is:starred ${baseFilter}`, 250),
      this.transport.listMessageIdsByQuery(`in:inbox ${baseFilter}`, 250),
      idsWithLabel(upId),
      idsWithLabel(downId),
    ]);

    const currentWindowSet = new Set(stubs.map((s) => s.id));
    for (const cachedId of Array.from(this.rawMetadataById.keys())) {
      if (!currentWindowSet.has(cachedId)) {
        this.rawMetadataById.delete(cachedId);
      }
    }

    const newIds = stubs.map((s) => s.id).filter((id) => !this.rawMetadataById.has(id));
    this.skippedMessageCount = 0;
    let allNewFailedError: unknown;
    if (newIds.length > 0) {
      const result = await this.fetchMetadataBatch(newIds);
      if (result.failed === newIds.length) {
        // Still reconcile the cached messages below, then report the failure
        allNewFailedError = result.firstError;
      }
    }

    // Reconcile UNREAD, STARRED, INBOX and the Liked/Disliked labels on
    // already-cached messages, so changes made elsewhere (Gmail, another
    // device) show up after a sync.
    const reconciled = new Map<string, Set<string>>([
      ['UNREAD', new Set(unreadIds)],
      ['STARRED', new Set(starredIds)],
      ['INBOX', new Set(inboxIds)],
    ]);
    if (upId && upIds) reconciled.set(upId, new Set(upIds));
    if (downId && downIds) reconciled.set(downId, new Set(downIds));

    const newIdSet = new Set(newIds);
    for (const [id, raw] of this.rawMetadataById.entries()) {
      if (newIdSet.has(id)) continue;
      const nextLabels = new Set((raw.labelIds ?? []).filter((l) => !reconciled.has(l)));
      for (const [labelId, holders] of reconciled) {
        if (holders.has(id)) nextLabels.add(labelId);
      }
      raw.labelIds = Array.from(nextLabels);
    }

    this.rebuildMessagesAndRanking();
    if (allNewFailedError !== undefined) {
      throw allNewFailedError;
    }
  }

  async getEmailBody(messageId: string): Promise<EmailBody> {
    const cached = this.bodyCacheById.get(messageId);
    if (cached) return cached;
    const full = await this.transport.getMessageFull(messageId);
    const body = await extractEmailBody(full, this.transport);
    this.bodyCacheById.set(messageId, body);
    return body;
  }

  private applyOptimisticLabels(
    messageId: string,
    addLabelIds: string[],
    removeLabelIds: string[],
  ): string[] | null {
    assertSafeLabelMutation(addLabelIds, removeLabelIds);
    const raw = this.rawMetadataById.get(messageId);
    if (!raw) return null;
    const prev = [...(raw.labelIds ?? [])];
    const removeSet = new Set(removeLabelIds);
    const updated = new Set(prev.filter((id) => !removeSet.has(id)));
    for (const addId of addLabelIds) {
      updated.add(addId);
    }
    raw.labelIds = Array.from(updated);
    this.rebuildMessagesAndRanking();
    return prev;
  }

  private async mutateMessageLabels(
    messageId: string,
    addLabelIds: string[],
    removeLabelIds: string[],
  ): Promise<void> {
    if (addLabelIds.length === 0 && removeLabelIds.length === 0) return;
    const previous = this.applyOptimisticLabels(messageId, addLabelIds, removeLabelIds);
    try {
      const authoritative = await this.transport.modifyMessageLabels(
        messageId,
        addLabelIds,
        removeLabelIds,
      );
      const raw = this.rawMetadataById.get(messageId);
      if (raw) {
        raw.labelIds = authoritative;
        this.rebuildMessagesAndRanking();
      }
    } catch (err) {
      const raw = this.rawMetadataById.get(messageId);
      if (raw && previous) {
        raw.labelIds = previous;
        this.rebuildMessagesAndRanking();
      }
      throw err;
    }
  }

  async markRead(messageId: string, forceArchive?: boolean): Promise<void> {
    const msg = this.getMessageById(messageId);
    if (!msg) return;
    const shouldArchive = forceArchive ?? this.getPrefs().archiveOnRead;
    const remove: string[] = [];
    if (msg.isUnread) remove.push('UNREAD');
    if (shouldArchive && msg.isInInbox) remove.push('INBOX');
    if (remove.length === 0) return;
    await this.mutateMessageLabels(messageId, [], remove);
  }

  async markUnread(messageId: string): Promise<void> {
    const msg = this.getMessageById(messageId);
    if (!msg || msg.isUnread) return;
    await this.mutateMessageLabels(messageId, ['UNREAD'], []);
  }

  async toggleArchive(messageId: string): Promise<void> {
    const msg = this.getMessageById(messageId);
    if (!msg) return;
    if (msg.isInInbox) {
      await this.mutateMessageLabels(messageId, [], ['INBOX']);
    } else {
      await this.mutateMessageLabels(messageId, ['INBOX'], []);
    }
  }

  async toggleStar(messageId: string): Promise<void> {
    const msg = this.getMessageById(messageId);
    if (!msg) return;
    if (msg.isStarred) {
      await this.mutateMessageLabels(messageId, [], ['STARRED']);
    } else {
      await this.mutateMessageLabels(messageId, ['STARRED'], []);
    }
  }

  async setItemFeedback(messageId: string, nextFeedback: ItemFeedback): Promise<void> {
    const { upId, downId } = await this.stateStore.ensureItemFeedbackLabels();
    const add: string[] = [];
    const remove: string[] = [];

    if (nextFeedback === 'up') {
      add.push(upId);
      remove.push(downId);
    } else if (nextFeedback === 'down') {
      add.push(downId);
      remove.push(upId);
    } else {
      remove.push(upId, downId);
    }
    await this.mutateMessageLabels(messageId, add, remove);
  }

  async setSubscriptionFeedback(
    sourceEncodedKey: string,
    feedback: SubscriptionFeedback,
  ): Promise<void> {
    await this.stateStore.setSubscriptionFeedback(sourceEncodedKey, feedback);
    this.recomputeRanking();
  }

  async setSubscriptionRule(
    sourceEncodedKey: string,
    rule: SubscriptionRule,
  ): Promise<void> {
    await this.stateStore.setSubscriptionRule(sourceEncodedKey, rule);
    this.rebuildMessagesAndRanking();
  }

  async updatePrefs(patch: Partial<ReaderPrefs>): Promise<ReaderPrefs> {
    const prevPrefs = this.stateStore.getPrefs();
    // Include a pending blend, so saving another pref does not write the old one back.
    const merged: ReaderPrefs = { ...this.getPrefs(), ...patch };
    const blend = patch.blend;
    if (blend !== undefined) {
      // Optimistic: re-rank now rather than after the Gmail round trip.
      this.previewBlend(blend);
    }
    let saved: ReaderPrefs;
    try {
      saved = await this.stateStore.savePrefs(merged);
    } catch (err) {
      // Roll back, unless a newer blend has been previewed since.
      if (blend !== undefined && this.blendOverride === blend) this.previewBlend(null);
      throw err;
    }
    if (blend !== undefined && this.blendOverride === blend) this.blendOverride = null;
    if (saved.windowDays !== prevPrefs.windowDays) {
      await this.refresh();
    } else {
      this.recomputeRanking();
    }
    return saved;
  }
}
