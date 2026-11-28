import { describe, expect, it } from 'vitest';
import { encodeSourceKey } from '../src/gmail/stateLabels';
import { rankEmailsAndSubscriptions } from '../src/ranking/predictor';
import { EmailMessage, SubscriptionFeedback } from '../src/types';

const NOW = 1_760_000_000_000;
const HOUR = 3600 * 1000;

function makeMsg(overrides: Partial<EmailMessage> & { id: string; sourceId: string; hoursAgo: number }): EmailMessage {
  const sourceEncodedKey = encodeSourceKey(overrides.sourceId);
  return {
    id: overrides.id,
    threadId: `t-${overrides.id}`,
    subject: overrides.subject ?? 'Sample Subject',
    snippet: overrides.snippet ?? 'Sample snippet content',
    timestampMs: NOW - overrides.hoursAgo * HOUR,
    dateHeader: '',
    senderName: overrides.sourceTitle ?? 'Pub',
    senderEmail: 'pub@example.com',
    sourceId: overrides.sourceId,
    sourceEncodedKey,
    sourceTitle: overrides.sourceTitle ?? 'Pub',
    listId: null,
    unsubscribeUrl: null,
    autoDetectedNewsletter: true,
    autoDetectReasons: ['List-Unsubscribe header'],
    isNewsletter: overrides.isNewsletter ?? true,
    isUnread: overrides.isUnread ?? true,
    isStarred: overrides.isStarred ?? false,
    isInInbox: overrides.isInInbox ?? true,
    isImportant: overrides.isImportant ?? false,
    itemFeedback: overrides.itemFeedback ?? null,
    labelIds: [],
  };
}

describe('Interestingness predictor and hybrid chronological ranker', () => {
  it('orders strictly reverse-chronologically at blend=0 and strictly by interest at blend=100', () => {
    const favSource = 'list:fav.example';
    const mehSource = 'list:meh.example';
    const subFb = new Map<string, SubscriptionFeedback>([
      [encodeSourceKey(favSource), 'up'],
      [encodeSourceKey(mehSource), 'down'],
    ]);

    const newerMeh = makeMsg({ id: 'm-new-meh', sourceId: mehSource, hoursAgo: 1 });
    const olderFav = makeMsg({ id: 'm-old-fav', sourceId: favSource, hoursAgo: 8 });

    const chrono = rankEmailsAndSubscriptions([newerMeh, olderFav], {
      nowMs: NOW,
      blend: 0,
      getSubscriptionFeedback: (k) => subFb.get(k) ?? 'neutral',
      getSubscriptionRule: () => 'auto',
    });
    expect(chrono.unreadFeed.map((r) => r.email.id)).toEqual(['m-new-meh', 'm-old-fav']);

    const balanced = rankEmailsAndSubscriptions([newerMeh, olderFav], {
      nowMs: NOW,
      blend: 55,
      getSubscriptionFeedback: (k) => subFb.get(k) ?? 'neutral',
      getSubscriptionRule: () => 'auto',
    });
    expect(balanced.unreadFeed.map((r) => r.email.id)).toEqual(['m-old-fav', 'm-new-meh']);

    const pureInterest = rankEmailsAndSubscriptions([newerMeh, olderFav], {
      nowMs: NOW,
      blend: 100,
      getSubscriptionFeedback: (k) => subFb.get(k) ?? 'neutral',
      getSubscriptionRule: () => 'auto',
    });
    expect(pureInterest.unreadFeed.map((r) => r.email.id)).toEqual(['m-old-fav', 'm-new-meh']);
  });

  it('learns topic affinity from liked vs disliked emails across different newsletters', () => {
    const history = [
      makeMsg({
        id: 'h1',
        sourceId: 'list:a.example',
        hoursAgo: 40,
        isUnread: false,
        itemFeedback: 'up',
        subject: 'Zero-knowledge privacy proofs in browser identity protocols',
        snippet: 'Cryptographic privacy guarantees for decentralized authentication',
      }),
      makeMsg({
        id: 'h2',
        sourceId: 'list:b.example',
        hoursAgo: 45,
        isUnread: false,
        itemFeedback: 'up',
        subject: 'Differential privacy budgets in search personalization',
        snippet: 'Cryptographic auditability and user privacy controls',
      }),
      makeMsg({
        id: 'h3',
        sourceId: 'list:c.example',
        hoursAgo: 42,
        isUnread: false,
        itemFeedback: 'down',
        subject: 'Celebrity handbag coupon roundup for spring shopping',
        snippet: 'Promo codes on luxury fashion clearance',
      }),
    ];

    const candidatePrivacy = makeMsg({
      id: 'cand-privacy',
      sourceId: 'list:brandnew.example',
      hoursAgo: 3,
      isUnread: true,
      subject: 'New cryptographic privacy controls proposed for web browsers',
      snippet: 'Decentralized authentication and auditability',
    });

    const candidateShopping = makeMsg({
      id: 'cand-shopping',
      sourceId: 'list:brandnew.example',
      hoursAgo: 3,
      isUnread: true,
      subject: 'Spring shopping promo codes and handbag clearance',
      snippet: 'Luxury fashion coupon roundup',
    });

    const out = rankEmailsAndSubscriptions(
      [...history, candidateShopping, candidatePrivacy],
      {
        nowMs: NOW,
        blend: 55,
        getSubscriptionFeedback: () => 'neutral',
        getSubscriptionRule: () => 'auto',
      },
    );

    const pPrivacy = out.rankedByMessageId.get('cand-privacy')!.predictedInterest;
    const pShopping = out.rankedByMessageId.get('cand-shopping')!.predictedInterest;
    expect(pPrivacy).toBeGreaterThan(pShopping + 0.15);
    expect(out.unreadFeed.map((r) => r.email.id)).toEqual(['cand-privacy', 'cand-shopping']);
  });

  it('separates unread emails into unreadFeed and read emails into readFeed', () => {
    const mUnread = makeMsg({ id: 'u1', sourceId: 'list:x', hoursAgo: 2, isUnread: true });
    const mRead = makeMsg({ id: 'r1', sourceId: 'list:x', hoursAgo: 1, isUnread: false });

    const out = rankEmailsAndSubscriptions([mUnread, mRead], {
      nowMs: NOW,
      blend: 55,
      getSubscriptionFeedback: () => 'neutral',
      getSubscriptionRule: () => 'auto',
    });

    expect(out.unreadFeed.map((x) => x.email.id)).toEqual(['u1']);
    expect(out.readFeed.map((x) => x.email.id)).toEqual(['r1']);
  });
});

