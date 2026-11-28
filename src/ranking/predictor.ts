import {
  EmailMessage,
  NewsletterSubscriptionSummary,
  RankedEmail,
  SubscriptionFeedback,
  SubscriptionRule,
} from '../types';

/**
 * Online client-side interestingness predictor & time-decayed feed ranker.
 *
 * Combines:
 * 1. Empirical Bayes newsletter-level score (`P_pub`) from explicit subscription
 *    feedback (`Sub/up` / `Sub/down`), explicit email feedback (`Liked` / `Disliked` / `STARRED`),
 *    and historical open vs skipped-unread rates on older issues (> 48h old).
 * 2. Smoothed log-odds content model (`P_topic`) trained in milliseconds over
 *    subject + snippet vocabulary across all rated/observed issues in Gmail.
 * 3. Smooth hybrid ranking formula controlled by `blend` in [0, 100]:
 *      score = (P_interesting)^(2 * alpha) / (1 + ageHours / 18)^(2 * (1 - alpha))
 *    - alpha = 0   -> strictly reverse chronological
 *    - alpha = 0.5 -> balanced time-decayed expected interest
 *    - alpha = 1   -> strictly predicted interestingness (ties broken by recency)
 */

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'you', 'are',
  'was', 'were', 'have', 'has', 'had', 'not', 'but', 'what', 'all', 'can',
  'will', 'just', 'more', 'out', 'about', 'who', 'new', 'now', 'how', 'why',
  'when', 'where', 'into', 'over', 'after', 'than', 'them', 'they', 'their',
  'our', 'its', 'been', 'also', 'some', 'one', 'two', 'may', 'get', 'got',
  'here', 'there', 'today', 'week', 'weekly', 'daily', 'digest', 'newsletter',
  'edition', 'issue', 'update', 'updates', 'view', 'browser', 'unsubscribe',
  'email', 'read', 'online', 'forwarded', 'message', 'free', 'subscribe',
]);

const STALE_UNREAD_THRESHOLD_MS = 48 * 3600 * 1000;
const RECENCY_HALF_LIFE_HOURS = 18;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function logit(p: number): number {
  const safe = clamp(p, 0.005, 0.995);
  return Math.log(safe / (1 - safe));
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

export function extractWeightedTokens(subject: string, snippet: string): Map<string, number> {
  const counts = new Map<string, number>();

  const addTokens = (text: string, weight: number): void => {
    const words = text
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w));

    for (const w of words) {
      counts.set(w, (counts.get(w) ?? 0) + weight);
    }
  };

  addTokens(subject, 1.6);
  addTokens(snippet, 1.0);

  // Sublinear TF scaling so long snippets don't drown concise subjects
  for (const [token, rawWeight] of counts.entries()) {
    counts.set(token, 1 + Math.log(rawWeight));
  }
  return counts;
}

interface Observation {
  target: number; // in [0, 1]
  weight: number;
}

function deriveObservation(
  email: EmailMessage,
  nowMs: number,
  newestReadTimestampMs: number,
): Observation | null {
  if (email.itemFeedback === 'up') {
    return { target: 1.0, weight: 1.2 };
  }
  if (email.itemFeedback === 'down') {
    return { target: 0.0, weight: 1.2 };
  }
  if (email.isStarred) {
    return { target: 0.92, weight: 0.9 };
  }
  if (!email.isUnread) {
    return { target: 0.72, weight: 0.32 };
  }
  // Only treat an old unread newsletter as "skipped" if the user read newer newsletters after it
  const ageMs = nowMs - email.timestampMs;
  if (
    email.isUnread &&
    ageMs > STALE_UNREAD_THRESHOLD_MS &&
    newestReadTimestampMs > email.timestampMs
  ) {
    return { target: 0.24, weight: 0.22 };
  }
  return null;
}

export interface RankerContext {
  nowMs?: number;
  blend: number;
  getSubscriptionFeedback: (encodedKey: string) => SubscriptionFeedback;
  getSubscriptionRule: (encodedKey: string) => SubscriptionRule;
}

export interface RankingOutput {
  rankedByMessageId: Map<string, RankedEmail>;
  unreadFeed: RankedEmail[];
  readFeed: RankedEmail[];
  savedFeed: RankedEmail[];
  subscriptions: NewsletterSubscriptionSummary[];
}

