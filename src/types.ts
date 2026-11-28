export type ItemFeedback = 'up' | 'down' | null;
export type SubscriptionFeedback = 'up' | 'down' | 'neutral';
export type SubscriptionRule = 'include' | 'exclude' | 'auto';
export type WindowDays = 7 | 14 | 21 | 30;

export interface ReaderPrefs {
  /** 0 = pure reverse chronological, 100 = pure predicted interestingness */
  blend: number;
  /** Remove INBOX label in Gmail automatically when reading an item */
  archiveOnRead: boolean;
  /** Load remote images automatically without per-message prompt */
  alwaysLoadImages: boolean;
  /** Recent email fetch window in days */
  windowDays: WindowDays;
}

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  blend: 55,
  archiveOnRead: false,
  alwaysLoadImages: false,
  windowDays: 21,
};

export interface GmailLabel {
  id: string;
  name: string;
  type?: 'system' | 'user';
  labelListVisibility?: string;
  messageListVisibility?: string;
}

export interface RawGmailHeader {
  name: string;
  value: string;
}

export interface RawGmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: RawGmailHeader[];
  body?: {
    size?: number;
    data?: string;
    attachmentId?: string;
  };
  parts?: RawGmailPart[];
}

export interface RawGmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: RawGmailPart;
}

export interface EmailMessage {
  id: string;
  threadId: string;
  subject: string;
  snippet: string;
  timestampMs: number;
  dateHeader: string;
  senderName: string;
  senderEmail: string;
  sourceId: string;
  sourceEncodedKey: string;
  sourceTitle: string;
  listId: string | null;
  unsubscribeUrl: string | null;
  autoDetectedNewsletter: boolean;
  autoDetectReasons: string[];
  isNewsletter: boolean;
  isUnread: boolean;
  isStarred: boolean;
  isInInbox: boolean;
  isImportant: boolean;
  itemFeedback: ItemFeedback;
  labelIds: string[];
}

export interface EmailBody {
  messageId: string;
  html: string | null;
  text: string | null;
}

export interface RankedEmail {
  email: EmailMessage;
  /** Predicted probability in (0, 1) that the user finds this email interesting */
  predictedInterest: number;
  /** Publication-level score in (0, 1) */
  publicationScore: number;
  /** Content/topic score in (0, 1) */
  topicScore: number;
  /** Combined time-decayed feed rank score */
  feedScore: number;
  /** Concise human-readable signals explaining the prediction */
  reasons: string[];
}

export interface NewsletterSubscriptionSummary {
  sourceId: string;
  sourceEncodedKey: string;
  title: string;
  senderEmail: string;
  listId: string | null;
  unsubscribeUrl: string | null;
  totalCount: number;
  unreadCount: number;
  readCount: number;
  likedCount: number;
  dislikedCount: number;
  starredCount: number;
  latestTimestampMs: number;
  feedback: SubscriptionFeedback;
  rule: SubscriptionRule;
  autoDetected: boolean;
  predictedInterest: number;
}

export type ActiveTab = 'feed' | 'read' | 'saved' | 'subscriptions';
export type ReadSubfilter = 'all' | 'inbox' | 'archived';

export interface MailTransport {
  readonly isDemo: boolean;
  getProfile(): Promise<{ emailAddress: string }>;
  listLabels(): Promise<GmailLabel[]>;
  createLabel(name: string): Promise<GmailLabel>;
  renameLabel(id: string, newName: string): Promise<GmailLabel>;
  listRecentMessages(windowDays: number, maxResults?: number): Promise<{ id: string; threadId: string }[]>;
  /** Ids matching the Gmail search `query` that also carry every label in `labelIds`. */
  listMessageIdsByQuery(query: string, maxResults?: number, labelIds?: string[]): Promise<string[]>;
  getMessageMetadata(id: string): Promise<RawGmailMessage>;
  getMessageFull(id: string): Promise<RawGmailMessage>;
  getAttachment(messageId: string, attachmentId: string): Promise<string>;
  modifyMessageLabels(id: string, addLabelIds: string[], removeLabelIds: string[]): Promise<string[]>;
  batchModifyMessageLabels(ids: string[], addLabelIds: string[], removeLabelIds: string[]): Promise<void>;
}
