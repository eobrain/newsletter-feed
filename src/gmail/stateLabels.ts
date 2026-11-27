import {
  DEFAULT_READER_PREFS,
  GmailLabel,
  MailTransport,
  ReaderPrefs,
  SubscriptionFeedback,
  SubscriptionRule,
  WindowDays,
} from '../types';

/**
 * All persistent app state is stored directly in the user's Gmail account
 * using hidden user labels under `NewsletterFeed/...`.
 *
 * Gmail API label rules enforced here:
 * - Total label name length <= 225 characters.
 * - Forward slashes (`/`) denote hierarchy.
 * - Commas (`,`) are forbidden in Gmail label names.
 * - Label modifications use create / patch (rename) and message label modify;
 *   neither messages nor labels are ever deleted.
 */

export const LABEL_ROOT = 'NewsletterFeed';
export const LABEL_ITEM_UP = `${LABEL_ROOT}/Liked`;
export const LABEL_ITEM_DOWN = `${LABEL_ROOT}/Disliked`;

const PREFIX_SUB = `${LABEL_ROOT}/Sub/`;
const PREFIX_OVERRIDE = `${LABEL_ROOT}/Override/`;
const PREFIX_PREFS = `${LABEL_ROOT}/Prefs/`;

const MAX_GMAIL_LABEL_LENGTH = 225;
const MAX_KEY_SLUG_LENGTH = 110;

const VALID_WINDOWS: ReadonlySet<number> = new Set([7, 14, 21, 30]);

/** Deterministic 32-bit FNV-1a hash formatted as 8 lowercase hex chars. */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Encodes an arbitrary canonical `sourceId` into a collision-resistant,
 * Gmail-label-safe token containing only `[a-z0-9._-]` and guaranteed to fit
 * well within Gmail's 225-character label limit.
 */
export function encodeSourceKey(sourceId: string): string {
  const normalized = sourceId.trim().toLowerCase();
  const slug = normalized
    .replace(/@/g, '_at_')
    .replace(/:/g, '--')
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, MAX_KEY_SLUG_LENGTH);
  const safeSlug = slug || 'source';
  return `${safeSlug}.h${fnv1aHex(normalized)}`;
}

export function buildSubFeedbackLabelName(
  encodedKey: string,
  feedback: SubscriptionFeedback,
): string {
  const name = `${PREFIX_SUB}${feedback}/${encodedKey}`;
  if (name.length > MAX_GMAIL_LABEL_LENGTH) {
    throw new Error(`Label exceeds Gmail 225-char limit: ${name.length}`);
  }
  return name;
}

export function buildOverrideLabelName(
  encodedKey: string,
  rule: SubscriptionRule,
): string {
  const name = `${PREFIX_OVERRIDE}${rule}/${encodedKey}`;
  if (name.length > MAX_GMAIL_LABEL_LENGTH) {
    throw new Error(`Label exceeds Gmail 225-char limit: ${name.length}`);
  }
  return name;
}

export function encodePrefsLabelName(prefs: ReaderPrefs): string {
  const blend = Math.max(0, Math.min(100, Math.round(prefs.blend)));
  const archive = prefs.archiveOnRead ? 1 : 0;
  const images = prefs.alwaysLoadImages ? 1 : 0;
  const windowDays: WindowDays = VALID_WINDOWS.has(prefs.windowDays)
    ? prefs.windowDays
    : DEFAULT_READER_PREFS.windowDays;
  return `${PREFIX_PREFS}b${blend}_a${archive}_i${images}_w${windowDays}`;
}

export function decodePrefsFromLabelName(labelName: string): ReaderPrefs | null {
  if (!labelName.startsWith(PREFIX_PREFS)) return null;
  const raw = labelName.slice(PREFIX_PREFS.length);
  const match = /^b(\d{1,3})_a([01])_i([01])_w(\d{1,2})$/.exec(raw);
  if (!match) return null;
  const blend = Math.max(0, Math.min(100, Number.parseInt(match[1], 10)));
  const archiveOnRead = match[2] === '1';
  const alwaysLoadImages = match[3] === '1';
  const parsedWindow = Number.parseInt(match[4], 10);
  const windowDays: WindowDays = VALID_WINDOWS.has(parsedWindow)
    ? (parsedWindow as WindowDays)
    : DEFAULT_READER_PREFS.windowDays;
  return { blend, archiveOnRead, alwaysLoadImages, windowDays };
}

export interface ParsedLabelState {
  itemUpLabelId: string | null;
  itemDownLabelId: string | null;
  prefsLabel: GmailLabel | null;
  prefs: ReaderPrefs;
  subFeedbackByKey: Map<string, { label: GmailLabel; feedback: SubscriptionFeedback }>;
  overrideByKey: Map<string, { label: GmailLabel; rule: SubscriptionRule }>;
}

