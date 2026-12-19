import { GoogleAuthSession, resolveConfiguredClientId } from '../auth/googleAuth';
import { GmailRestTransport } from '../gmail/client';
import { DemoMailTransport } from '../gmail/demoTransport';
import { MailboxEngine, SyncProgress } from '../gmail/mailboxEngine';
import { SanitizedEmailDocument, sanitizeEmailToSrcdoc } from '../sanitize/htmlSanitizer';
import {
  ActiveTab,
  EmailBody,
  ItemFeedback,
  NewsletterSubscriptionSummary,
  RankedEmail,
  ReadSubfilter,
  SubscriptionFeedback,
  WindowDays,
} from '../types';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Scrollable containers whose position should survive a re-render of the same tab. */
const SCROLL_PRESERVED_SELECTORS = ['.feed-list', '.subscriptions-pane'];

function ancestorChain(el: Element, stop: ParentNode): Element[] | null {
  const chain: Element[] = [];
  let cur: Node | null = el;
  while (cur && cur !== stop) {
    if (!(cur instanceof Element)) return null;
    chain.unshift(cur);
    cur = cur.parentNode;
  }
  return cur === stop ? chain : null;
}

function syncAttributes(target: Element, source: Element): void {
  for (const attr of Array.from(target.attributes)) {
    if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name);
  }
  for (const attr of Array.from(source.attributes)) {
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  }
}

/**
 * Replace the contents of `oldRoot` with the contents of `newRoot`, except
 * that `keepEl` (and the chain of ancestors leading to it) stays in the
 * document rather than being swapped for its counterpart `newKeepEl`.
 * Siblings at every level of that chain are replaced and the ancestors'
 * attributes are updated, so the result matches `newRoot` apart from
 * `keepEl` being the original node. `keepEl` itself is never moved, so an
 * iframe does not reload.
 *
 * Returns false (changing nothing) when the two trees don't have the same
 * shape along the chain, so the caller can fall back to a full replace.
 */
export function replaceChildrenKeeping(
  oldRoot: ParentNode,
  newRoot: ParentNode,
  keepEl: Element,
  newKeepEl: Element,
): boolean {
  const oldChain = ancestorChain(keepEl, oldRoot);
  const newChain = ancestorChain(newKeepEl, newRoot);
  if (!oldChain || !newChain || oldChain.length !== newChain.length) return false;
  if (oldChain.some((el, i) => el.tagName !== newChain[i].tagName)) return false;

  let oldParent: ParentNode = oldRoot;
  let newParent: ParentNode = newRoot;
  oldChain.forEach((oldEl, i) => {
    const newEl = newChain[i];
    const newKids = Array.from(newParent.childNodes);
    const idx = newKids.indexOf(newEl);
    for (const child of Array.from(oldParent.childNodes)) {
      if (child !== oldEl) child.remove();
    }
    oldEl.before(...newKids.slice(0, idx));
    oldEl.after(...newKids.slice(idx + 1));
    // Leave the preserved element's own attributes alone (e.g. srcdoc)
    if (i < oldChain.length - 1) syncAttributes(oldEl, newEl);
    oldParent = oldEl;
    newParent = newEl;
  });
  return true;
}