export function rankEmailsAndSubscriptions(
  allMessages: EmailMessage[],
  ctx: RankerContext,
): RankingOutput {
  const nowMs = ctx.nowMs ?? Date.now();
  const alphaBlend = clamp(ctx.blend / 100, 0, 1);

  const newsletterMessages = allMessages.filter((m) => m.isNewsletter);

  // Find newest read newsletter timestamp for vacation-safe implicit skip inference
  let newestReadTimestampMs = 0;
  for (const m of newsletterMessages) {
    if (!m.isUnread && m.timestampMs > newestReadTimestampMs) {
      newestReadTimestampMs = m.timestampMs;
    }
  }

  // Precompute observations and token maps
  const obsById = new Map<string, Observation>();
  const tokensById = new Map<string, Map<string, number>>();
  const pubAccum = new Map<string, { pos: number; neg: number }>();

  const posTokenWeights = new Map<string, number>();
  const negTokenWeights = new Map<string, number>();
  /** How many emails contributed each token (for leave-one-out vocabulary size). */
  const tokenContributors = new Map<string, number>();
  let totalPosTokenMass = 0;
  let totalNegTokenMass = 0;

  /**
   * What each email added to the content model, so its own score can be
   * computed with it left out entirely: per-token weight is `posW * tf` /
   * `negW * tf`, summing to `posMass` / `negMass`.
   */
  interface TrainingContribution {
    posW: number;
    negW: number;
    posMass: number;
    negMass: number;
  }
  const contribById = new Map<string, TrainingContribution>();

  function addToContentModel(id: string, tokens: Map<string, number>, posW: number, negW: number): void {
    let posMass = 0;
    let negMass = 0;
    for (const [tok, tf] of tokens.entries()) {
      posTokenWeights.set(tok, (posTokenWeights.get(tok) ?? 0) + posW * tf);
      negTokenWeights.set(tok, (negTokenWeights.get(tok) ?? 0) + negW * tf);
      tokenContributors.set(tok, (tokenContributors.get(tok) ?? 0) + 1);
      posMass += posW * tf;
      negMass += negW * tf;
    }
    totalPosTokenMass += posMass;
    totalNegTokenMass += negMass;
    contribById.set(id, { posW, negW, posMass, negMass });
  }

  for (const m of newsletterMessages) {
    const tokens = extractWeightedTokens(m.subject, m.snippet);
    tokensById.set(m.id, tokens);

    const obs = deriveObservation(m, nowMs, newestReadTimestampMs);
    if (!obs) continue;
    obsById.set(m.id, obs);

    const posContrib = obs.weight * obs.target;
    const negContrib = obs.weight * (1 - obs.target);

    const pub = pubAccum.get(m.sourceEncodedKey) ?? { pos: 0, neg: 0 };
    pub.pos += posContrib;
    pub.neg += negContrib;
    pubAccum.set(m.sourceEncodedKey, pub);

    addToContentModel(m.id, tokens, posContrib, negContrib);
  }

  // Also let subscription-level explicit ratings seed vocabulary slightly on cold start
  for (const m of newsletterMessages) {
    if (obsById.has(m.id)) continue;
    const subFb = ctx.getSubscriptionFeedback(m.sourceEncodedKey);
    if (subFb === 'neutral') continue;
    const weight = 0.25;
    addToContentModel(m.id, tokensById.get(m.id)!, subFb === 'up' ? weight : 0, subFb === 'down' ? weight : 0);
  }

  const vocabSize = new Set([...posTokenWeights.keys(), ...negTokenWeights.keys()]).size;
  const smoothingKappa = 1.8;

  function computePubScore(encodedKey: string, excludeMsgId?: string): number {
    // Neutral Beta(2, 2) prior -> 0.50
    let pos = 2.0;
    let neg = 2.0;

    const subFb = ctx.getSubscriptionFeedback(encodedKey);
    if (subFb === 'up') {
      pos += 5.5;
    } else if (subFb === 'down') {
      neg += 5.5;
    }

    const acc = pubAccum.get(encodedKey);
    if (acc) {
      pos += acc.pos;
      neg += acc.neg;
      if (excludeMsgId) {
        const selfObs = obsById.get(excludeMsgId);
        if (selfObs) {
          pos = Math.max(0.5, pos - selfObs.weight * selfObs.target);
          neg = Math.max(0.5, neg - selfObs.weight * (1 - selfObs.target));
        }
      }
    }

    return clamp(pos / (pos + neg), 0.04, 0.96);
  }

  function computeTopicScore(
    email: EmailMessage,
  ): { score: number; topPositiveTerms: string[]; topNegativeTerms: string[] } {
    const tokens = tokensById.get(email.id) ?? extractWeightedTokens(email.subject, email.snippet);

    // Leave this email's own training contribution out of every count, so an
    // email's rating (or its newsletter's cold-start seed) is not used to
    // predict that same email.
    const self = contribById.get(email.id);
    const selfPosW = self?.posW ?? 0;
    const selfNegW = self?.negW ?? 0;
    const otherPosMass = Math.max(0, totalPosTokenMass - (self?.posMass ?? 0));
    const otherNegMass = Math.max(0, totalNegTokenMass - (self?.negMass ?? 0));

    if (otherPosMass + otherNegMass < 0.5 || tokens.size === 0) {
      return { score: 0.5, topPositiveTerms: [], topNegativeTerms: [] };
    }

    let otherVocabSize = vocabSize;
    if (self) {
      for (const tok of tokens.keys()) {
        if (tokenContributors.get(tok) === 1) otherVocabSize--;
      }
    }
    otherVocabSize = Math.max(1, otherVocabSize);

    const adjTotalPos = Math.max(0.1, otherPosMass);
    const adjTotalNeg = Math.max(0.1, otherNegMass);

    const scoredTerms: Array<{ term: string; lor: number }> = [];

    for (const [term, tf] of tokens.entries()) {
      const pCount = Math.max(0, (posTokenWeights.get(term) ?? 0) - selfPosW * tf);
      const nCount = Math.max(0, (negTokenWeights.get(term) ?? 0) - selfNegW * tf);
      if (pCount + nCount < 0.35) continue;

      const pRate = (pCount + smoothingKappa) / (adjTotalPos + otherVocabSize * smoothingKappa);
      const nRate = (nCount + smoothingKappa) / (adjTotalNeg + otherVocabSize * smoothingKappa);
      const lor = Math.log(pRate / nRate);
      scoredTerms.push({ term, lor });
    }

    if (scoredTerms.length === 0) {
      return { score: 0.5, topPositiveTerms: [], topNegativeTerms: [] };
    }

    scoredTerms.sort((a, b) => Math.abs(b.lor) - Math.abs(a.lor));
    const topK = scoredTerms.slice(0, 6);
    const avgLor = topK.reduce((sum, x) => sum + x.lor, 0) / topK.length;
    const topicProb = clamp(sigmoid(avgLor * 1.35), 0.12, 0.88);

    const topPositiveTerms = topK
      .filter((x) => x.lor > 0.22)
      .slice(0, 2)
      .map((x) => x.term);
    const topNegativeTerms = topK
      .filter((x) => x.lor < -0.22)
      .slice(0, 2)
      .map((x) => x.term);

    return { score: topicProb, topPositiveTerms, topNegativeTerms };
  }

  const rankedByMessageId = new Map<string, RankedEmail>();

  for (const email of newsletterMessages) {
    const pubScore = computePubScore(email.sourceEncodedKey, email.id);
    const { score: topicScore, topPositiveTerms, topNegativeTerms } = computeTopicScore(email);

    let itemDirectLogit = 0;
    if (email.itemFeedback === 'up') {
      itemDirectLogit = 2.3;
    } else if (email.itemFeedback === 'down') {
      itemDirectLogit = -2.3;
    } else if (email.isStarred) {
      itemDirectLogit = 1.4;
    } else if (email.isImportant) {
      itemDirectLogit = 0.08;
    }

    const combinedLogit = 1.0 * logit(pubScore) + 0.65 * logit(topicScore) + itemDirectLogit;
    const predictedInterest = clamp(sigmoid(combinedLogit), 0.03, 0.98);

    const ageHours = Math.max(0, (nowMs - email.timestampMs) / (3600 * 1000));
    const interestFactor = Math.pow(predictedInterest, 2 * alphaBlend);
    const recencyDecay = Math.pow(1 + ageHours / RECENCY_HALF_LIFE_HOURS, 2 * (1 - alphaBlend));
    const feedScore = interestFactor / recencyDecay;

    const reasons: string[] = [];
    const subFb = ctx.getSubscriptionFeedback(email.sourceEncodedKey);
    if (email.itemFeedback === 'up') {
      reasons.push('Liked issue');
    } else if (email.itemFeedback === 'down') {
      reasons.push('Disliked issue');
    } else if (email.isStarred) {
      reasons.push('Starred');
    }

    if (subFb === 'up') {
      reasons.push('Liked newsletter');
    } else if (subFb === 'down') {
      reasons.push('Demoted newsletter');
    } else if (pubScore >= 0.64) {
      reasons.push('Often read');
    } else if (pubScore <= 0.36) {
      reasons.push('Rarely read');
    }

    if (topPositiveTerms.length > 0) {
      reasons.push(`Topics: ${topPositiveTerms.join(', ')}`);
    } else if (topNegativeTerms.length > 0 && predictedInterest < 0.45) {
      reasons.push(`Muted topic: ${topNegativeTerms[0]}`);
    }

    rankedByMessageId.set(email.id, {
      email,
      predictedInterest,
      publicationScore: pubScore,
      topicScore,
      feedScore,
      reasons,
    });
  }

  const unreadFeed: RankedEmail[] = [];
  const readFeed: RankedEmail[] = [];
  const savedFeed: RankedEmail[] = [];

  for (const ranked of rankedByMessageId.values()) {
    if (ranked.email.isUnread) {
      unreadFeed.push(ranked);
    } else {
      readFeed.push(ranked);
    }
    if (ranked.email.isStarred || ranked.email.itemFeedback === 'up') {
      savedFeed.push(ranked);
    }
  }

  unreadFeed.sort((a, b) => {
    if (Math.abs(b.feedScore - a.feedScore) > 1e-9) {
      return b.feedScore - a.feedScore;
    }
    return b.email.timestampMs - a.email.timestampMs;
  });

  readFeed.sort((a, b) => b.email.timestampMs - a.email.timestampMs);
  savedFeed.sort((a, b) => b.email.timestampMs - a.email.timestampMs);

  // Build per-subscription summary across ALL messages (including excluded/non-detected if grouped by caller)
  const subGroups = new Map<string, EmailMessage[]>();
  for (const m of allMessages) {
    const arr = subGroups.get(m.sourceEncodedKey) ?? [];
    arr.push(m);
    subGroups.set(m.sourceEncodedKey, arr);
  }

  const subscriptions: NewsletterSubscriptionSummary[] = [];
  for (const [encodedKey, items] of subGroups.entries()) {
    items.sort((a, b) => b.timestampMs - a.timestampMs);
    const newest = items[0];
    const rule = ctx.getSubscriptionRule(encodedKey);
    const feedback = ctx.getSubscriptionFeedback(encodedKey);
    const unreadCount = items.filter((i) => i.isUnread).length;
    const likedCount = items.filter((i) => i.itemFeedback === 'up').length;
    const dislikedCount = items.filter((i) => i.itemFeedback === 'down').length;
    const starredCount = items.filter((i) => i.isStarred).length;

    subscriptions.push({
      sourceId: newest.sourceId,
      sourceEncodedKey: encodedKey,
      title: newest.sourceTitle,
      senderEmail: newest.senderEmail,
      listId: newest.listId,
      unsubscribeUrl: items.find((i) => i.unsubscribeUrl)?.unsubscribeUrl ?? null,
      totalCount: items.length,
      unreadCount,
      readCount: items.length - unreadCount,
      likedCount,
      dislikedCount,
      starredCount,
      latestTimestampMs: newest.timestampMs,
      feedback,
      rule,
      autoDetected: items.some((i) => i.autoDetectedNewsletter),
      predictedInterest: computePubScore(encodedKey),
    });
  }

  subscriptions.sort((a, b) => {
    if (Math.abs(b.predictedInterest - a.predictedInterest) > 0.02) {
      return b.predictedInterest - a.predictedInterest;
    }
    return b.latestTimestampMs - a.latestTimestampMs;
  });

  return {
    rankedByMessageId,
    unreadFeed,
    readFeed,
    savedFeed,
    subscriptions,
  };
}
