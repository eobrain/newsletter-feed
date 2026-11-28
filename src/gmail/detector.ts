import { EmailMessage, ItemFeedback, RawGmailMessage, SubscriptionRule } from '../types';
import {
  decodeSnippetEntities,
  getHeader,
  parseAddressHeader,
  parseListIdHeader,
  parseUnsubscribeUrl,
} from './mime';
import { encodeSourceKey } from './stateLabels';

const NEWSLETTER_PLATFORM_PATTERNS: RegExp[] = [
  /(^|\.)substack\.com$/i,
  /(^|\.)beehiiv\.com$/i,
  /(^|\.)buttondown\.email$/i,
  /(^|\.)ghost\.io$/i,
  /(^|\.)convertkit\.com$/i,
  /(^|\.)ck\.page$/i,
  /(^|\.)list-manage\.com$/i,
  /(^|\.)mailchimp\.com$/i,
  /(^|\.)mailchimpapp\.com$/i,
  /(^|\.)constantcontact\.com$/i,
  /(^|\.)ccsend\.com$/i,
  /(^|\.)medium\.com$/i,
  /(^|\.)alphaxiv\.org$/i,
  /(^|\.)dev\.to$/i,
  /(^|\.)luma-mail\.com$/i,
  /(^|\.)every\.to$/i,
  /(^|\.)TLDRnewsletter\.com$/i,
];

/**
 * Operational / 1-to-1 transactional emails that often carry automated headers
 * or occasionally marketing footers, which should not clutter a reading feed
 * unless explicitly included by the user.
 */