function skippedMessagesNote(count: number): string {
  return `${count} message${count === 1 ? '' : 's'} could not be loaded`;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!timestampMs) return '';
  const diffSec = Math.max(0, Math.round((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  const d = new Date(timestampMs);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function describeBlend(blend: number): string {
  if (blend <= 5) return 'Newest first';
  if (blend >= 95) return 'Best match first';
  if (blend < 40) return `Mostly newest (${blend}%)`;
  if (blend > 68) return `Mostly match (${blend}%)`;
  return `Balanced (${blend}%)`;
}

export type NavigationStage = 'initial' | 'feed' | 'article';

export interface SiftHistoryState {
  siftStage: NavigationStage;
  messageId?: string;
}

export class NewsletterAppView {
  private readonly auth: GoogleAuthSession;
  private engine: MailboxEngine | null = null;

  private activeTab: ActiveTab = 'feed';
  private readSubfilter: ReadSubfilter = 'all';
  private searchQuery = '';

  private selectedMessageId: string | null = null;
  /**
   * Keeps the item currently opened from the Main Feed anchored in the list
   * while reading on desktop, then removes it into Read as soon as selection moves.
   */
  private pinnedJustReadId: string | null = null;
  /**
   * Number of history entries pushed above `Initial` (`0` = Initial, `1` = Feed, `2` = Article).
   */
  private pushedHistoryDepth: 0 | 1 | 2 = 0;
  /** Count of in-flight `history.go(-n)` calls initiated by in-app controls. */
  private pendingProgrammaticPops = 0;

  private currentBody: EmailBody | null = null;
  private loadingBodyForId: string | null = null;
  private allowImagesForIds = new Set<string>();

  private syncProgress: SyncProgress | null = null;
  private isRefreshing = false;
  private authError: string | null = null;
  /** The Google token could not be renewed silently; show the sign-in-again banner. */
  private sessionExpired = false;
  private isReauthenticating = false;
  private showClientIdOverride = false;
  private showSettingsModal = false;
  private showShortcutsModal = false;
  private showMobileArticleSheet = false;
  private mobileSheetTriggerSelector: '#btn-mobile-more' | '#btn-mobile-source' = '#btn-mobile-more';
  private narrowMediaQuery: MediaQueryList | null = null;
  private darkMediaQuery: MediaQueryList | null = null;
  private toastMessage: string | null = null;
  private toastTimer: number | null = null;
  private blendSaveTimer: number | null = null;
  private sanitizedCache: { key: string; doc: SanitizedEmailDocument } | null = null;
  private lastRenderedTab: ActiveTab | null = null;
  private wasConnectedOnMount = false;

  constructor(private readonly root: HTMLElement) {
    this.auth = new GoogleAuthSession(resolveConfiguredClientId());
  }

  mount(): void {
    this.wasConnectedOnMount = this.root.isConnected;
    this.pushedHistoryDepth = 0;
    this.pendingProgrammaticPops = 0;
    this.auth.onReauthRequired(() => {
      if (!this.engine || this.engine.transport.isDemo || this.sessionExpired) return;
      this.sessionExpired = true;
      this.render();
    });
    this.narrowMediaQuery =
      typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 820px)') : null;
    this.darkMediaQuery =
      typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    this.narrowMediaQuery?.addEventListener?.('change', this.onViewportOrThemeChange);
    this.darkMediaQuery?.addEventListener?.('change', this.onViewportOrThemeChange);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('popstate', this.onPopState);
    window.history.replaceState({ siftStage: 'initial' } satisfies SiftHistoryState, '');
    this.render();
  }

  destroy(): void {
    this.narrowMediaQuery?.removeEventListener?.('change', this.onViewportOrThemeChange);
    this.narrowMediaQuery = null;
    this.darkMediaQuery?.removeEventListener?.('change', this.onViewportOrThemeChange);
    this.darkMediaQuery = null;
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('popstate', this.onPopState);
    this.auth.onReauthRequired(null);
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.blendSaveTimer !== null) {
      window.clearTimeout(this.blendSaveTimer);
      this.blendSaveTimer = null;
    }
  }

  /**
   * Run a Gmail-backed user action. Renders immediately (so optimistic label
   * changes show at once), shows `success` or a `failure` toast with the
   * error, and always re-renders when the action settles, so a rolled-back
   * optimistic change is reflected on screen and no rejection goes unhandled.
   */
  private runAction(
    action: () => Promise<unknown>,
    opts: { failure: string; success?: string; onSuccess?: () => void; always?: () => void },
  ): Promise<void> {
    let pending: Promise<unknown>;
    try {
      pending = action();
    } catch (err) {
      pending = Promise.reject(err);
    }
    this.render();
    return pending
      .then(
        () => {
          opts.onSuccess?.();
          if (opts.success) this.showToast(opts.success);
        },
        (err: unknown) => {
          this.showToast(`${opts.failure}: ${err instanceof Error ? err.message : String(err)}`);
        },
      )
      .finally(() => {
        opts.always?.();
        this.render();
      });
  }

  private showToast(msg: string): void {
    this.toastMessage = msg;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.renderToastOnly();
    this.toastTimer = window.setTimeout(() => {
      this.toastMessage = null;
      this.renderToastOnly();
    }, 3200);
  }

  private renderToastOnly(): void {
    const existing = this.root.querySelector('.toast-bar');
    if (existing) existing.remove();
    if (this.toastMessage) {
      const div = document.createElement('div');
      div.className = 'toast-bar';
      div.setAttribute('role', 'status');
      div.textContent = this.toastMessage;
      this.root.appendChild(div);
    }
  }

  private isDarkMode(): boolean {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  }

  private isNarrowViewport(): boolean {
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 820px)').matches;
    }
    return window.innerWidth > 0 && window.innerWidth <= 820;
  }

  private readonly onViewportOrThemeChange = (): void => {
    if (this.wasConnectedOnMount && !this.root.isConnected) {
      this.destroy();
      return;
    }
    const closedSheet = !this.isNarrowViewport() && this.showMobileArticleSheet;
    if (closedSheet) {
      this.showMobileArticleSheet = false;
    }
    if (this.engine && (this.selectedMessageId || closedSheet)) {
      this.render();
    }
  };

  private openMobileArticleSheet(triggerSelector: '#btn-mobile-more' | '#btn-mobile-source'): void {
    this.mobileSheetTriggerSelector = triggerSelector;
    this.showMobileArticleSheet = true;
    this.render();
    this.root.querySelector<HTMLButtonElement>('#btn-close-mobile-sheet')?.focus();
  }

  private closeMobileArticleSheet(opts?: { restoreFocus?: boolean }): void {
    if (!this.showMobileArticleSheet) return;
    this.showMobileArticleSheet = false;
    this.render();
    if (opts?.restoreFocus !== false && this.selectedMessageId) {
      this.root.querySelector<HTMLButtonElement>(this.mobileSheetTriggerSelector)?.focus();
    }
  }

  private enterFeedState(shouldRender = true): void {
    this.selectedMessageId = null;
    this.pinnedJustReadId = null;
    this.currentBody = null;
    this.loadingBodyForId = null;
    this.showSettingsModal = false;
    this.showShortcutsModal = false;
    this.showMobileArticleSheet = false;
    if (shouldRender) {
      this.render();
    }
  }

  private exitArticleToFeed(shouldRender = true): void {
    this.enterFeedState(shouldRender);
    if (this.pushedHistoryDepth === 2) {
      this.pushedHistoryDepth = 1;
      this.pendingProgrammaticPops++;
      window.history.go(-1);
    }
  }

  private enterInitialState(shouldRender = true): void {
    if (this.blendSaveTimer !== null) {
      window.clearTimeout(this.blendSaveTimer);
      this.blendSaveTimer = null;
    }
    this.engine = null;
    this.syncProgress = null;
    this.isRefreshing = false;
    this.sessionExpired = false;
    this.isReauthenticating = false;
    this.selectedMessageId = null;
    this.pinnedJustReadId = null;
    this.currentBody = null;
    this.loadingBodyForId = null;
    this.sanitizedCache = null;
    this.lastRenderedTab = null;
    this.showSettingsModal = false;
    this.showShortcutsModal = false;
    this.showMobileArticleSheet = false;
    this.allowImagesForIds.clear();
    if (shouldRender) {
      this.render();
    }
  }

  private readonly onPopState = (ev: PopStateEvent): void => {
    if (this.wasConnectedOnMount && !this.root.isConnected) {
      this.destroy();
      return;
    }
    if (this.pendingProgrammaticPops > 0) {
      this.pendingProgrammaticPops--;
      return;
    }

    const state = ev.state as Partial<SiftHistoryState> | null;
    const stage = state?.siftStage;

    // On mobile/Android, Back (or the back gesture) while the More bottom sheet
    // is open should dismiss only the sheet and leave the article open.
    if (this.showMobileArticleSheet && stage === 'feed' && this.engine && this.selectedMessageId) {
      this.pushedHistoryDepth = 2;
      window.history.pushState(
        { siftStage: 'article', messageId: this.selectedMessageId } satisfies SiftHistoryState,
        '',
      );
      this.closeMobileArticleSheet();
      return;
    }

    if (stage === 'article' && this.engine && state?.messageId) {
      if (this.engine.getMessageById(state.messageId)) {
        if (this.activeTab === 'subscriptions') {
          this.activeTab = 'feed';
        }
        this.pushedHistoryDepth = 2;
        void this.openMessage(state.messageId, { fromHistory: true });
        return;
      }
      this.pushedHistoryDepth = 1;
      window.history.replaceState({ siftStage: 'feed' } satisfies SiftHistoryState, '');
      this.enterFeedState(true);
      return;
    }

    if (stage === 'feed' && this.engine) {
      this.pushedHistoryDepth = 1;
      this.enterFeedState(true);
      return;
    }

    if ((stage === 'feed' || stage === 'article') && !this.engine) {
      this.pushedHistoryDepth = 0;
      window.history.replaceState({ siftStage: 'initial' } satisfies SiftHistoryState, '');
      this.enterInitialState(true);
      return;
    }

    this.pushedHistoryDepth = 0;
    this.auth.clearLocalSession();
    this.enterInitialState(true);
  };

  private async connectWithGoogle(clientIdInput?: string): Promise<void> {
    this.authError = null;
    if (clientIdInput !== undefined) {
      this.auth.setClientId(clientIdInput);
    }
    if (!this.auth.getClientId()) {
      this.authError = 'Enter a Google OAuth 2.0 Web Client ID (*.apps.googleusercontent.com) to authorize Gmail.';
      this.render();
      return;
    }

    try {
      await this.auth.requestInteractiveSignIn();
      const transport = new GmailRestTransport({
        getAccessToken: () => this.auth.getValidAccessToken(),
        onUnauthorized: (rejected) => this.auth.handleUnauthorized(rejected),
      });
      await this.startSessionWithTransport(new MailboxEngine(transport));
    } catch (err) {
      this.authError = err instanceof Error ? err.message : String(err);
      this.engine = null;
      this.syncProgress = null;
      this.render();
    }
  }

  private async startDemoSession(): Promise<void> {
    this.authError = null;
    const demoEngine = new MailboxEngine(new DemoMailTransport());
    await this.startSessionWithTransport(demoEngine);
  }

  private async startSessionWithTransport(engine: MailboxEngine): Promise<void> {
    this.engine = engine;
    this.sessionExpired = false;
    this.activeTab = 'feed';
    this.selectedMessageId = null;
    this.pinnedJustReadId = null;
    this.currentBody = null;
    this.loadingBodyForId = null;
    this.sanitizedCache = null;
    this.lastRenderedTab = null;
    this.showMobileArticleSheet = false;

    // Push Feed onto browser history before loadInitial streams its first batch,
    // so clicking an article while later chunks are still loading pushes Article
    // cleanly on top of Feed (depth 1 -> 2) rather than on top of Initial.
    if (this.pushedHistoryDepth === 0) {
      window.history.pushState({ siftStage: 'feed' } satisfies SiftHistoryState, '');
      this.pushedHistoryDepth = 1;
    } else if (this.pushedHistoryDepth === 2) {
      this.pushedHistoryDepth = 1;
      this.pendingProgrammaticPops++;
      window.history.go(-1);
    } else {
      window.history.replaceState({ siftStage: 'feed' } satisfies SiftHistoryState, '');
    }

    try {
      await engine.loadInitial((progress) => {
        if (this.engine !== engine) return;
        this.syncProgress = progress;
        if (engine.getUserEmail()) {
          this.auth.setUserEmailHint(engine.getUserEmail());
        }
        this.render();
      });
    } catch (err) {
      if (this.engine === engine) {
        const stepsBack = this.pushedHistoryDepth;
        this.pushedHistoryDepth = 0;
        this.enterInitialState(false);
        if (stepsBack > 0) {
          this.pendingProgrammaticPops++;
          window.history.go(-stepsBack);
        }
      }
      throw err;
    }
    if (this.engine !== engine) return;

    this.syncProgress = null;
    this.render();
    const skipped = engine.getSkippedMessageCount();
    if (skipped > 0) {
      this.showToast(`${skippedMessagesNote(skipped)}; they will be retried on the next sync`);
    }
  }

  private async handleSignOut(): Promise<void> {
    if (this.engine && !this.engine.transport.isDemo) {
      await this.auth.signOut();
    } else {
      this.auth.clearLocalSession();
    }
    const stepsBack = this.pushedHistoryDepth;
    this.pushedHistoryDepth = 0;
    this.enterInitialState(true);
    if (stepsBack > 0) {
      this.pendingProgrammaticPops++;
      window.history.go(-stepsBack);
    }
  }

  /**
   * "Sign in again" after the session expired. Runs from the click so the
   * Google popup is allowed. If a different account was picked, the loaded
   * mailbox belongs to someone else, so start a fresh session for it.
   */
  private async handleReauthenticate(): Promise<void> {
    const engine = this.engine;
    if (!engine || this.isReauthenticating) return;
    this.isReauthenticating = true;
    this.render();
    try {
      await this.auth.reauthenticate();
      const profile = await engine.transport.getProfile();
      this.sessionExpired = false;
      if (profile.emailAddress.toLowerCase() !== engine.getUserEmail().toLowerCase()) {
        this.isReauthenticating = false;
        await this.startSessionWithTransport(new MailboxEngine(engine.transport));
        this.showToast(`Signed in as ${profile.emailAddress}`);
        return;
      }
      this.isReauthenticating = false;
      await this.handleRefresh();
    } catch (err) {
      this.showToast(`Could not sign in again: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.isReauthenticating = false;
      this.render();
    }
  }

  private async handleRefresh(): Promise<void> {
    if (!this.engine || this.isRefreshing) return;
    this.isRefreshing = true;
    this.pinnedJustReadId = null;
    this.render();
    try {
      await this.engine.refresh();
      const skipped = this.engine.getSkippedMessageCount();
      this.showToast(skipped > 0 ? `Synced with Gmail (${skippedMessagesNote(skipped)})` : 'Synced with Gmail');
    } catch (err) {
      this.showToast(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.isRefreshing = false;
      this.render();
    }
  }

  /**
   * Compute visible items for the active list tab, preserving `pinnedJustReadId`
   * in the Main Feed while it remains the actively viewed desktop item.
   */
  private getVisibleListItems(): RankedEmail[] {
    if (!this.engine) return [];
    const ranking = this.engine.getRanking();

    let items: RankedEmail[];
    if (this.activeTab === 'feed') {
      items = [...ranking.unreadFeed];
      if (
        this.pinnedJustReadId &&
        this.selectedMessageId === this.pinnedJustReadId &&
        !items.some((r) => r.email.id === this.pinnedJustReadId)
      ) {
        const pinned = ranking.rankedByMessageId.get(this.pinnedJustReadId);
        if (pinned && pinned.email.isNewsletter) {
          items.push(pinned);
          items.sort((a, b) => {
            if (Math.abs(b.feedScore - a.feedScore) > 1e-9) {
              return b.feedScore - a.feedScore;
            }
            return b.email.timestampMs - a.email.timestampMs;
          });
        }
      }
    } else if (this.activeTab === 'read') {
      items = ranking.readFeed.filter((r) => {
        if (this.readSubfilter === 'inbox') return r.email.isInInbox;
        if (this.readSubfilter === 'archived') return !r.email.isInInbox;
        return true;
      });
    } else if (this.activeTab === 'saved') {
      items = [...ranking.savedFeed];
    } else {
      return [];
    }

    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return items;

    return items.filter(
      (r) =>
        r.email.subject.toLowerCase().includes(q) ||
        r.email.sourceTitle.toLowerCase().includes(q) ||
        r.email.snippet.toLowerCase().includes(q) ||
        r.email.senderEmail.toLowerCase().includes(q),
    );
  }

  private async openMessage(messageId: string, opts?: { fromHistory?: boolean }): Promise<void> {
    if (!this.engine) return;
    const msg = this.engine.getMessageById(messageId);
    if (!msg) return;

    if (!opts?.fromHistory) {
      if (this.pushedHistoryDepth < 2) {
        window.history.pushState({ siftStage: 'article', messageId } satisfies SiftHistoryState, '');
        this.pushedHistoryDepth = 2;
      } else {
        window.history.replaceState({ siftStage: 'article', messageId } satisfies SiftHistoryState, '');
      }
    }

    const wasUnread = msg.isUnread;
    this.selectedMessageId = messageId;
    this.showMobileArticleSheet = false;

    if (this.activeTab === 'feed') {
      this.pinnedJustReadId = messageId;
    } else {
      this.pinnedJustReadId = null;
    }

    this.currentBody = null;
    this.loadingBodyForId = messageId;
    this.render();

    const bodyPromise = this.engine.getEmailBody(messageId);
    const markReadPromise = wasUnread
      ? this.engine.markRead(messageId).catch((err) => {
          this.showToast(`Could not mark read in Gmail: ${err instanceof Error ? err.message : String(err)}`);
        })
      : Promise.resolve();

    try {
      const [body] = await Promise.all([bodyPromise, markReadPromise]);
      if (this.selectedMessageId === messageId) {
        this.currentBody = body;
        this.loadingBodyForId = null;
        this.render();
      }
    } catch (err) {
      if (this.selectedMessageId === messageId) {
        this.loadingBodyForId = null;
        this.showToast(`Failed to load message: ${err instanceof Error ? err.message : String(err)}`);
        this.render();
      }
    }
  }

  private stepSelection(delta: 1 | -1): void {
    if (!this.engine || this.activeTab === 'subscriptions') return;
    const visible = this.getVisibleListItems();
    if (visible.length === 0) return;

    const currentIdx = this.selectedMessageId
      ? visible.findIndex((r) => r.email.id === this.selectedMessageId)
      : -1;

    let targetIdx: number;
    if (currentIdx === -1) {
      targetIdx = delta === 1 ? 0 : visible.length - 1;
    } else {
      targetIdx = Math.max(0, Math.min(visible.length - 1, currentIdx + delta));
    }

    const targetId = visible[targetIdx]?.email.id;
    if (targetId && targetId !== this.selectedMessageId) {
      void this.openMessage(targetId);
    }
  }

  private async toggleItemFeedback(messageId: string, kind: 'up' | 'down'): Promise<void> {
    if (!this.engine) return;
    const msg = this.engine.getMessageById(messageId);
    if (!msg) return;
    const next: ItemFeedback = msg.itemFeedback === kind ? null : kind;
    try {
      const promise = this.engine.setItemFeedback(messageId, next);
      this.render();
      await promise;
      this.render();
    } catch (err) {
      this.showToast(`Failed to save rating: ${err instanceof Error ? err.message : String(err)}`);
      this.render();
    }
  }

  private async toggleSubFeedback(
    encodedKey: string,
    current: SubscriptionFeedback,
    kind: 'up' | 'down',
  ): Promise<void> {
    if (!this.engine) return;
    const next: SubscriptionFeedback = current === kind ? 'neutral' : kind;
    try {
      await this.engine.setSubscriptionFeedback(encodedKey, next);
      this.showToast(
        next === 'up'
          ? 'Boosted newsletter in Gmail'
          : next === 'down'
            ? 'Demoted newsletter in Gmail'
            : 'Cleared newsletter rating',
      );
      this.render();
    } catch (err) {
      this.showToast(`Failed to save newsletter rating: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private toggleStar(id: string): void {
    const engine = this.engine;
    if (!engine) return;
    void this.runAction(() => engine.toggleStar(id), { failure: 'Could not update star in Gmail' });
  }

  private toggleArchive(id: string, wasInInbox: boolean): void {
    const engine = this.engine;
    if (!engine) return;
    void this.runAction(() => engine.toggleArchive(id), {
      failure: wasInInbox ? 'Could not archive in Gmail' : 'Could not move back to Inbox',
      success: wasInInbox ? 'Archived in Gmail' : 'Moved back to Inbox',
    });
  }

  private toggleUnread(id: string, isUnread: boolean, markedUnreadToast: string): void {
    const engine = this.engine;
    if (!engine) return;
    if (isUnread) {
      void this.runAction(() => engine.markRead(id), { failure: 'Could not mark read in Gmail' });
    } else {
      this.pinnedJustReadId = null;
      void this.runAction(() => engine.markUnread(id), {
        failure: 'Could not mark unread in Gmail',
        success: markedUnreadToast,
      });
    }
  }

  private readonly onKeyDown = (ev: KeyboardEvent): void => {
    if (this.wasConnectedOnMount && !this.root.isConnected) {
      this.destroy();
      return;
    }
    if (!this.engine) return;
    // Leave browser/OS shortcuts (Ctrl+S, Cmd+E, Alt+[ ...) alone. AltGr is
    // reported as Ctrl+Alt on some platforms and is how many layouts type
    // `[` and `]`, so it still counts as a plain key.
    const altGr = ev.getModifierState?.('AltGraph') ?? false;
    if (ev.metaKey || ((ev.ctrlKey || ev.altKey) && !altGr)) return;
    const target = ev.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      if (ev.key === 'Escape') {
        target.blur();
      }
      return;
    }

    if (ev.key === '?') {
      ev.preventDefault();
      this.showMobileArticleSheet = false;
      this.showShortcutsModal = !this.showShortcutsModal;
      this.render();
      return;
    }

    if (ev.key === 'Escape') {
      if (this.showMobileArticleSheet) {
        this.closeMobileArticleSheet();
        return;
      }
      if (this.showSettingsModal || this.showShortcutsModal) {
        this.showSettingsModal = false;
        this.showShortcutsModal = false;
        this.render();
        return;
      }
      if (this.selectedMessageId) {
        this.exitArticleToFeed(true);
      }
      return;
    }

    if (this.showSettingsModal || this.showShortcutsModal || this.showMobileArticleSheet) return;

    if (ev.key === 'j') {
      ev.preventDefault();
      this.stepSelection(1);
    } else if (ev.key === 'k') {
      ev.preventDefault();
      this.stepSelection(-1);
    } else if (ev.key === 'r') {
      ev.preventDefault();
      void this.handleRefresh();
    } else if (this.selectedMessageId) {
      const id = this.selectedMessageId;
      const msg = this.engine.getMessageById(id);
      if (!msg) return;

      if (ev.key === 'u') {
        ev.preventDefault();
        this.toggleUnread(id, msg.isUnread, 'Marked unread in Gmail');
      } else if (ev.key === 'e') {
        ev.preventDefault();
        this.toggleArchive(id, msg.isInInbox);
      } else if (ev.key === 's') {
        ev.preventDefault();
        this.toggleStar(id);
      } else if (ev.key === '+' || ev.key === '=' || ev.key === ']') {
        ev.preventDefault();
        void this.toggleItemFeedback(id, 'up');
      } else if (ev.key === '-' || ev.key === '[') {
        ev.preventDefault();
        void this.toggleItemFeedback(id, 'down');
      }
    }
  };

  render(): void {
    if (!this.engine) {
      this.renderSignInScreen();
      this.renderToastOnly();
      return;
    }

    if (this.syncProgress && this.syncProgress.phase !== 'ready' && this.engine.getAllMessages().length === 0) {
      this.renderInitialLoadingScreen();
      this.renderToastOnly();
      return;
    }

    this.renderWorkspace();
    this.renderToastOnly();
  }

  private renderSignInScreen(): void {
    const presetClientId = this.auth.getClientId();
    const needsClientIdInput = !presetClientId || this.showClientIdOverride;
    const origin = window.location.origin;

    this.root.innerHTML = `
      <main class="auth-shell">
        <section class="auth-card">
          <div class="auth-brand">
            <img src="./icon.svg" alt="" />
            <div>
              <h1>Sift</h1>
            </div>
          </div>
          <p class="auth-lead">
            A static newsletter feed reader backed directly by your own Gmail account.
            Reads your recent subscriptions, predicts how interesting each issue is, and syncs read, star, archive, and rating state in Gmail.
          </p>

          <div class="auth-guarantees">
            <ul>
              <li><strong>No server database:</strong> Runs entirely in your browser against <code>gmail.googleapis.com</code>.</li>
              <li><strong>All state in Gmail:</strong> Uses native <code>UNREAD</code>, <code>STARRED</code>, and <code>INBOX</code> state plus hidden <code>NewsletterFeed/*</code> labels.</li>
              <li><strong>Never deletes mail:</strong> Requests <code>gmail.modify</code> only and never calls delete or trash.</li>
            </ul>
          </div>

          ${this.authError ? `<div class="error-banner">${escapeHtml(this.authError)}</div>` : ''}

          ${
            needsClientIdInput
              ? `
            <div class="auth-field">
              <label for="oauth-client-id">Google OAuth 2.0 Web Client ID</label>
              <input
                id="oauth-client-id"
                class="auth-input"
                type="text"
                placeholder="1234567890-abcdefg.apps.googleusercontent.com"
                value="${escapeHtml(presetClientId)}"
                autocomplete="off"
                spellcheck="false"
              />
            </div>
          `
              : ''
          }

          <div class="auth-actions">
            <button id="btn-google-signin" class="btn-google-signin" type="button">
              <svg class="google-g-icon" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <path fill="#4285F4" d="M17.64 9.2045c0-.6381-.0573-1.2518-.1636-1.8409H9v3.4814h4.8436c-.2086 1.125-.8427 2.0782-1.7959 2.7164v2.2581h2.9087c1.7018-1.5668 2.6836-3.874 2.6836-6.615z"/>
                <path fill="#34A853" d="M9 18c2.43 0 4.4673-.806 5.9564-2.1805l-2.9087-2.2581c-.8059.54-1.8368.859-3.0477.859-2.344 0-4.3282-1.5831-5.036-3.7104H.9574v2.3318C2.4382 15.9832 5.4818 18 9 18z"/>
                <path fill="#FBBC05" d="M3.964 10.71c-.18-.54-.2822-1.1168-.2822-1.71s.1023-1.17.2823-1.71V4.9582H.9573A8.9965 8.9965 0 0 0 0 9c0 1.4523.3477 2.8268.9573 4.0418L3.964 10.71z"/>
                <path fill="#EA4335" d="M9 3.5795c1.3214 0 2.5077.4541 3.4405 1.346l2.5813-2.5814C13.4632.8918 11.426 0 9 0 5.4818 0 2.4382 2.0168.9573 4.9582L3.964 7.29C4.6718 5.1627 6.6559 3.5795 9 3.5795z"/>
              </svg>
              <span>Sign in with Google</span>
            </button>
            <button id="btn-demo-mode" class="btn-secondary" type="button">
              Preview with Sample Inbox
            </button>
          </div>

          ${
            presetClientId && !this.showClientIdOverride
              ? `<p style="margin:12px 0 0;text-align:center;">
                   <button id="btn-toggle-clientid" type="button" style="background:none;border:none;color:var(--text-muted);font-size:12px;text-decoration:underline;">
                     Use a different OAuth Client ID
                   </button>
                 </p>`
              : ''
          }

          ${
            needsClientIdInput
              ? `
                <details class="auth-details" ${!presetClientId ? 'open' : ''}>
                  <summary>How to create a Google OAuth Client ID (for self-hosting)</summary>
                  <ol>
                    <li>In <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener noreferrer">Google Cloud Console</a>, enable the <strong>Gmail API</strong>.</li>
                    <li>Under <strong>Google Auth Platform → Audience / Scopes</strong>, add scope <code>https://www.googleapis.com/auth/gmail.modify</code> (and add your address under Test Users while in Testing mode).</li>
                    <li>Under <strong>Clients → Create Client</strong>, choose <strong>Web application</strong> and add Authorized JavaScript origin <code>${escapeHtml(origin)}</code>.</li>
                    <li>Paste the Client ID above, set <code>VITE_GOOGLE_CLIENT_ID</code> at build time, or bookmark <code>?client_id=YOUR_ID</code>.</li>
                  </ol>
                </details>
              `
              : ''
          }

          <footer class="auth-footer" aria-label="Legal and source links">
            <a href="/privacy.html">Privacy Policy</a>
            <span aria-hidden="true">·</span>
            <a href="/terms.html">Terms of Service</a>
            <span aria-hidden="true">·</span>
            <a href="https://github.com/eobrain/newsletter-feed" target="_blank" rel="noopener noreferrer">Source Code</a>
          </footer>
        </section>
      </main>
    `;

    this.root.querySelector('#btn-google-signin')?.addEventListener('click', () => {
      const inputEl = this.root.querySelector<HTMLInputElement>('#oauth-client-id');
      const idVal = inputEl ? inputEl.value.trim() : this.auth.getClientId();
      void this.connectWithGoogle(idVal);
    });

    this.root.querySelector('#btn-demo-mode')?.addEventListener('click', () => {
      void this.startDemoSession();
    });

    this.root.querySelector('#btn-toggle-clientid')?.addEventListener('click', () => {
      this.showClientIdOverride = true;
      this.render();
    });
  }

  private renderInitialLoadingScreen(): void {
    const p = this.syncProgress;
    const statusText =
      p?.phase === 'connecting'
        ? 'Connecting to Gmail and loading preferences...'
        : `Loading recent messages (${p?.loaded ?? 0} / ${p?.total ?? 0})...`;

    this.root.innerHTML = `
      <main class="auth-shell">
        <section class="auth-card" style="text-align:center;">
          <img src="./icon.svg" alt="" style="width:44px;height:44px;border-radius:10px;margin-bottom:12px;" />
          <h2 style="margin:0 0 8px;font-size:18px;">Preparing Your Feed</h2>
          <p style="margin:0;color:var(--text-secondary);">${escapeHtml(statusText)}</p>
        </section>
      </main>
    `;
  }

  private renderWorkspace(): void {
    const engine = this.engine!;
    const ranking = engine.getRanking();
    const prefs = engine.getPrefs();
    const activeSubs = ranking.subscriptions.filter(
      (s) => s.rule === 'include' || (s.rule === 'auto' && s.autoDetected),
    );

    const progressNote =
      this.syncProgress && this.syncProgress.phase === 'fetching'
        ? ` (${this.syncProgress.loaded}/${this.syncProgress.total})`
        : '';

    const isReadingArticle = Boolean(this.selectedMessageId && this.activeTab !== 'subscriptions');

    this.applyWorkspaceMarkup(`
      <header class="topbar${isReadingArticle ? ' topbar-reading-article' : ''}">
        <div class="topbar-left">
          <div class="brand-compact">
            <img src="./icon.svg" alt="" />
            <span>Sift</span>
          </div>
          <nav class="nav-tabs" aria-label="Feed views">
            <button class="nav-tab ${this.activeTab === 'feed' ? 'active' : ''}" data-tab="feed" type="button">
              Feed <span class="tab-count">${ranking.unreadFeed.length}</span>
            </button>
            <button class="nav-tab ${this.activeTab === 'read' ? 'active' : ''}" data-tab="read" type="button">
              Read <span class="tab-count">${ranking.readFeed.length}</span>
            </button>
            <button class="nav-tab ${this.activeTab === 'saved' ? 'active' : ''}" data-tab="saved" type="button">
              Saved <span class="tab-count">${ranking.savedFeed.length}</span>
            </button>
            <button class="nav-tab ${this.activeTab === 'subscriptions' ? 'active' : ''}" data-tab="subscriptions" type="button">
              Sources <span class="tab-count">${activeSubs.length}</span>
            </button>
          </nav>
        </div>

        <div class="topbar-right">
          ${engine.transport.isDemo ? `<span class="demo-badge">Sample Inbox</span>` : ''}
          <span class="account-pill" title="${escapeHtml(engine.getUserEmail())}">
            ${escapeHtml(engine.getUserEmail())}
          </span>
          <button id="btn-refresh" class="icon-btn" type="button" ${this.isRefreshing ? 'disabled' : ''} title="Sync with Gmail (r)">
            ${this.isRefreshing ? 'Syncing…' : `↻ Sync${progressNote}`}
          </button>
          <button id="btn-settings" class="icon-btn" type="button" title="Reader settings">
            Settings
          </button>
          <button id="btn-shortcuts" class="icon-btn" type="button" title="Keyboard shortcuts (?)">
            ?
          </button>
          <button id="btn-signout" class="icon-btn" type="button">
            ${engine.transport.isDemo ? 'Exit Demo' : 'Sign out'}
          </button>
        </div>
      </header>

      ${
        this.sessionExpired
          ? `
            <div class="session-banner" role="alert">
              <span>Your Google session expired. Changes can't be saved to Gmail until you sign in again.</span>
              <button id="btn-reauth" class="btn-primary" type="button" ${this.isReauthenticating ? 'disabled' : ''}>
                ${this.isReauthenticating ? 'Signing in…' : 'Sign in again'}
              </button>
            </div>
          `
          : ''
      }

      <div class="workspace ${isReadingArticle ? 'mobile-reading' : ''}">
        ${
          this.activeTab === 'subscriptions'
            ? this.renderSubscriptionsMarkup(ranking.subscriptions)
            : `
              ${this.renderListPaneMarkup(prefs.blend)}
              ${this.renderReaderPaneMarkup()}
            `
        }
      </div>

      ${this.showMobileArticleSheet && isReadingArticle ? this.renderMobileArticleSheetMarkup() : ''}
      ${this.showSettingsModal ? this.renderSettingsModalMarkup() : ''}
      ${this.showShortcutsModal ? this.renderShortcutsModalMarkup() : ''}
    `);

    this.bindWorkspaceEvents();
  }

  /**
   * Swap in freshly rendered workspace markup without disturbing what the
   * reader is looking at:
   *
   * - If the email iframe would be re-created with the same content, keep the
   *   existing live iframe instead. Re-assigning `srcdoc` (or detaching and
   *   re-attaching the element) reloads the document, which resets the
   *   reader's scroll position and re-fetches any allowed remote images.
   * - Keep the scroll position of the scrollable list panes when the tab is
   *   unchanged.
   *
   * Note: ancestors of a preserved iframe are reused, so event listeners must
   * not be bound to `.workspace`, `.reader-pane`, or `.reader-body-wrap`
   * (bindWorkspaceEvents runs on every render and would stack them).
   */
  private applyWorkspaceMarkup(html: string): void {
    const activeEl = document.activeElement;
    const focusedButtonId =
      activeEl instanceof HTMLButtonElement &&
      activeEl.id &&
      /^[A-Za-z0-9_-]+$/.test(activeEl.id) &&
      this.root.contains(activeEl)
        ? activeEl.id
        : null;

    const savedScroll =
      this.lastRenderedTab === this.activeTab
        ? SCROLL_PRESERVED_SELECTORS.map((sel) => this.root.querySelector(sel)?.scrollTop ?? 0)
        : null;
    this.lastRenderedTab = this.activeTab;

    const template = document.createElement('template');
    template.innerHTML = html;

    const oldFrame = this.root.querySelector<HTMLIFrameElement>('iframe.reader-iframe');
    const newFrame = template.content.querySelector<HTMLIFrameElement>('iframe.reader-iframe');
    const canKeepFrame =
      oldFrame !== null &&
      newFrame !== null &&
      oldFrame.dataset.renderKey !== undefined &&
      oldFrame.dataset.renderKey === newFrame.dataset.renderKey;

    if (!(canKeepFrame && replaceChildrenKeeping(this.root, template.content, oldFrame, newFrame))) {
      this.root.replaceChildren(template.content);
    }

    if (savedScroll) {
      SCROLL_PRESERVED_SELECTORS.forEach((sel, i) => {
        const el = this.root.querySelector(sel);
        if (el && savedScroll[i]) el.scrollTop = savedScroll[i];
      });
    }

    if (focusedButtonId) {
      this.root.querySelector<HTMLButtonElement>(`#${focusedButtonId}`)?.focus({ preventScroll: true });
    }
  }

  private renderListPaneMarkup(blend: number): string {
    const visible = this.getVisibleListItems();

    return `
      <aside class="list-pane">
        <div class="feed-controls">
          <div class="search-row">
            <input
              id="feed-search-input"
              class="search-input"
              type="search"
              placeholder="Filter newsletters or topics…"
              value="${escapeHtml(this.searchQuery)}"
            />
          </div>

          ${
            this.activeTab === 'feed'
              ? `
                <div class="blend-row">
                  <span>Newest</span>
                  <div class="blend-slider-wrap">
                    <input
                      id="blend-slider"
                      type="range"
                      min="0"
                      max="100"
                      step="5"
                      value="${blend}"
                      aria-label="Balance between newest and predicted interestingness"
                    />
                  </div>
                  <span>Interesting</span>
                </div>
                <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);">
                  <span id="blend-caption">${escapeHtml(describeBlend(blend))}</span>
                  <span>Read emails move to Read</span>
                </div>
              `
              : ''
          }

          ${
            this.activeTab === 'read'
              ? `
                <div class="subfilter-pills" role="group" aria-label="Read filter">
                  <button class="pill-btn ${this.readSubfilter === 'all' ? 'active' : ''}" data-readfilter="all" type="button">All Read</button>
                  <button class="pill-btn ${this.readSubfilter === 'inbox' ? 'active' : ''}" data-readfilter="inbox" type="button">In Inbox</button>
                  <button class="pill-btn ${this.readSubfilter === 'archived' ? 'active' : ''}" data-readfilter="archived" type="button">Archived</button>
                </div>
              `
              : ''
          }
        </div>

        ${
          visible.length === 0
            ? `
              <div class="empty-state">
                <h3>${
                  this.activeTab === 'feed'
                    ? 'All caught up'
                    : this.activeTab === 'read'
                      ? 'No read newsletters match'
                      : 'No saved issues yet'
                }</h3>
                <p>${
                  this.activeTab === 'feed'
                    ? 'Unread newsletters will appear here. Switch to the Read tab anytime to revisit past issues.'
                    : this.activeTab === 'read'
                      ? 'Emails you read from the main feed appear here.'
                      : 'Star an issue or mark it interesting (👍) to find it quickly here.'
                }</p>
              </div>
            `
            : `
              <ul class="feed-list" role="listbox" aria-label="Newsletter issues">
                ${visible.map((item) => this.renderFeedItemMarkup(item)).join('')}
              </ul>
            `
        }
      </aside>
    `;
  }

  private renderFeedItemMarkup(ranked: RankedEmail): string {
    const { email, predictedInterest, reasons } = ranked;
    const isSelected = email.id === this.selectedMessageId;
    const pct = Math.round(predictedInterest * 100);
    const matchClass =
      pct >= 64 ? 'match-high' : pct <= 38 ? 'match-low' : 'match-mid';

    const topReason = reasons[0] || ( !email.isInInbox ? 'Archived' : '' );

    return `
      <li
        class="feed-item ${isSelected ? 'selected' : ''} ${email.isUnread ? 'is-unread' : 'is-read'}"
        data-msgid="${escapeHtml(email.id)}"
        role="option"
        aria-selected="${isSelected ? 'true' : 'false'}"
      >
        <div class="item-top">
          <span class="item-source">
            ${email.isUnread ? `<span class="unread-dot" title="Unread"></span>` : ''}
            <span>${escapeHtml(email.sourceTitle)}</span>
          </span>
          <span class="item-time">${escapeHtml(formatRelativeTime(email.timestampMs))}</span>
        </div>

        <h3 class="item-subject">${escapeHtml(email.subject)}</h3>
        ${email.snippet ? `<p class="item-snippet">${escapeHtml(email.snippet)}</p>` : ''}

        <div class="item-meta-row">
          <div class="item-badges">
            <span class="match-badge ${matchClass}" title="Predicted interestingness: ${pct}%">
              ${pct}% match
            </span>
            ${topReason ? `<span class="reason-chip">${escapeHtml(topReason)}</span>` : ''}
            ${!email.isInInbox ? `<span class="reason-chip">Archived</span>` : ''}
          </div>

          <div class="item-quick-actions">
            <button
              class="mini-rate-btn ${email.itemFeedback === 'up' ? 'active-up' : ''}"
              data-quick-rate="up"
              data-msgid="${escapeHtml(email.id)}"
              type="button"
              title="Interesting email (+)"
            >👍</button>
            <button
              class="mini-rate-btn ${email.itemFeedback === 'down' ? 'active-down' : ''}"
              data-quick-rate="down"
              data-msgid="${escapeHtml(email.id)}"
              type="button"
              title="Not interesting email (-)"
            >👎</button>
            <button
              class="mini-rate-btn ${email.isStarred ? 'active-star' : ''}"
              data-quick-star="1"
              data-msgid="${escapeHtml(email.id)}"
              type="button"
              title="Toggle Gmail star (s)"
            >${email.isStarred ? '★' : '☆'}</button>
          </div>
        </div>
      </li>
    `;
  }

  private renderReaderPaneMarkup(): string {
    const engine = this.engine!;
    if (!this.selectedMessageId) {
      return `
        <main class="reader-pane">
          <div class="reader-empty">
            <h2 style="margin:0 0 6px;font-size:17px;color:var(--text-secondary);">Select an issue to read</h2>
            <p style="margin:0;max-width:360px;">
              Opening an issue marks it read in Gmail and moves it from your main feed to the Read tab.
              Use <kbd>j</kbd> / <kbd>k</kbd> to step through issues and <kbd>+</kbd> / <kbd>-</kbd> to train your ranking.
            </p>
          </div>
        </main>
      `;
    }

    const ranking = engine.getRanking();
    const ranked = ranking.rankedByMessageId.get(this.selectedMessageId);
    const email = ranked?.email ?? engine.getMessageById(this.selectedMessageId);
    if (!email) {
      return `<main class="reader-pane"><div class="reader-empty">Message not found.</div></main>`;
    }

    const subSummary = ranking.subscriptions.find(
      (s) => s.sourceEncodedKey === email.sourceEncodedKey,
    );
    const subFeedback: SubscriptionFeedback = subSummary?.feedback ?? 'neutral';
    const prefs = engine.getPrefs();
    const allowImages = prefs.alwaysLoadImages || this.allowImagesForIds.has(email.id);

    const dateFormatted = email.timestampMs
      ? new Date(email.timestampMs).toLocaleString(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : email.dateHeader;

    let iframeHtml = '';
    let blockedCount = 0;

    if (this.loadingBodyForId === email.id && !this.currentBody) {
      iframeHtml = `<div class="reader-loading">Loading email content from Gmail…</div>`;
    } else if (this.currentBody && this.currentBody.messageId === email.id) {
      const darkMode = this.isDarkMode();
      const inlineLeadHeader = this.isNarrowViewport();
      // Everything that affects the srcdoc. While it is unchanged, the live
      // iframe is kept in place across renders (see applyWorkspaceMarkup).
      const renderKey = `${email.id}|${allowImages ? 1 : 0}|${darkMode ? 1 : 0}|${inlineLeadHeader ? 1 : 0}`;
      let sanitized = this.sanitizedCache?.key === renderKey ? this.sanitizedCache.doc : null;
      if (!sanitized) {
        sanitized = sanitizeEmailToSrcdoc({
          html: this.currentBody.html,
          text: this.currentBody.text,
          allowRemoteImages: allowImages,
          darkMode,
          articleHeader: inlineLeadHeader
            ? {
                subject: email.subject,
                sourceTitle: email.sourceTitle,
                dateFormatted,
              }
            : undefined,
        });
        this.sanitizedCache = { key: renderKey, doc: sanitized };
      }
      blockedCount = sanitized.blockedRemoteImageCount;
      iframeHtml = `
        <iframe
          class="reader-iframe"
          data-render-key="${escapeHtml(renderKey)}"
          sandbox="allow-popups allow-popups-to-escape-sandbox"
          referrerpolicy="no-referrer"
          title="${escapeHtml(email.subject)}"
          srcdoc="${escapeHtml(sanitized.srcdoc)}"
        ></iframe>
      `;
    }

    const pct = ranked ? Math.round(ranked.predictedInterest * 100) : 50;
    const mobileSyncPct =
      this.syncProgress && this.syncProgress.phase === 'fetching' && this.syncProgress.total > 0
        ? Math.min(100, Math.max(5, Math.round((this.syncProgress.loaded / this.syncProgress.total) * 100)))
        : null;

    return `
      <main class="reader-pane">
        <div class="mobile-reader-bar" role="toolbar" aria-label="Article controls">
          <button
            id="btn-mobile-back"
            class="mobile-bar-icon-btn"
            type="button"
            aria-label="Back to list"
            title="Back to list"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M19 12H5" />
              <path d="m12 19-7-7 7-7" />
            </svg>
          </button>

          <button
            id="btn-mobile-source"
            class="mobile-bar-title-btn"
            type="button"
            title="Newsletter details and actions"
            aria-haspopup="dialog"
            aria-expanded="${this.showMobileArticleSheet ? 'true' : 'false'}"
          >
            <span class="mobile-bar-source-text">${escapeHtml(email.sourceTitle)}</span>
            ${email.isStarred ? `<span class="mobile-bar-star-indicator" aria-label="Starred">★</span>` : ''}
          </button>

          <div class="mobile-bar-actions">
            <button
              id="btn-mobile-item-up"
              class="mobile-bar-icon-btn ${email.itemFeedback === 'up' ? 'is-up' : ''}"
              type="button"
              aria-label="Interesting email"
              aria-pressed="${email.itemFeedback === 'up' ? 'true' : 'false'}"
              title="Interesting email"
            >👍</button>

            <button
              id="btn-mobile-item-down"
              class="mobile-bar-icon-btn ${email.itemFeedback === 'down' ? 'is-down' : ''}"
              type="button"
              aria-label="Not interesting email"
              aria-pressed="${email.itemFeedback === 'down' ? 'true' : 'false'}"
              title="Not interesting email"
            >👎</button>

            ${
              !allowImages && blockedCount > 0
                ? `
                  <button
                    id="btn-mobile-load-images"
                    class="mobile-bar-icon-btn has-badge"
                    type="button"
                    aria-label="Load ${blockedCount} blocked remote image${blockedCount === 1 ? '' : 's'}"
                    title="Load ${blockedCount} remote image${blockedCount === 1 ? '' : 's'} for this email"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                      <circle cx="8.5" cy="8.5" r="1.5" />
                      <path d="m21 15-5-5L5 21" />
                    </svg>
                    <span class="mobile-bar-dot" aria-hidden="true"></span>
                  </button>
                `
                : ''
            }

            <button
              id="btn-mobile-more"
              class="mobile-bar-icon-btn ${this.showMobileArticleSheet ? 'is-active' : ''}"
              type="button"
              aria-label="More actions and details"
              aria-haspopup="dialog"
              aria-expanded="${this.showMobileArticleSheet ? 'true' : 'false'}"
              title="More actions and details"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="2" />
                <circle cx="12" cy="12" r="2" />
                <circle cx="19" cy="12" r="2" />
              </svg>
            </button>
          </div>
          ${
            mobileSyncPct !== null
              ? `<div
                   class="mobile-bar-sync-progress"
                   role="progressbar"
                   aria-label="Syncing messages (${this.syncProgress!.loaded} of ${this.syncProgress!.total})"
                   aria-valuemin="0"
                   aria-valuemax="${this.syncProgress!.total}"
                   aria-valuenow="${this.syncProgress!.loaded}"
                   style="width:${mobileSyncPct}%"
                 ></div>`
              : ''
          }
        </div>

        <div class="reader-header">
          <h1 class="reader-subject">${escapeHtml(email.subject)}</h1>

          <div class="reader-byline">
            <div>
              <strong>${escapeHtml(email.sourceTitle)}</strong>
              <span style="color:var(--text-muted);">&lt;${escapeHtml(email.senderEmail)}&gt;</span>
              <span style="color:var(--text-muted);"> · ${escapeHtml(dateFormatted)}</span>
            </div>
            <div style="color:var(--text-muted);font-size:12px;">
              Predicted interest: <strong>${pct}%</strong>
              ${ranked && ranked.reasons.length > 0 ? `(${escapeHtml(ranked.reasons.join(' · '))})` : ''}
            </div>
          </div>

          <div class="reader-feedback-strip">
            <div class="feedback-groups">
              <div class="feedback-cluster" role="group" aria-label="Feedback on this email">
                <span class="cluster-label">This email:</span>
                <button
                  id="btn-item-up"
                  class="chip-action ${email.itemFeedback === 'up' ? 'is-up' : ''}"
                  type="button"
                >👍 Interesting</button>
                <button
                  id="btn-item-down"
                  class="chip-action ${email.itemFeedback === 'down' ? 'is-down' : ''}"
                  type="button"
                >👎 Not interesting</button>
              </div>

              <div class="feedback-cluster" role="group" aria-label="Feedback on this newsletter">
                <span class="cluster-label" title="${escapeHtml(email.sourceTitle)}">
                  ${escapeHtml(email.sourceTitle)}:
                </span>
                <button
                  id="btn-sub-up"
                  class="chip-action ${subFeedback === 'up' ? 'is-up' : ''}"
                  type="button"
                >👍 More</button>
                <button
                  id="btn-sub-down"
                  class="chip-action ${subFeedback === 'down' ? 'is-down' : ''}"
                  type="button"
                >👎 Less</button>
              </div>
            </div>

            <div class="mail-actions">
              <button
                id="btn-toggle-star"
                class="chip-action ${email.isStarred ? 'is-starred' : ''}"
                type="button"
                title="Star in Gmail (s)"
              >${email.isStarred ? '★ Starred' : '☆ Star'}</button>

              <button
                id="btn-toggle-archive"
                class="chip-action"
                type="button"
                title="Archive / Move to Inbox in Gmail (e)"
              >${email.isInInbox ? 'Archive' : 'Move to Inbox'}</button>

              <button
                id="btn-toggle-unread"
                class="chip-action"
                type="button"
                title="Toggle read/unread in Gmail (u)"
              >${email.isUnread ? 'Mark read' : 'Keep unread'}</button>

              <button
                id="btn-not-newsletter"
                class="chip-action"
                type="button"
                title="Exclude this sender from the newsletter feed"
              >Not a newsletter</button>

              ${
                email.unsubscribeUrl
                  ? `<a
                       href="${escapeHtml(email.unsubscribeUrl)}"
                       target="_blank"
                       rel="noopener noreferrer"
                       class="chip-action"
                       style="text-decoration:none;"
                       title="Open sender's unsubscribe page in a new tab"
                     >Unsubscribe ↗</a>`
                  : ''
              }
            </div>
          </div>
        </div>

        ${
          !allowImages && blockedCount > 0
            ? `
              <div class="image-privacy-bar">
                <span>Blocked ${blockedCount} remote image${blockedCount === 1 ? '' : 's'} (including potential open-tracking pixels).</span>
                <button id="btn-load-images-once" class="btn-secondary" type="button" style="padding:4px 10px;font-size:12px;">
                  Load images for this email
                </button>
              </div>
            `
            : ''
        }

        <div class="reader-body-wrap">
          ${iframeHtml}
        </div>
      </main>
    `;
  }

  private renderMobileArticleSheetMarkup(): string {
    const engine = this.engine;
    if (!engine || !this.selectedMessageId) return '';
    const ranking = engine.getRanking();
    const ranked = ranking.rankedByMessageId.get(this.selectedMessageId);
    const email = ranked?.email ?? engine.getMessageById(this.selectedMessageId);
    if (!email) return '';

    const subSummary = ranking.subscriptions.find(
      (s) => s.sourceEncodedKey === email.sourceEncodedKey,
    );
    const subFeedback: SubscriptionFeedback = subSummary?.feedback ?? 'neutral';
    const prefs = engine.getPrefs();
    const allowImages = prefs.alwaysLoadImages || this.allowImagesForIds.has(email.id);
    const blockedCount =
      this.currentBody?.messageId === email.id && this.sanitizedCache?.key.startsWith(`${email.id}|`)
        ? this.sanitizedCache.doc.blockedRemoteImageCount
        : 0;

    const dateFormatted = email.timestampMs
      ? new Date(email.timestampMs).toLocaleString(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : email.dateHeader;
    const pct = ranked ? Math.round(ranked.predictedInterest * 100) : 50;

    return `
      <div class="mobile-sheet-backdrop" id="mobile-sheet-backdrop">
        <div class="mobile-sheet" role="dialog" aria-modal="true" aria-labelledby="mobile-sheet-title">
          <div class="mobile-sheet-handle" aria-hidden="true"></div>

          <div class="mobile-sheet-header">
            <div class="mobile-sheet-heading">
              <h2 id="mobile-sheet-title">${escapeHtml(email.sourceTitle)}</h2>
              <div class="mobile-sheet-sender">&lt;${escapeHtml(email.senderEmail)}&gt;</div>
            </div>
            <button id="btn-close-mobile-sheet" class="icon-btn" type="button">Done</button>
          </div>

          <div class="mobile-sheet-section">
            <div class="mobile-sheet-label">Newsletter ranking</div>
            <div class="mobile-sheet-grid-2">
              <button
                id="btn-sheet-sub-up"
                class="mobile-sheet-btn ${subFeedback === 'up' ? 'is-up' : ''}"
                type="button"
                aria-pressed="${subFeedback === 'up' ? 'true' : 'false'}"
              >👍 More from source</button>
              <button
                id="btn-sheet-sub-down"
                class="mobile-sheet-btn ${subFeedback === 'down' ? 'is-down' : ''}"
                type="button"
                aria-pressed="${subFeedback === 'down' ? 'true' : 'false'}"
              >👎 Less from source</button>
            </div>
          </div>

          <div class="mobile-sheet-section">
            <div class="mobile-sheet-label">Mail actions</div>
            <div class="mobile-sheet-grid-2">
              <button
                id="btn-sheet-star"
                class="mobile-sheet-btn ${email.isStarred ? 'is-starred' : ''}"
                type="button"
                aria-pressed="${email.isStarred ? 'true' : 'false'}"
              >${email.isStarred ? '★ Starred' : '☆ Star'}</button>

              <button
                id="btn-sheet-archive"
                class="mobile-sheet-btn"
                type="button"
              >${email.isInInbox ? 'Archive' : 'Move to Inbox'}</button>

              <button
                id="btn-sheet-unread"
                class="mobile-sheet-btn"
                type="button"
              >${email.isUnread ? 'Mark read' : 'Keep unread'}</button>

              <button
                id="btn-sheet-not-newsletter"
                class="mobile-sheet-btn"
                type="button"
              >Not a newsletter</button>
            </div>

            ${
              !allowImages && blockedCount > 0
                ? `
                  <button
                    id="btn-sheet-load-images"
                    class="mobile-sheet-btn mobile-sheet-btn-full"
                    type="button"
                  >Load ${blockedCount} blocked remote image${blockedCount === 1 ? '' : 's'}</button>
                `
                : ''
            }

            ${
              email.unsubscribeUrl
                ? `
                  <a
                    id="link-sheet-unsubscribe"
                    href="${escapeHtml(email.unsubscribeUrl)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="mobile-sheet-btn mobile-sheet-btn-full mobile-sheet-link"
                  >Unsubscribe from ${escapeHtml(email.sourceTitle)} ↗</a>
                `
                : ''
            }
          </div>

          <div class="mobile-sheet-meta">
            <div class="mobile-sheet-meta-subject">${escapeHtml(email.subject)}</div>
            <div>${escapeHtml(dateFormatted)}</div>
            <div>
              Predicted interest: <strong>${pct}%</strong>
              ${ranked && ranked.reasons.length > 0 ? `(${escapeHtml(ranked.reasons.join(' · '))})` : ''}
            </div>
            ${
              !allowImages && blockedCount > 0
                ? `<div>Blocked ${blockedCount} remote image${blockedCount === 1 ? '' : 's'} (including potential open-tracking pixels).</div>`
                : ''
            }
          </div>
        </div>
      </div>
    `;
  }

  private renderSubscriptionsMarkup(subs: NewsletterSubscriptionSummary[]): string {
    const activeSubs = subs.filter(
      (s) => s.rule === 'include' || (s.rule === 'auto' && s.autoDetected),
    );
    const excludedSubs = subs.filter((s) => s.rule === 'exclude');
    const nonDetectedSenders = subs.filter((s) => s.rule === 'auto' && !s.autoDetected);

    const renderCard = (
      s: NewsletterSubscriptionSummary,
      mode: 'active' | 'excluded' | 'other',
    ): string => {
      const pct = Math.round(s.predictedInterest * 100);
      return `
        <div class="sub-card">
          <div class="sub-info">
            <div class="sub-title">${escapeHtml(s.title)}</div>
            <div class="sub-meta">
              ${escapeHtml(s.senderEmail)}
              · ${s.readCount}/${s.totalCount} read (${s.unreadCount} unread)
              ${mode === 'active' ? ` · Predicted interest: <strong>${pct}%</strong>` : ''}
            </div>
          </div>
          <div class="sub-controls">
            ${
              mode === 'active'
                ? `
                  <button
                    class="chip-action ${s.feedback === 'up' ? 'is-up' : ''}"
                    data-sub-rate="up"
                    data-subkey="${escapeHtml(s.sourceEncodedKey)}"
                    data-current="${s.feedback}"
                    type="button"
                  >👍 Interesting</button>
                  <button
                    class="chip-action ${s.feedback === 'down' ? 'is-down' : ''}"
                    data-sub-rate="down"
                    data-subkey="${escapeHtml(s.sourceEncodedKey)}"
                    data-current="${s.feedback}"
                    type="button"
                  >👎 Uninteresting</button>
                  <button
                    class="chip-action"
                    data-sub-rule="exclude"
                    data-subkey="${escapeHtml(s.sourceEncodedKey)}"
                    type="button"
                  >Exclude</button>
                  ${
                    s.unsubscribeUrl
                      ? `<a href="${escapeHtml(s.unsubscribeUrl)}" target="_blank" rel="noopener noreferrer" class="chip-action" style="text-decoration:none;">Unsubscribe ↗</a>`
                      : ''
                  }
                `
                : mode === 'excluded'
                  ? `
                    <button
                      class="chip-action"
                      data-sub-rule="auto"
                      data-subkey="${escapeHtml(s.sourceEncodedKey)}"
                      type="button"
                    >Restore to Feed</button>
                  `
                  : `
                    <button
                      class="chip-action"
                      data-sub-rule="include"
                      data-subkey="${escapeHtml(s.sourceEncodedKey)}"
                      type="button"
                    >+ Treat as Newsletter</button>
                  `
            }
          </div>
        </div>
      `;
    };

    return `
      <main class="subscriptions-pane">
        <div class="subs-container">
          <section class="subs-section">
            <h2>Active Newsletter Subscriptions (${activeSubs.length})</h2>
            <p>
              Feedback here is stored in hidden <code>NewsletterFeed/Sub/*</code> Gmail labels and shapes how future issues are ranked.
            </p>
            ${
              activeSubs.length === 0
                ? `<p style="color:var(--text-muted);">No newsletters detected in the current window.</p>`
                : activeSubs.map((s) => renderCard(s, 'active')).join('')
            }
          </section>

          ${
            excludedSubs.length > 0
              ? `
                <section class="subs-section">
                  <h2>Excluded Senders (${excludedSubs.length})</h2>
                  <p>Hidden from your newsletter feed via <code>NewsletterFeed/Override/exclude/*</code> labels (emails remain untouched in Gmail).</p>
                  ${excludedSubs.map((s) => renderCard(s, 'excluded')).join('')}
                </section>
              `
              : ''
          }

          ${
            nonDetectedSenders.length > 0
              ? `
                <section class="subs-section">
                  <h2>Other Recent Senders (${nonDetectedSenders.length})</h2>
                  <p>Recent emails without bulk/newsletter headers. Include any sender here if it is actually a newsletter you want in your feed.</p>
                  ${nonDetectedSenders.map((s) => renderCard(s, 'other')).join('')}
                </section>
              `
              : ''
          }
        </div>
      </main>
    `;
  }

  private renderSettingsModalMarkup(): string {
    const prefs = this.engine!.getPrefs();
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="settings-title">
          <div class="modal-header">
            <h2 id="settings-title">Reader Settings</h2>
            <button id="btn-close-modal" class="icon-btn" type="button">Close</button>
          </div>

          <div class="setting-row">
            <div>
              <div class="setting-title">Archive in Gmail on read</div>
              <div class="setting-desc">When enabled, opening an issue removes both <code>UNREAD</code> and <code>INBOX</code> labels in Gmail.</div>
            </div>
            <input id="chk-archive-on-read" type="checkbox" ${prefs.archiveOnRead ? 'checked' : ''} />
          </div>

          <div class="setting-row">
            <div>
              <div class="setting-title">Always load remote images</div>
              <div class="setting-desc">Off by default to prevent newsletter tracking pixels from reporting opens automatically.</div>
            </div>
            <input id="chk-always-images" type="checkbox" ${prefs.alwaysLoadImages ? 'checked' : ''} />
          </div>

          <div class="setting-row">
            <div>
              <div class="setting-title">Recent email window</div>
              <div class="setting-desc">How many recent days of Gmail messages to inspect.</div>
            </div>
            <select id="sel-window-days" class="auth-input" style="width:auto;padding:5px 9px;">
              ${([7, 14, 21, 30] as WindowDays[])
                .map(
                  (d) => `<option value="${d}" ${prefs.windowDays === d ? 'selected' : ''}>Last ${d} days</option>`,
                )
                .join('')}
            </select>
          </div>

          <p style="margin:14px 0 0;font-size:12px;color:var(--text-muted);">
            All settings sync across devices via a single hidden <code>NewsletterFeed/Prefs/*</code> label in your Gmail account.
          </p>
        </div>
      </div>
    `;
  }

  private renderShortcutsModalMarkup(): string {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">
          <div class="modal-header">
            <h2 id="shortcuts-title">Keyboard Shortcuts</h2>
            <button id="btn-close-modal" class="icon-btn" type="button">Close</button>
          </div>
          <table class="kbd-table">
            <tbody>
              <tr><td><kbd>j</kbd> / <kbd>k</kbd></td><td>Next / previous issue</td></tr>
              <tr><td><kbd>+</kbd> or <kbd>]</kbd></td><td>Mark current issue interesting (👍)</td></tr>
              <tr><td><kbd>-</kbd> or <kbd>[</kbd></td><td>Mark current issue not interesting (👎)</td></tr>
              <tr><td><kbd>s</kbd></td><td>Star / unstar in Gmail</td></tr>
              <tr><td><kbd>e</kbd></td><td>Archive / move back to Inbox in Gmail</td></tr>
              <tr><td><kbd>u</kbd></td><td>Toggle read / unread state</td></tr>
              <tr><td><kbd>r</kbd></td><td>Sync with Gmail</td></tr>
              <tr><td><kbd>?</kbd></td><td>Toggle shortcut help</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  /** Feed item clicks & quick inline actions, for every item under `scope`. */
  private bindFeedItemEvents(scope: ParentNode): void {
    for (const rateBtn of Array.from(scope.querySelectorAll<HTMLButtonElement>('[data-quick-rate]'))) {
      rateBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const id = rateBtn.dataset.msgid!;
        const kind = rateBtn.dataset.quickRate as 'up' | 'down';
        void this.toggleItemFeedback(id, kind);
      });
    }

    for (const starBtn of Array.from(scope.querySelectorAll<HTMLButtonElement>('[data-quick-star]'))) {
      starBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.toggleStar(starBtn.dataset.msgid!);
      });
    }

    for (const row of Array.from(scope.querySelectorAll<HTMLLIElement>('.feed-item'))) {
      row.addEventListener('click', () => {
        const id = row.dataset.msgid;
        if (id) void this.openMessage(id);
      });
    }
  }

  /**
   * Re-render just the items of `.feed-list` from the current ranking,
   * leaving the rest of the workspace (including the blend slider being
   * dragged) untouched. Falls back to a full render if there is no list.
   */
  private refreshFeedListOnly(): void {
    const list = this.root.querySelector<HTMLUListElement>('.feed-list');
    if (!list) {
      this.render();
      return;
    }
    const scrollTop = list.scrollTop;
    list.innerHTML = this.getVisibleListItems()
      .map((item) => this.renderFeedItemMarkup(item))
      .join('');
    list.scrollTop = scrollTop;
    this.bindFeedItemEvents(list);
  }

  /**
   * Save the blend to Gmail. The ranking is already showing it, so success
   * needs no re-render (which would replace the slider and could cut off a
   * new drag); a failure rolls back and re-renders with a toast.
   */
  private saveBlend(blend: number): void {
    const engine = this.engine;
    if (!engine) return;
    engine.updatePrefs({ blend }).catch((err: unknown) => {
      this.showToast(
        `Could not save ranking preference to Gmail: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.render();
    });
  }

  private bindWorkspaceEvents(): void {
    const engine = this.engine!;

    // Navigation tabs
    for (const btn of Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-tab]'))) {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.tab as ActiveTab;
        if (nextTab !== this.activeTab) {
          this.activeTab = nextTab;
          this.pinnedJustReadId = null;
          if (this.selectedMessageId && (nextTab === 'subscriptions' || this.isNarrowViewport())) {
            this.exitArticleToFeed(true);
          } else {
            this.render();
          }
        }
      });
    }

    // Topbar actions
    this.root.querySelector('#btn-refresh')?.addEventListener('click', () => {
      void this.handleRefresh();
    });
    this.root.querySelector('#btn-signout')?.addEventListener('click', () => {
      void this.handleSignOut();
    });
    this.root.querySelector('#btn-reauth')?.addEventListener('click', () => {
      void this.handleReauthenticate();
    });
    this.root.querySelector('#btn-settings')?.addEventListener('click', () => {
      this.showSettingsModal = true;
      this.render();
    });
    this.root.querySelector('#btn-shortcuts')?.addEventListener('click', () => {
      this.showShortcutsModal = true;
      this.render();
    });

    // Search box (preserve focus & cursor while typing)
    const searchEl = this.root.querySelector<HTMLInputElement>('#feed-search-input');
    searchEl?.addEventListener('input', () => {
      const pos = searchEl.selectionStart ?? searchEl.value.length;
      this.searchQuery = searchEl.value;
      this.render();
      const nextSearch = this.root.querySelector<HTMLInputElement>('#feed-search-input');
      if (nextSearch) {
        nextSearch.focus();
        nextSearch.setSelectionRange(pos, pos);
      }
    });

    // Blend slider: re-rank locally on every move, updating only the list so
    // the slider itself is never replaced mid-drag; save to Gmail on release.
    const sliderEl = this.root.querySelector<HTMLInputElement>('#blend-slider');
    sliderEl?.addEventListener('input', () => {
      const val = Number.parseInt(sliderEl.value, 10);
      const caption = this.root.querySelector('#blend-caption');
      if (caption) caption.textContent = describeBlend(val);
      engine.previewBlend(val);
      this.refreshFeedListOnly();
    });
    sliderEl?.addEventListener('change', () => {
      const val = Number.parseInt(sliderEl.value, 10);
      // Debounced so holding an arrow key does not send one rename per step.
      if (this.blendSaveTimer !== null) {
        window.clearTimeout(this.blendSaveTimer);
      }
      this.blendSaveTimer = window.setTimeout(() => {
        this.blendSaveTimer = null;
        this.saveBlend(val);
      }, 300);
    });

    // Read tab subfilters
    for (const pill of Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-readfilter]'))) {
      pill.addEventListener('click', () => {
        this.readSubfilter = pill.dataset.readfilter as ReadSubfilter;
        this.render();
      });
    }

    this.bindFeedItemEvents(this.root);

    // Reader pane controls
    this.root.querySelector('#btn-mobile-back')?.addEventListener('click', () => {
      this.exitArticleToFeed(true);
    });

    const toggleMobileSheet = (trigger: '#btn-mobile-more' | '#btn-mobile-source'): void => {
      if (this.showMobileArticleSheet) {
        this.closeMobileArticleSheet();
      } else {
        this.openMobileArticleSheet(trigger);
      }
    };
    this.root.querySelector('#btn-mobile-source')?.addEventListener('click', () => {
      toggleMobileSheet('#btn-mobile-source');
    });
    this.root.querySelector('#btn-mobile-more')?.addEventListener('click', () => {
      toggleMobileSheet('#btn-mobile-more');
    });
    this.root.querySelector('#btn-close-mobile-sheet')?.addEventListener('click', () => {
      this.closeMobileArticleSheet();
    });
    this.root.querySelector('#mobile-sheet-backdrop')?.addEventListener('click', (ev) => {
      if (ev.target === ev.currentTarget) {
        this.closeMobileArticleSheet();
      }
    });

    if (this.selectedMessageId) {
      const id = this.selectedMessageId;
      const msg = engine.getMessageById(id);

      const handleItemUp = (): void => {
        void this.toggleItemFeedback(id, 'up');
      };
      const handleItemDown = (): void => {
        void this.toggleItemFeedback(id, 'down');
      };
      this.root.querySelector('#btn-item-up')?.addEventListener('click', handleItemUp);
      this.root.querySelector('#btn-mobile-item-up')?.addEventListener('click', handleItemUp);
      this.root.querySelector('#btn-item-down')?.addEventListener('click', handleItemDown);
      this.root.querySelector('#btn-mobile-item-down')?.addEventListener('click', handleItemDown);

      if (msg) {
        const subSummary = engine
          .getRanking()
          .subscriptions.find((s) => s.sourceEncodedKey === msg.sourceEncodedKey);
        const curSubFb: SubscriptionFeedback = subSummary?.feedback ?? 'neutral';

        const handleSubUp = (): void => {
          void this.toggleSubFeedback(msg.sourceEncodedKey, curSubFb, 'up');
        };
        const handleSubDown = (): void => {
          void this.toggleSubFeedback(msg.sourceEncodedKey, curSubFb, 'down');
        };
        this.root.querySelector('#btn-sub-up')?.addEventListener('click', handleSubUp);
        this.root.querySelector('#btn-sheet-sub-up')?.addEventListener('click', handleSubUp);
        this.root.querySelector('#btn-sub-down')?.addEventListener('click', handleSubDown);
        this.root.querySelector('#btn-sheet-sub-down')?.addEventListener('click', handleSubDown);

        const handleStar = (): void => {
          this.toggleStar(id);
        };
        this.root.querySelector('#btn-toggle-star')?.addEventListener('click', handleStar);
        this.root.querySelector('#btn-sheet-star')?.addEventListener('click', handleStar);

        const handleArchive = (): void => {
          this.toggleArchive(id, msg.isInInbox);
        };
        this.root.querySelector('#btn-toggle-archive')?.addEventListener('click', handleArchive);
        this.root.querySelector('#btn-sheet-archive')?.addEventListener('click', handleArchive);

        const handleUnread = (): void => {
          this.toggleUnread(id, msg.isUnread, 'Marked unread — returned to main feed');
        };
        this.root.querySelector('#btn-toggle-unread')?.addEventListener('click', handleUnread);
        this.root.querySelector('#btn-sheet-unread')?.addEventListener('click', handleUnread);

        const handleExcludeSender = (): void => {
          this.showMobileArticleSheet = false;
          void this.runAction(() => engine.setSubscriptionRule(msg.sourceEncodedKey, 'exclude'), {
            failure: `Could not exclude "${msg.sourceTitle}"`,
            success: `Excluded "${msg.sourceTitle}" from newsletter feed`,
            onSuccess: () => {
              this.exitArticleToFeed(false);
            },
          });
        };
        this.root.querySelector('#btn-not-newsletter')?.addEventListener('click', handleExcludeSender);
        this.root.querySelector('#btn-sheet-not-newsletter')?.addEventListener('click', handleExcludeSender);

        const handleLoadImages = (): void => {
          const wasSheetOpen = this.showMobileArticleSheet;
          this.allowImagesForIds.add(id);
          if (wasSheetOpen) {
            this.closeMobileArticleSheet();
          } else {
            this.render();
          }
        };
        this.root.querySelector('#btn-load-images-once')?.addEventListener('click', handleLoadImages);
        this.root.querySelector('#btn-mobile-load-images')?.addEventListener('click', handleLoadImages);
        this.root.querySelector('#btn-sheet-load-images')?.addEventListener('click', handleLoadImages);

        this.root.querySelector('#link-sheet-unsubscribe')?.addEventListener('click', () => {
          window.setTimeout(() => {
            if (this.showMobileArticleSheet) {
              this.closeMobileArticleSheet({ restoreFocus: false });
            }
          }, 0);
        });
      }
    }

    // Subscriptions tab actions
    for (const btn of Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-sub-rate]'))) {
      btn.addEventListener('click', () => {
        const key = btn.dataset.subkey!;
        const current = btn.dataset.current as SubscriptionFeedback;
        const kind = btn.dataset.subRate as 'up' | 'down';
        void this.toggleSubFeedback(key, current, kind);
      });
    }

    for (const btn of Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-sub-rule]'))) {
      btn.addEventListener('click', () => {
        const key = btn.dataset.subkey!;
        const rule = btn.dataset.subRule as 'include' | 'exclude' | 'auto';
        void this.runAction(() => engine.setSubscriptionRule(key, rule), {
          failure: 'Could not update sender rule in Gmail',
          success: 'Updated sender rule in Gmail',
        });
      });
    }

    // Modals
    this.root.querySelector('#btn-close-modal')?.addEventListener('click', () => {
      this.showSettingsModal = false;
      this.showShortcutsModal = false;
      this.render();
    });
    this.root.querySelector('#modal-backdrop')?.addEventListener('click', (ev) => {
      if (ev.target === ev.currentTarget) {
        this.showSettingsModal = false;
        this.showShortcutsModal = false;
        this.render();
      }
    });

    this.root.querySelector<HTMLInputElement>('#chk-archive-on-read')?.addEventListener('change', (ev) => {
      const checked = (ev.currentTarget as HTMLInputElement).checked;
      void this.runAction(() => engine.updatePrefs({ archiveOnRead: checked }), {
        failure: 'Could not save preference to Gmail',
        success: 'Saved preference to Gmail',
      });
    });

    this.root.querySelector<HTMLInputElement>('#chk-always-images')?.addEventListener('change', (ev) => {
      const checked = (ev.currentTarget as HTMLInputElement).checked;
      void this.runAction(() => engine.updatePrefs({ alwaysLoadImages: checked }), {
        failure: 'Could not save preference to Gmail',
        success: 'Saved preference to Gmail',
      });
    });

    this.root.querySelector<HTMLSelectElement>('#sel-window-days')?.addEventListener('change', (ev) => {
      const days = Number.parseInt((ev.currentTarget as HTMLSelectElement).value, 10) as WindowDays;
      this.isRefreshing = true;
      void this.runAction(() => engine.updatePrefs({ windowDays: days }), {
        failure: 'Could not load that window from Gmail',
        success: `Loaded last ${days} days from Gmail`,
        always: () => {
          this.isRefreshing = false;
        },
      });
    });
  }
}