export function parseGmailLabelState(labels: GmailLabel[]): ParsedLabelState {
  let itemUpLabelId: string | null = null;
  let itemDownLabelId: string | null = null;
  let prefsLabel: GmailLabel | null = null;
  let prefs: ReaderPrefs = { ...DEFAULT_READER_PREFS };

  const subFeedbackByKey = new Map<string, { label: GmailLabel; feedback: SubscriptionFeedback }>();
  const overrideByKey = new Map<string, { label: GmailLabel; rule: SubscriptionRule }>();

  for (const label of labels) {
    if (label.name === LABEL_ITEM_UP) {
      itemUpLabelId = label.id;
      continue;
    }
    if (label.name === LABEL_ITEM_DOWN) {
      itemDownLabelId = label.id;
      continue;
    }
    if (label.name.startsWith(PREFIX_PREFS)) {
      const decoded = decodePrefsFromLabelName(label.name);
      if (decoded) {
        prefsLabel = label;
        prefs = decoded;
      }
      continue;
    }
    if (label.name.startsWith(PREFIX_SUB)) {
      const rest = label.name.slice(PREFIX_SUB.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        const kind = rest.slice(0, slashIdx);
        const key = rest.slice(slashIdx + 1);
        if ((kind === 'up' || kind === 'down' || kind === 'neutral') && key) {
          subFeedbackByKey.set(key, { label, feedback: kind });
        }
      }
      continue;
    }
    if (label.name.startsWith(PREFIX_OVERRIDE)) {
      const rest = label.name.slice(PREFIX_OVERRIDE.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        const kind = rest.slice(0, slashIdx);
        const key = rest.slice(slashIdx + 1);
        if ((kind === 'include' || kind === 'exclude' || kind === 'auto') && key) {
          overrideByKey.set(key, { label, rule: kind });
        }
      }
    }
  }

  return {
    itemUpLabelId,
    itemDownLabelId,
    prefsLabel,
    prefs,
    subFeedbackByKey,
    overrideByKey,
  };
}

/**
 * Stateful coordinator that mutates and caches label-backed state in Gmail.
 */
export class GmailStateStore {
  private state: ParsedLabelState;
  private allLabels: GmailLabel[];

  constructor(
    private readonly transport: MailTransport,
    initialLabels: GmailLabel[],
  ) {
    this.allLabels = [...initialLabels];
    this.state = parseGmailLabelState(this.allLabels);
  }

  refreshFromLabels(labels: GmailLabel[]): void {
    this.allLabels = [...labels];
    this.state = parseGmailLabelState(this.allLabels);
  }

  getPrefs(): ReaderPrefs {
    return { ...this.state.prefs };
  }

  getItemUpLabelId(): string | null {
    return this.state.itemUpLabelId;
  }

  getItemDownLabelId(): string | null {
    return this.state.itemDownLabelId;
  }

  getSubscriptionFeedback(encodedKey: string): SubscriptionFeedback {
    return this.state.subFeedbackByKey.get(encodedKey)?.feedback ?? 'neutral';
  }

  getSubscriptionRule(encodedKey: string): SubscriptionRule {
    return this.state.overrideByKey.get(encodedKey)?.rule ?? 'auto';
  }

  private async ensureLabelByName(targetName: string): Promise<GmailLabel> {
    const existing = this.allLabels.find((l) => l.name === targetName);
    if (existing) return existing;
    try {
      const created = await this.transport.createLabel(targetName);
      this.allLabels.push(created);
      this.state = parseGmailLabelState(this.allLabels);
      return created;
    } catch {
      // Handle race condition if another tab created the label concurrently
      const refreshed = await this.transport.listLabels();
      this.refreshFromLabels(refreshed);
      const found = this.allLabels.find((l) => l.name === targetName);
      if (found) return found;
      throw new Error(`Unable to ensure Gmail label "${targetName}"`);
    }
  }

  async ensureItemFeedbackLabels(): Promise<{ upId: string; downId: string }> {
    await this.ensureLabelByName(LABEL_ROOT);
    const [up, down] = await Promise.all([
      this.ensureLabelByName(LABEL_ITEM_UP),
      this.ensureLabelByName(LABEL_ITEM_DOWN),
    ]);
    return { upId: up.id, downId: down.id };
  }

  async savePrefs(nextPrefs: ReaderPrefs): Promise<ReaderPrefs> {
    const targetName = encodePrefsLabelName(nextPrefs);
    if (this.state.prefsLabel) {
      if (this.state.prefsLabel.name === targetName) {
        return this.getPrefs();
      }
      const updated = await this.transport.renameLabel(this.state.prefsLabel.id, targetName);
      this.allLabels = this.allLabels.map((l) => (l.id === updated.id ? updated : l));
      this.state = parseGmailLabelState(this.allLabels);
      return this.getPrefs();
    }
    await this.ensureLabelByName(LABEL_ROOT);
    await this.ensureLabelByName(targetName);
    return this.getPrefs();
  }

  async setSubscriptionFeedback(
    encodedKey: string,
    feedback: SubscriptionFeedback,
  ): Promise<void> {
    const targetName = buildSubFeedbackLabelName(encodedKey, feedback);
    const existing = this.state.subFeedbackByKey.get(encodedKey);
    if (existing) {
      if (existing.label.name === targetName) return;
      const updated = await this.transport.renameLabel(existing.label.id, targetName);
      this.allLabels = this.allLabels.map((l) => (l.id === updated.id ? updated : l));
      this.state = parseGmailLabelState(this.allLabels);
      return;
    }
    if (feedback === 'neutral') return;
    await this.ensureLabelByName(LABEL_ROOT);
    await this.ensureLabelByName(targetName);
  }

  async setSubscriptionRule(
    encodedKey: string,
    rule: SubscriptionRule,
  ): Promise<void> {
    const targetName = buildOverrideLabelName(encodedKey, rule);
    const existing = this.state.overrideByKey.get(encodedKey);
    if (existing) {
      if (existing.label.name === targetName) return;
      const updated = await this.transport.renameLabel(existing.label.id, targetName);
      this.allLabels = this.allLabels.map((l) => (l.id === updated.id ? updated : l));
      this.state = parseGmailLabelState(this.allLabels);
      return;
    }
    if (rule === 'auto') return;
    await this.ensureLabelByName(LABEL_ROOT);
    await this.ensureLabelByName(targetName);
  }
}