describe('predictor leaves each email out of its own prediction', () => {
  const ctxFor = (fb: (key: string) => SubscriptionFeedback) => ({
    nowMs: NOW,
    blend: 55,
    getSubscriptionFeedback: fb,
    getSubscriptionRule: () => 'auto' as const,
  });

  const history = [
    makeMsg({ id: 'h1', sourceId: 'list:a', hoursAgo: 60, isUnread: false, itemFeedback: 'up',
      subject: 'Rust compiler internals explained', snippet: 'borrow checker deep dive' }),
    makeMsg({ id: 'h2', sourceId: 'list:a', hoursAgo: 70, isUnread: false,
      subject: 'Compiler optimization passes', snippet: 'register allocation basics' }),
    makeMsg({ id: 'h3', sourceId: 'list:b', hoursAgo: 80, isUnread: false, itemFeedback: 'down',
      subject: 'Celebrity gossip roundup', snippet: 'red carpet fashion recap' }),
    makeMsg({ id: 'h4', sourceId: 'list:b', hoursAgo: 90, isUnread: false, itemFeedback: 'down',
      subject: 'Fashion week gossip', snippet: 'designer handbag spotting' }),
  ];

  it('a rated email gets the same publication and topic scores as if it were unrated', () => {
    const shared = { sourceId: 'list:a', hoursAgo: 5, subject: 'Compiler borrow checker quirks',
      snippet: 'lifetimes variance subtyping puzzles' };
    const rated = makeMsg({ id: 'x', ...shared, isUnread: false, itemFeedback: 'up' });
    const unrated = makeMsg({ id: 'x', ...shared });

    const withRating = rankEmailsAndSubscriptions([...history, rated], ctxFor(() => 'neutral')).rankedByMessageId.get('x')!;
    const withoutRating = rankEmailsAndSubscriptions([...history, unrated], ctxFor(() => 'neutral')).rankedByMessageId.get('x')!;

    expect(withRating.publicationScore).toBeCloseTo(withoutRating.publicationScore, 10);
    expect(withRating.topicScore).toBeCloseTo(withoutRating.topicScore, 10);
  });

  it('an unrated email from a liked newsletter does not learn from its own words', () => {
    const liked = encodeSourceKey('list:liked');
    const shared = { hoursAgo: 4, subject: 'Quantum annealing hardware', snippet: 'qubit coherence benchmarks' };
    const fromLiked = makeMsg({ id: 'y', sourceId: 'list:liked', ...shared });
    const fromNeutral = makeMsg({ id: 'y', sourceId: 'list:neutral', ...shared });
    const fb = (key: string): SubscriptionFeedback => (key === liked ? 'up' : 'neutral');

    const a = rankEmailsAndSubscriptions([...history, fromLiked], ctxFor(fb)).rankedByMessageId.get('y')!;
    const b = rankEmailsAndSubscriptions([...history, fromNeutral], ctxFor(fb)).rankedByMessageId.get('y')!;

    expect(a.topicScore).toBeCloseTo(b.topicScore, 10);
  });
});