const TRANSACTIONAL_SUBJECT_PATTERNS: RegExp[] = [
  /\b(verification code|security code|one-time passcode|two-step verification|2-step verification)\b/i,
  /\b(password reset|reset your password|new sign-in|sign-in attempt|security alert)\b/i,
  /\b(your receipt from|payment received|automatic rebill receipt|order confirmation|order shipped|out for delivery|package delivered)\b/i,
  /\b(monthly statement|account estatement|your statement is ready|invoice #|tax document)\b/i,
  /^(invitation|updated invitation|canceled event|accepted|declined):\s/i,
  /^new voicemail from\b/i,
];

const TRANSACTIONAL_LOCALPART_PATTERNS = /^(receipts?|billing|invoice|security|verify|otp|auth|orders?|shipping|tracking)$/i;

function matchesNewsletterPlatform(domainOrListId: string): boolean {
  return NEWSLETTER_PLATFORM_PATTERNS.some((re) => re.test(domainOrListId));
}

export interface SourceIdentity {
  sourceId: string;
  sourceTitle: string;
}

/**
 * Derive a stable, human-meaningful subscription identity (`sourceId` + `sourceTitle`).
 *
 * Special-cases Google Alerts (`googlealerts-noreply@google.com`) so each alert query
 * (`Google Alert - <Topic>`) becomes its own subscribable/ratable feed rather than
 * collapsing unrelated alert topics into a single bucket.
 */
export function resolveSourceIdentity(params: {
  senderName: string;
  senderEmail: string;
  listId: string | null;
  listLabel: string | null;
  subject: string;
}): SourceIdentity {
  const { senderName, senderEmail, listId, listLabel, subject } = params;

  if (senderEmail === 'googlealerts-noreply@google.com') {
    const alertMatch = /^google alert\s*[-–—:]\s*(.+)$/i.exec(subject.trim());
    if (alertMatch) {
      const topic = alertMatch[1].trim();
      return {
        sourceId: `alert:${topic.toLowerCase()}`,
        sourceTitle: `Google Alert: ${topic}`,
      };
    }
  }

  if (
    senderEmail === 'newsletters-noreply@linkedin.com' &&
    senderName &&
    !senderName.includes('@')
  ) {
    return {
      sourceId: `linkedin:${senderName.trim().toLowerCase()}`,
      sourceTitle: `${senderName.trim()} (LinkedIn)`,
    };
  }

  // Prefer human-friendly sender name unless it's just a bare email or generic "noreply"
  const cleanSenderName =
    senderName && !senderName.includes('@') && !/^no-?reply$/i.test(senderName)
      ? senderName
      : listLabel && !listLabel.includes('@')
        ? listLabel
        : senderName || senderEmail;

  if (listId) {
    // Some ESPs emit unique per-list IDs; use List-Id as canonical identifier
    return {
      sourceId: `list:${listId}`,
      sourceTitle: cleanSenderName,
    };
  }

  return {
    sourceId: `from:${senderEmail}`,
    sourceTitle: cleanSenderName,
  };
}

export interface DetectionResult {
  isAutoNewsletter: boolean;
  reasons: string[];
}

export function detectNewsletterFromHeaders(params: {
  senderEmail: string;
  subject: string;
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
  listArchive: string | null;
  listId: string | null;
  precedence: string | null;
  feedbackId: string | null;
  xCampaign: string | null;
  labelIds: string[];
}): DetectionResult {
  const {
    senderEmail,
    subject,
    listUnsubscribe,
    listUnsubscribePost,
    listArchive,
    listId,
    precedence,
    feedbackId,
    xCampaign,
    labelIds,
  } = params;

  const [localPart = '', domain = ''] = senderEmail.split('@');
  let score = 0;
  const reasons: string[] = [];

  if (senderEmail === 'googlealerts-noreply@google.com') {
    return { isAutoNewsletter: true, reasons: ['Google Alert'] };
  }

  if (
    senderEmail === 'newsletters-noreply@linkedin.com' ||
    senderEmail === 'editors-noreply@linkedin.com'
  ) {
    return { isAutoNewsletter: true, reasons: ['LinkedIn Newsletter'] };
  }

  const hasPlatform =
    matchesNewsletterPlatform(domain) || (listId ? matchesNewsletterPlatform(listId) : false);
  if (hasPlatform) {
    score += 4;
    reasons.push('Newsletter platform');
  }

  if (listUnsubscribe || listUnsubscribePost) {
    score += 3;
    reasons.push('List-Unsubscribe header');
  }

  if (listId) {
    score += 2;
    reasons.push('Mailing list ID');
  }

  if (listArchive) {
    score += 2;
    reasons.push('List-Archive header');
  }

  if (precedence && /\b(bulk|list)\b/i.test(precedence)) {
    score += 1;
    reasons.push(`Precedence: ${precedence.trim().toLowerCase()}`);
  }

  if (feedbackId || xCampaign) {
    score += 1;
    reasons.push('Campaign header');
  }

  if (labelIds.includes('CATEGORY_PROMOTIONS')) {
    score += 1;
  }

  const looksTransactionalSubject = TRANSACTIONAL_SUBJECT_PATTERNS.some((re) => re.test(subject));
  const looksTransactionalSender = TRANSACTIONAL_LOCALPART_PATTERNS.test(localPart);

  if (!hasPlatform && (looksTransactionalSubject || looksTransactionalSender)) {
    score -= 4;
  }

  return {
    isAutoNewsletter: score >= 3,
    reasons,
  };
}

export function buildEmailMessage(
  raw: RawGmailMessage,
  opts: {
    itemUpLabelId: string | null;
    itemDownLabelId: string | null;
    getRuleForKey: (encodedKey: string) => SubscriptionRule;
  },
): EmailMessage {
  const headers = raw.payload?.headers;
  const rawFrom = getHeader(headers, 'From');
  const subject = (getHeader(headers, 'Subject') || '(No subject)').trim();
  const dateHeader = getHeader(headers, 'Date') || '';
  const rawListId = getHeader(headers, 'List-Id');
  const rawListUnsub = getHeader(headers, 'List-Unsubscribe');
  const rawListUnsubPost = getHeader(headers, 'List-Unsubscribe-Post');
  const rawListArchive = getHeader(headers, 'List-Archive');
  const precedence = getHeader(headers, 'Precedence');
  const feedbackId = getHeader(headers, 'Feedback-ID');
  const xCampaign = getHeader(headers, 'X-Campaign') || getHeader(headers, 'X-Mailchimp-Id');

  const { name: senderName, email: senderEmail } = parseAddressHeader(rawFrom);
  const { label: listLabel, id: listId } = parseListIdHeader(rawListId);
  const unsubscribeUrl = parseUnsubscribeUrl(rawListUnsub);

  const { sourceId, sourceTitle } = resolveSourceIdentity({
    senderName,
    senderEmail,
    listId,
    listLabel,
    subject,
  });
  const sourceEncodedKey = encodeSourceKey(sourceId);

  const labelIds = raw.labelIds ? [...raw.labelIds] : [];
  const detection = detectNewsletterFromHeaders({
    senderEmail,
    subject,
    listUnsubscribe: rawListUnsub,
    listUnsubscribePost: rawListUnsubPost,
    listArchive: rawListArchive,
    listId,
    precedence,
    feedbackId,
    xCampaign,
    labelIds,
  });

  const rule = opts.getRuleForKey(sourceEncodedKey);
  const isNewsletter =
    rule === 'include'
      ? true
      : rule === 'exclude'
        ? false
        : detection.isAutoNewsletter;

  const parsedInternal = raw.internalDate ? Number.parseInt(raw.internalDate, 10) : Number.NaN;
  const parsedDateHeader = dateHeader ? Date.parse(dateHeader) : Number.NaN;
  const timestampMs = Number.isFinite(parsedInternal)
    ? parsedInternal
    : Number.isFinite(parsedDateHeader)
      ? parsedDateHeader
      : 0;

  let itemFeedback: ItemFeedback = null;
  if (opts.itemUpLabelId && labelIds.includes(opts.itemUpLabelId)) {
    itemFeedback = 'up';
  } else if (opts.itemDownLabelId && labelIds.includes(opts.itemDownLabelId)) {
    itemFeedback = 'down';
  }

  return {
    id: raw.id,
    threadId: raw.threadId,
    subject,
    snippet: decodeSnippetEntities(raw.snippet || ''),
    timestampMs,
    dateHeader,
    senderName,
    senderEmail,
    sourceId,
    sourceEncodedKey,
    sourceTitle,
    listId,
    unsubscribeUrl,
    autoDetectedNewsletter: detection.isAutoNewsletter,
    autoDetectReasons: detection.reasons,
    isNewsletter,
    isUnread: labelIds.includes('UNREAD'),
    isStarred: labelIds.includes('STARRED'),
    isInInbox: labelIds.includes('INBOX'),
    isImportant: labelIds.includes('IMPORTANT'),
    itemFeedback,
    labelIds,
  };
}
