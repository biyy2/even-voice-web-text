import { chromium, type Browser, type BrowserContext, type Frame, type Page } from 'patchright';
import {
  ensureNormalChromeCdp,
  needsStandbyBlankPage,
  usesCdpConnection,
} from './chrome-cdp.js';
import {
  isCloudflareChallengePage,
  isCloudflareChallengeTitle,
  isCloudflareChallengeUrl,
  isPageOnCloudflareChallenge,
  type AuthScannableFrame,
  type AuthScannablePage,
} from './cloudflare.js';
import { validateCdpUrl, type BridgeConfig } from './config.js';
import {
  CLICK_SUBMIT_FN,
  DISPOSE_SNAPSHOT_FN,
  FILL_AUTH_FN,
  INJECT_INPUT_FN,
  PICK_ELEMENT_FN,
  POLL_REPLY_FN,
  SCAN_AUTH_FN,
  TAKE_SNAPSHOT_FN,
  type AuthScanResult,
  type PickElementTarget,
  type PollReplyResult,
} from './dom-hook.js';
import { sanitizeKeepAliveError } from './keepalive.js';
import type { Logger } from './logger.js';
import { extractDisplayHostname, type SiteProfile } from './profiles.js';
import { isBlankOrInternalUrl, normalizeUrl } from './text.js';

export type BridgePhase =
  | 'idle'
  | 'recording'
  | 'transcribing'
  | 'navigating'
  | 'sending'
  | 'waiting'
  | 'streaming'
  | 'done'
  | 'auth_required'
  | 'error';

export interface AuthState extends AuthScanResult {
  frameUrl?: string;
}

export const MAX_SESSIONS = 4;

export const ALLOWED_REMOTE_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Delete',
  'Space',
]);

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export interface BrowserSessionSnapshot {
  sessionId: string;
  url: string;
  /** Last URL this tab was asked to open; differs from `url` after SSO/login redirects. */
  requestedUrl: string;
  title: string;
  active: boolean;
  authState: AuthState;
  busy: boolean;
  createdAt: number;
  lastUsedAt: number;
}

export interface OpenSessionResult {
  session: BrowserSessionSnapshot;
  reused: boolean;
  evictedSessionId: string | null;
  /** Set when goto failed after the page had already committed a real http(s) document. */
  navigationWarning?: string | null;
}

export interface BrowserControllerOptions {
  navigationTimeoutMs?: number;
}

const DEFAULT_NAVIGATION_TIMEOUT_MS = 45000;

export interface CloseSessionResult {
  closedSessionId: string;
  activeSessionId: string | null;
}

export interface RemoteClickResult {
  ok: true;
  sessionId: string;
  x: number;
  y: number;
  viewport: { width: number; height: number };
  editable: boolean;
  elementTag: string;
  inputType: string;
}

export type PickElementResult =
  | {
      ok: true;
      target: PickElementTarget;
      selector: string;
      previewText: string;
      host: string;
      url: string;
      matchCount: number;
      frame: string | null;
      inShadowDom: boolean;
      tagName: string;
      sessionId: string;
    }
  | {
      ok: false;
      error: string;
      host: string;
      url: string;
      sessionId: string;
    };

interface InternalSession {
  sessionId: string;
  page: Page;
  createdAt: number;
  lastUsedAt: number;
  lastAuthFrame: Frame | null;
  authState: AuthState;
  inFlightNav: { targetKey: string; seq: number; promise: Promise<{ url: string; title: string; sessionId: string }> } | null;
  navSeq: number;
  screenshotInFlight: Promise<Buffer> | null;
  busy: boolean;
  requestedUrl: string;
}

const GENERIC_INPUT_FALLBACKS = [
  'textarea:not([disabled]):not([readonly])',
  '[contenteditable="true"]',
  'form input[type="text"]:not([disabled]):not([readonly])',
  'input[type="search"]:not([disabled]):not([readonly])',
];

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

export function urlsMatchForSession(existingUrl: string, targetUrl: string): boolean {
  const aRaw = (existingUrl ?? '').trim();
  const bRaw = (targetUrl ?? '').trim();
  if (!aRaw || !bRaw || isBlankOrInternalUrl(aRaw) || isBlankOrInternalUrl(bRaw)) {
    return false;
  }
  try {
    const a = new URL(aRaw);
    const b = new URL(bRaw);
    if (a.protocol !== 'http:' && a.protocol !== 'https:') return false;
    if (b.protocol !== 'http:' && b.protocol !== 'https:') return false;
    if (isLoopbackHost(a.hostname) || isLoopbackHost(b.hostname)) {
      a.hash = '';
      b.hash = '';
      return a.toString() === b.toString();
    }
    return a.origin.toLowerCase() === b.origin.toLowerCase();
  } catch {
    return false;
  }
}

export {
  isCloudflareChallengePage,
  isCloudflareChallengeTitle,
  isCloudflareChallengeUrl,
  isPageOnCloudflareChallenge,
};

function emptyAuth(): AuthState {
  return { required: false, kind: null, fields: [] };
}

function cloneAuth(auth: AuthState): AuthState {
  return { ...auth, fields: [...auth.fields] };
}

export interface ScanPageAuthOptions {
  pauseOnCloudflareChallenge?: boolean;
  previousAuthState?: AuthState;
}

export interface ScanPageAuthOutcome {
  authState: AuthState;
  matchedFrame: AuthScannableFrame | null;
  pausedForCloudflareChallenge: boolean;
}

export async function scanPageAuth(
  page: AuthScannablePage,
  profile: Pick<SiteProfile, 'auth' | 'shadow'>,
  opts: ScanPageAuthOptions = {},
): Promise<ScanPageAuthOutcome> {
  if (page.isClosed()) {
    return {
      authState: emptyAuth(),
      matchedFrame: null,
      pausedForCloudflareChallenge: false,
    };
  }
  const shouldPause = opts.pauseOnCloudflareChallenge !== false;
  if (shouldPause && (await isPageOnCloudflareChallenge(page))) {
    return {
      authState: cloneAuth(opts.previousAuthState ?? emptyAuth()),
      matchedFrame: null,
      pausedForCloudflareChallenge: true,
    };
  }
  const frames = page.frames();
  for (const frame of frames) {
    try {
      const res = await frame.evaluate(SCAN_AUTH_FN, {
        extraSelectors: profile.auth,
        url: frame.url() || page.url(),
        useShadow: profile.shadow !== false,
      });
      if (res.required) {
        const next: AuthState = { ...res, frameUrl: frame.url() };
        return {
          authState: next,
          matchedFrame: frame,
          pausedForCloudflareChallenge: false,
        };
      }
    } catch {
      // Cross-origin frame or navigating; skip safely
    }
  }
  return {
    authState: emptyAuth(),
    matchedFrame: null,
    pausedForCloudflareChallenge: false,
  };
}

async function resolveViewport(page: Page): Promise<{ width: number; height: number }> {
  const fixed = page.viewportSize();
  if (fixed) return fixed;
  try {
    const measured = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    if (measured.width > 0 && measured.height > 0) return measured;
  } catch {
    // fall through to default
  }
  return { width: 1280, height: 800 };
}

export class BrowserController {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private standbyPage: Page | null = null;
  private readonly sessions = new Map<string, InternalSession>();
  private activeSessionId: string | null = null;
  private nextSessionSeq = 1;
  private started = false;
  private startingPromise: Promise<BrowserContext> | null = null;

  private readonly navigationTimeoutMs: number;

  constructor(
    private readonly config: BridgeConfig,
    private readonly logger: Logger,
    opts: BrowserControllerOptions = {},
  ) {
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  }

  private createSessionRecord(page: Page): InternalSession {
    const sessionId = `s-${this.nextSessionSeq++}`;
    const now = Date.now();
    const record: InternalSession = {
      sessionId,
      page,
      createdAt: now,
      lastUsedAt: now,
      lastAuthFrame: null,
      authState: emptyAuth(),
      inFlightNav: null,
      navSeq: 0,
      screenshotInFlight: null,
      busy: false,
      requestedUrl: '',
    };
    this.sessions.set(sessionId, record);
    page.on('close', () => {
      const current = this.sessions.get(sessionId);
      if (current === record) {
        this.sessions.delete(sessionId);
        if (this.activeSessionId === sessionId) {
          this.activeSessionId = this.pickMostRecentSessionId();
        }
      }
    });
    return record;
  }

  private pickMostRecentSessionId(): string | null {
    let best: InternalSession | null = null;
    for (const s of this.sessions.values()) {
      if (s.page.isClosed()) continue;
      if (!best || s.lastUsedAt > best.lastUsedAt || (s.lastUsedAt === best.lastUsedAt && s.createdAt > best.createdAt)) {
        best = s;
      }
    }
    return best?.sessionId ?? null;
  }

  private pruneClosedSessions(): void {
    for (const [id, s] of this.sessions.entries()) {
      if (s.page.isClosed()) {
        this.sessions.delete(id);
      }
    }
    if (this.standbyPage && this.standbyPage.isClosed()) {
      this.standbyPage = null;
    }
    if (this.activeSessionId && !this.sessions.has(this.activeSessionId)) {
      this.activeSessionId = this.pickMostRecentSessionId();
    }
  }

  private touchSession(session: InternalSession): void {
    session.lastUsedAt = Date.now();
  }

  private resolveSession(sessionId?: string | null): InternalSession | null {
    this.pruneClosedSessions();
    const trimmed = (sessionId ?? '').trim();
    if (trimmed) {
      const found = this.sessions.get(trimmed);
      if (!found) {
        throw new SessionNotFoundError(trimmed);
      }
      return found;
    }
    if (this.activeSessionId) {
      const active = this.sessions.get(this.activeSessionId);
      if (active) return active;
    }
    const fallbackId = this.pickMostRecentSessionId();
    if (fallbackId) {
      this.activeSessionId = fallbackId;
      return this.sessions.get(fallbackId) ?? null;
    }
    return null;
  }

  private async ensureContextStarted(): Promise<BrowserContext> {
    this.pruneClosedSessions();
    if (this.context) {
      return this.context;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    const startTask = (async (): Promise<BrowserContext> => {
      if (usesCdpConnection(this.config.browserMode)) {
        const safeUrl = validateCdpUrl(this.config.cdpUrl);
        if (this.config.browserMode === 'chrome-cdp') {
          const launch = await ensureNormalChromeCdp({
            cdpUrl: safeUrl,
            userDataDir: this.config.browserProfileDir,
            headless: this.config.headless,
            chromePath: this.config.chromePath || undefined,
          });
          this.logger.info('Normal Chrome CDP ready', {
            cdpUrl: safeUrl,
            profileDir: this.config.browserProfileDir,
            reusedExisting: launch.reusedExisting,
            spawned: launch.spawned,
          });
        } else {
          this.logger.info('Connecting to browser over loopback CDP', { cdpUrl: safeUrl });
        }
        this.browser = await chromium.connectOverCDP(safeUrl);
        const contexts = this.browser.contexts();
        this.context = contexts[0] ?? (await this.browser.newContext());
        this.started = true;
        return this.context;
      }

      const channelsToTry: Array<string | undefined> = this.config.browserChannel
        ? [this.config.browserChannel === 'chromium' ? undefined : this.config.browserChannel]
        : ['chrome', 'msedge', undefined];

      let lastErr: unknown = null;
      for (const channel of channelsToTry) {
        try {
          this.logger.info('Launching persistent browser context', {
            channel: channel ?? 'bundled-chromium',
            headless: this.config.headless,
            profileDir: this.config.browserProfileDir,
          });
          this.context = await chromium.launchPersistentContext(this.config.browserProfileDir, {
            headless: this.config.headless,
            channel,
            viewport: { width: 1280, height: 800 },
          });
          this.started = true;
          return this.context;
        } catch (err) {
          lastErr = err;
          this.logger.warn('Browser channel launch failed, trying next', {
            channel: channel ?? 'bundled-chromium',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      throw new Error(
        `Failed to launch browser. Install Google Chrome/Edge or run npx patchright install chromium. Last error: ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`,
      );
    })().finally(() => {
      if (this.startingPromise === startTask) {
        this.startingPromise = null;
      }
    });

    this.startingPromise = startTask;
    return startTask;
  }

  private async acquireFreshPage(ctx: BrowserContext): Promise<Page> {
    if (this.standbyPage && !this.standbyPage.isClosed()) {
      const reused = this.standbyPage;
      this.standbyPage = null;
      return reused;
    }
    const existingUnclaimed = ctx
      .pages()
      .find((p) => !p.isClosed() && ![...this.sessions.values()].some((s) => s.page === p));
    if (existingUnclaimed) {
      return existingUnclaimed;
    }
    return ctx.newPage();
  }

  private async ensureSession(sessionId?: string | null): Promise<InternalSession> {
    const ctx = await this.ensureContextStarted();
    const existing = this.resolveSession(sessionId);
    if (existing) {
      return existing;
    }
    const page = await this.acquireFreshPage(ctx);
    const created = this.createSessionRecord(page);
    this.activeSessionId = created.sessionId;
    return created;
  }

  private async snapshotSession(s: InternalSession): Promise<BrowserSessionSnapshot> {
    let title = '';
    if (!s.page.isClosed()) {
      title = await s.page.title().catch(() => '');
    }
    return {
      sessionId: s.sessionId,
      url: s.page.isClosed() ? '' : s.page.url(),
      requestedUrl: s.requestedUrl,
      title,
      active: s.sessionId === this.activeSessionId,
      authState: { ...s.authState, fields: [...s.authState.fields] },
      busy: s.busy,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
    };
  }

  isRunning(sessionId?: string | null): boolean {
    this.pruneClosedSessions();
    if (!this.started || !this.context) return false;
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      return Boolean(s && !s.page.isClosed());
    }
    const active = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
    if (active && !active.page.isClosed()) return true;
    return this.sessions.size > 0;
  }

  hasAnyBusySession(): boolean {
    this.pruneClosedSessions();
    for (const s of this.sessions.values()) {
      if (s.busy) return true;
    }
    return false;
  }

  getActiveSessionId(): string | null {
    this.pruneClosedSessions();
    return this.activeSessionId;
  }

  getCurrentUrl(sessionId?: string | null): string {
    try {
      const s = this.resolveSession(sessionId);
      return s && !s.page.isClosed() ? s.page.url() : '';
    } catch {
      return '';
    }
  }

  getPendingNavigationUrl(sessionId?: string | null): string | null {
    try {
      const s = this.resolveSession(sessionId);
      return s?.inFlightNav?.targetKey ?? null;
    } catch {
      return null;
    }
  }

  getSessionAuthState(sessionId?: string | null): AuthState {
    try {
      const s = this.resolveSession(sessionId);
      return s ? { ...s.authState, fields: [...s.authState.fields] } : emptyAuth();
    } catch {
      return emptyAuth();
    }
  }

  async listSessions(): Promise<BrowserSessionSnapshot[]> {
    this.pruneClosedSessions();
    const out: BrowserSessionSnapshot[] = [];
    for (const s of this.sessions.values()) {
      if (s.page.isClosed()) continue;
      out.push(await this.snapshotSession(s));
    }
    return out;
  }

  async ensureStarted(): Promise<Page> {
    const session = await this.ensureSession();
    return session.page;
  }

  private pickEvictionCandidate(): InternalSession | null {
    const inactive: InternalSession[] = [];
    for (const s of this.sessions.values()) {
      if (s.sessionId === this.activeSessionId) continue;
      if (s.page.isClosed()) continue;
      inactive.push(s);
    }
    if (inactive.length === 0) return null;
    const nonBusy = inactive.filter((s) => !s.busy);
    const pool = nonBusy.length > 0 ? nonBusy : inactive;
    pool.sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt);
    return pool[0] ?? null;
  }

  private async closePageSafely(session: InternalSession): Promise<void> {
    this.sessions.delete(session.sessionId);
    if (this.sessions.size === 0 && this.context && needsStandbyBlankPage(this.config.browserMode)) {
      // Keep persistent browser context alive by opening a blank standby page before closing the last tab.
      if (!this.standbyPage || this.standbyPage.isClosed()) {
        try {
          this.standbyPage = await this.context.newPage();
        } catch {
          this.standbyPage = null;
        }
      }
    }
    try {
      if (!session.page.isClosed()) {
        await session.page.close();
      }
    } catch {
      // ignore close errors
    }
    if (this.activeSessionId === session.sessionId) {
      this.activeSessionId = this.pickMostRecentSessionId();
    }
  }

  async openOrSwitchSession(
    url: string,
    opts: { activate?: boolean; forceNew?: boolean } = {},
  ): Promise<OpenSessionResult> {
    const ctx = await this.ensureContextStarted();
    this.pruneClosedSessions();
    const shouldActivate = opts.activate !== false;

    if (!opts.forceNew) {
      const existing = this.findSessionForUrl(url);
      if (existing) {
        this.touchSession(existing);
        if (shouldActivate) {
          this.activeSessionId = existing.sessionId;
          await existing.page.bringToFront().catch(() => {});
        }
        return {
          session: await this.snapshotSession(existing),
          reused: true,
          evictedSessionId: null,
        };
      }
    }

    const previousActiveId = this.activeSessionId;

    // Reuse an idle blank tab instead of consuming a second slot
    const blankIdle = [...this.sessions.values()].find(
      (s) => !s.page.isClosed() && !s.busy && isBlankOrInternalUrl(s.page.url()),
    );
    if (blankIdle) {
      this.touchSession(blankIdle);
      if (shouldActivate) {
        this.activeSessionId = blankIdle.sessionId;
        await blankIdle.page.bringToFront().catch(() => {});
      }
      const navigationWarning = await this.navigateOpenedSession(blankIdle, url, previousActiveId, false);
      return {
        session: await this.snapshotSession(blankIdle),
        reused: false,
        evictedSessionId: null,
        navigationWarning,
      };
    }

    let evictedSessionId: string | null = null;
    if (this.sessions.size >= MAX_SESSIONS) {
      const victim = this.pickEvictionCandidate();
      if (victim) {
        evictedSessionId = victim.sessionId;
        this.logger.info('Evicting LRU inactive browser session', {
          evictedSessionId,
          maxSessions: MAX_SESSIONS,
        });
        await this.closePageSafely(victim);
      }
    }

    const page = await this.acquireFreshPage(ctx);
    const created = this.createSessionRecord(page);
    this.touchSession(created);
    if (shouldActivate) {
      this.activeSessionId = created.sessionId;
      await created.page.bringToFront().catch(() => {});
    }
    const navigationWarning = await this.navigateOpenedSession(created, url, previousActiveId, true);

    return {
      session: await this.snapshotSession(created),
      reused: false,
      evictedSessionId,
      navigationWarning,
    };
  }

  private findSessionForUrl(url: string): InternalSession | null {
    const open = [...this.sessions.values()].filter((s) => !s.page.isClosed());
    const byCurrentUrl = open.find((s) => urlsMatchForSession(s.page.url(), url));
    if (byCurrentUrl) return byCurrentUrl;
    // A tab opened for this site may currently sit on its SSO/login host.
    return (
      open.find(
        (s) =>
          Boolean(s.requestedUrl) &&
          !isBlankOrInternalUrl(s.page.url()) &&
          urlsMatchForSession(s.requestedUrl, url),
      ) ?? null
    );
  }

  /**
   * Navigates a tab that was just created or reused for `openOrSwitchSession`.
   * Returns a warning when goto failed but a real page committed (slow/redirecting SSO);
   * otherwise rethrows after discarding the failed tab and restoring the previously active one.
   */
  private async navigateOpenedSession(
    session: InternalSession,
    url: string,
    previousActiveId: string | null,
    closeOnFailure: boolean,
  ): Promise<string | null> {
    const priorRequestedUrl = session.requestedUrl;
    try {
      await this.performNavigate(session, url);
      return null;
    } catch (err) {
      const committedUrl = session.page.isClosed() ? '' : session.page.url();
      if (/^https?:\/\//i.test(committedUrl)) {
        const warning = sanitizeKeepAliveError(err);
        this.logger.warn('Navigation did not finish loading; keeping committed page', {
          sessionId: session.sessionId,
          error: warning,
        });
        return warning;
      }
      session.requestedUrl = priorRequestedUrl;
      if (closeOnFailure && this.sessions.size > 1) {
        await this.closePageSafely(session);
      }
      const previous = previousActiveId ? this.sessions.get(previousActiveId) : undefined;
      if (previous && previous !== session && !previous.page.isClosed()) {
        this.activeSessionId = previous.sessionId;
        await previous.page.bringToFront().catch(() => {});
      }
      throw err;
    }
  }

  async switchSession(sessionId: string): Promise<BrowserSessionSnapshot> {
    const s = this.resolveSession(sessionId);
    if (!s) {
      throw new SessionNotFoundError(sessionId);
    }
    this.activeSessionId = s.sessionId;
    this.touchSession(s);
    await s.page.bringToFront().catch(() => {});
    return this.snapshotSession(s);
  }

  async closeSession(sessionId: string): Promise<CloseSessionResult> {
    const s = this.resolveSession(sessionId);
    if (!s) {
      throw new SessionNotFoundError(sessionId);
    }
    await this.closePageSafely(s);
    if (this.activeSessionId) {
      const next = this.sessions.get(this.activeSessionId);
      if (next && !next.page.isClosed()) {
        await next.page.bringToFront().catch(() => {});
      }
    }
    return {
      closedSessionId: sessionId,
      activeSessionId: this.activeSessionId,
    };
  }

  async getPageInfo(
    sessionId?: string | null,
  ): Promise<{ url: string; requestedUrl: string; title: string; browserReady: boolean; sessionId: string | null }> {
    let s: InternalSession | null;
    try {
      s = this.resolveSession(sessionId);
    } catch (err) {
      if (sessionId) throw err;
      s = null;
    }
    if (!s || s.page.isClosed()) {
      return { url: '', requestedUrl: '', title: '', browserReady: false, sessionId: null };
    }
    let title = '';
    try {
      title = await s.page.title();
    } catch {
      title = '';
    }
    return {
      url: s.page.url(),
      requestedUrl: s.requestedUrl,
      title,
      browserReady: true,
      sessionId: s.sessionId,
    };
  }

  private async performNavigate(
    session: InternalSession,
    url: string,
  ): Promise<{ url: string; title: string; sessionId: string }> {
    session.requestedUrl = url;
    await session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
    await session.page.waitForTimeout(300);
    const title = await session.page.title().catch(() => '');
    return { url: session.page.url(), title, sessionId: session.sessionId };
  }

  async navigate(
    url: string,
    sessionId?: string | null,
  ): Promise<{ url: string; title: string; sessionId: string }> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    let targetKey: string;
    try {
      targetKey = normalizeUrl(url);
    } catch {
      targetKey = url.trim();
    }
    if (session.inFlightNav && session.inFlightNav.targetKey === targetKey) {
      return session.inFlightNav.promise;
    }
    const seq = ++session.navSeq;
    const promise = this.performNavigate(session, url).finally(() => {
      if (session.inFlightNav?.seq === seq) {
        session.inFlightNav = null;
      }
    });
    session.inFlightNav = { targetKey, seq, promise };
    return promise;
  }

  async screenshotPng(sessionId?: string | null): Promise<Buffer> {
    const session = await this.ensureSession(sessionId);
    if (session.screenshotInFlight) {
      return session.screenshotInFlight;
    }
    const task = (async () => {
      return session.page.screenshot({
        type: 'png',
        fullPage: false,
        timeout: 8000,
        animations: 'disabled',
        // Hide blinking text caret so screenshot ETag/304 caching stays stable when an input is focused.
        caret: 'hide',
        // Remote taps map image pixels to CSS viewport coordinates, so the PNG must not be DPR-scaled.
        scale: 'css',
      });
    })().finally(() => {
      if (session.screenshotInFlight === task) {
        session.screenshotInFlight = null;
      }
    });
    session.screenshotInFlight = task;
    return task;
  }

  private async resolveTargetFrame(page: Page, profile: SiteProfile): Promise<Frame> {
    if (!profile.frame) return page.mainFrame();
    const parts = profile.frame.split('>>').map((s) => s.trim()).filter(Boolean);
    let currentFrame: Frame = page.mainFrame();
    for (const selector of parts) {
      const handle = await currentFrame.$(selector);
      if (!handle) {
        return page.mainFrame();
      }
      const nested = await handle.contentFrame();
      if (!nested) {
        return page.mainFrame();
      }
      currentFrame = nested;
    }
    return currentFrame;
  }

  async isOnCloudflareChallenge(sessionId?: string | null): Promise<boolean> {
    let session: InternalSession | null;
    try {
      session = this.resolveSession(sessionId);
    } catch (err) {
      if (sessionId) throw err;
      session = null;
    }
    if (!session || session.page.isClosed()) {
      return false;
    }
    return isPageOnCloudflareChallenge(session.page);
  }

  async scanAuth(
    profile: SiteProfile,
    sessionId?: string | null,
    opts?: { pauseOnCloudflareChallenge?: boolean },
  ): Promise<AuthState> {
    let session: InternalSession | null;
    try {
      session = this.resolveSession(sessionId);
    } catch (err) {
      if (sessionId) throw err;
      session = null;
    }
    if (!session || session.page.isClosed()) {
      return emptyAuth();
    }
    const outcome = await scanPageAuth(session.page, profile, {
      pauseOnCloudflareChallenge: opts?.pauseOnCloudflareChallenge ?? true,
      previousAuthState: session.authState,
    });
    if (outcome.pausedForCloudflareChallenge) {
      this.logger.debug('Paused auth DOM scan on Cloudflare challenge page', {
        sessionId: session.sessionId,
      });
      return outcome.authState;
    }
    session.lastAuthFrame = outcome.matchedFrame as Frame | null;
    session.authState = outcome.authState;
    return outcome.authState;
  }

  async submitAuth(
    values: Record<string, string>,
    action: 'submit' | 'click' = 'submit',
    clickSelector?: string,
    profile?: SiteProfile,
    sessionId?: string | null,
  ): Promise<{ filledCount: number; submitted: boolean; sessionId: string }> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    const page = session.page;
    const targetFrame =
      session.lastAuthFrame && !session.lastAuthFrame.isDetached()
        ? session.lastAuthFrame
        : profile
          ? await this.resolveTargetFrame(page, profile)
          : page.mainFrame();

    const useShadow = profile?.shadow !== false;
    const localValues: Record<string, string> = { ...values };
    try {
      const res = await targetFrame.evaluate(FILL_AUTH_FN, {
        values: localValues,
        action,
        clickSelector,
        useShadow,
      });
      if (!res.submitted && action === 'submit') {
        await page.keyboard.press('Enter').catch(() => {});
      }
      await page.waitForTimeout(800);
      return { ...res, sessionId: session.sessionId };
    } finally {
      for (const k of Object.keys(localValues)) {
        localValues[k] = '';
        delete localValues[k];
      }
    }
  }

  async remoteClick(x: number, y: number, sessionId?: string | null): Promise<RemoteClickResult> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    const page = session.page;
    const viewport = await resolveViewport(page);
    const cx = Math.max(0, Math.min(viewport.width - 1, Math.round(Number.isFinite(x) ? x : 0)));
    const cy = Math.max(0, Math.min(viewport.height - 1, Math.round(Number.isFinite(y) ? y : 0)));

    await page.mouse.move(cx, cy);
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(80);

    let editable = false;
    let elementTag = '';
    let inputType = '';
    const onChallenge = await isPageOnCloudflareChallenge(page);
    if (!onChallenge) {
      try {
        const info = await page.evaluate((nonTextTypes: string[]) => {
        const nonText = new Set(nonTextTypes);
        let el: Element | null = document.activeElement;
        while (el) {
          if (el instanceof HTMLIFrameElement) {
            try {
              const innerDoc = el.contentDocument;
              if (innerDoc?.activeElement) {
                el = innerDoc.activeElement;
                continue;
              }
            } catch {
              break;
            }
          }
          const sr = (el as HTMLElement).shadowRoot;
          if (sr?.activeElement) {
            el = sr.activeElement;
            continue;
          }
          break;
        }
        if (!el || el === document.body || el === document.documentElement) {
          return { editable: false, elementTag: el?.tagName?.toLowerCase() ?? '', inputType: '' };
        }
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
        const isDisabled =
          (el as HTMLInputElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
        const isReadOnly = (el as HTMLInputElement).readOnly === true;
        if (isDisabled || isReadOnly) {
          return { editable: false, elementTag: tag, inputType: type };
        }
        const isContentEditable =
          (el as HTMLElement).isContentEditable === true ||
          (el.getAttribute('contenteditable') || '').toLowerCase() === 'true' ||
          el.getAttribute('contenteditable') === '';
        const isTextInput = tag === 'input' && !nonText.has(type);
        const isTextArea = tag === 'textarea';
        const isTextRole = role === 'textbox' || role === 'searchbox' || role === 'combobox';
        return {
          editable: isTextInput || isTextArea || isContentEditable || isTextRole,
          elementTag: tag,
          inputType: type,
        };
      }, [...NON_TEXT_INPUT_TYPES]);
        editable = info.editable;
        elementTag = info.elementTag;
        inputType = info.inputType;
      } catch {
        editable = false;
      }
    }

    return {
      ok: true,
      sessionId: session.sessionId,
      x: cx,
      y: cy,
      viewport,
      editable,
      elementTag,
      inputType,
    };
  }

  async pickElementAt(
    x: number,
    y: number,
    target: PickElementTarget,
    sessionId?: string | null,
    ignoreSelectors: string[] = [],
  ): Promise<PickElementResult> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    const page = session.page;
    const url = page.isClosed() ? '' : page.url();
    let host = extractDisplayHostname(url);
    if (!host && url) {
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        host = '';
      }
    }

    if (await isPageOnCloudflareChallenge(page)) {
      return {
        ok: false,
        error: 'Cannot inspect page during security check',
        host,
        url,
        sessionId: session.sessionId,
      };
    }

    const viewport = await resolveViewport(page);
    const cx = Math.max(0, Math.min(viewport.width - 1, Math.round(Number.isFinite(x) ? x : 0)));
    const cy = Math.max(0, Math.min(viewport.height - 1, Math.round(Number.isFinite(y) ? y : 0)));

    const res = await page.mainFrame().evaluate(PICK_ELEMENT_FN, {
      x: cx,
      y: cy,
      target,
      ignoreSelectors,
      useShadow: true,
    });

    if (!res.found || !res.selector) {
      return {
        ok: false,
        error: res.error || 'No suitable element found at that position',
        host,
        url,
        sessionId: session.sessionId,
      };
    }

    return {
      ok: true,
      target,
      selector: res.selector,
      previewText: res.previewText || '',
      host,
      url,
      matchCount: typeof res.matchCount === 'number' ? res.matchCount : 1,
      frame: res.frame ?? null,
      inShadowDom: Boolean(res.inShadowDom),
      tagName: res.tagName || '',
      sessionId: session.sessionId,
    };
  }

  async remoteType(text: string, sessionId?: string | null): Promise<{ ok: true; sessionId: string }> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    const localText = String(text ?? '');
    if (localText.length > 0) {
      await session.page.keyboard.insertText(localText);
    }
    return { ok: true, sessionId: session.sessionId };
  }

  async remoteKey(key: string, sessionId?: string | null): Promise<{ ok: true; sessionId: string; key: string }> {
    const normalized = String(key ?? '').trim();
    if (!ALLOWED_REMOTE_KEYS.has(normalized)) {
      throw new Error(`Unsupported remote key: ${normalized}`);
    }
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    await session.page.keyboard.press(normalized);
    return { ok: true, sessionId: session.sessionId, key: normalized };
  }

  async remoteScroll(
    deltaY: number,
    deltaX = 0,
    sessionId?: string | null,
  ): Promise<{ ok: true; sessionId: string; deltaX: number; deltaY: number }> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    const clampedY = Math.max(-4000, Math.min(4000, Math.round(Number.isFinite(deltaY) ? deltaY : 0)));
    const clampedX = Math.max(-4000, Math.min(4000, Math.round(Number.isFinite(deltaX) ? deltaX : 0)));
    const viewport = await resolveViewport(session.page);
    await session.page.mouse.move(Math.floor(viewport.width / 2), Math.floor(viewport.height / 2));
    await session.page.mouse.wheel(clampedX, clampedY);
    return { ok: true, sessionId: session.sessionId, deltaX: clampedX, deltaY: clampedY };
  }

  async newChat(profile: SiteProfile, sessionId?: string | null): Promise<{ sessionId: string }> {
    const session = await this.ensureSession(sessionId);
    this.touchSession(session);
    const page = session.page;
    const frame = await this.resolveTargetFrame(page, profile);
    if (profile.newChat) {
      if (/^https?:\/\//i.test(profile.newChat)) {
        await page.goto(profile.newChat, { waitUntil: 'domcontentloaded', timeout: 30000 });
        return { sessionId: session.sessionId };
      }
      const clicked = await frame.evaluate(CLICK_SUBMIT_FN, {
        selectors: profile.newChat.split(',').map((s) => s.trim()).filter(Boolean),
        useShadow: profile.shadow !== false,
      });
      if (clicked.ok) {
        await page.waitForTimeout(500);
        return { sessionId: session.sessionId };
      }
    }
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    return { sessionId: session.sessionId };
  }

  async keepAlivePing(
    profile: SiteProfile,
    timeoutMs = 8000,
    sessionId?: string | null,
  ): Promise<{ ok: boolean; error?: string }> {
    let session: InternalSession | null;
    try {
      session = this.resolveSession(sessionId);
    } catch {
      session = null;
    }
    if (!session || session.page.isClosed()) {
      return { ok: false, error: 'not-ready' };
    }
    const pingFrame = async (frame: Frame): Promise<{ ok: boolean; error?: string }> => {
      return frame.evaluate(async (ms: number) => {
        const href = window.location.href;
        if (!/^https?:/i.test(href)) {
          return { ok: true };
        }
        const ctrl = new AbortController();
        const timer = window.setTimeout(() => ctrl.abort(), ms);
        try {
          const res = await fetch(href, {
            method: 'GET',
            credentials: 'include',
            cache: 'no-store',
            signal: ctrl.signal,
          });
          if (!res.ok) {
            return { ok: false, error: `http-${res.status}` };
          }
          return { ok: true };
        } catch (err) {
          const msg = err instanceof Error ? err.name || err.message : String(err);
          return { ok: false, error: msg || 'fetch-failed' };
        } finally {
          window.clearTimeout(timer);
        }
      }, timeoutMs);
    };

    try {
      const mainRes = await pingFrame(session.page.mainFrame());
      if (!mainRes.ok) {
        return { ok: false, error: sanitizeKeepAliveError(mainRes.error) };
      }
      const targetFrame = await this.resolveTargetFrame(session.page, profile);
      if (targetFrame !== session.page.mainFrame() && !targetFrame.isDetached()) {
        try {
          const frameRes = await pingFrame(targetFrame);
          if (!frameRes.ok) {
            return { ok: false, error: sanitizeKeepAliveError(frameRes.error) };
          }
        } catch {
          // Cross-origin, detached, or inaccessible iframe; ignore safely
        }
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: sanitizeKeepAliveError(err) };
    }
  }

  async keepAliveReload(timeoutMs = 30000, sessionId?: string | null): Promise<void> {
    const session = this.resolveSession(sessionId);
    if (!session || session.page.isClosed()) {
      throw new Error('Browser not ready');
    }
    await session.page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
  }

  async sendPromptAndWait(
    promptText: string,
    profile: SiteProfile,
    onPhase?: (phase: BridgePhase, message: string) => void,
    sessionId?: string | null,
    onPartialText?: (text: string) => void,
  ): Promise<string> {
    const session = await this.ensureSession(sessionId);
    if (session.busy) {
      throw new Error('Another prompt is currently in progress on this session');
    }
    session.busy = true;
    this.touchSession(session);
    const page = session.page;
    try {
      let frame = await this.resolveTargetFrame(page, profile);
      const useShadow = profile.shadow !== false;

      const takeSnap = (f: Frame) =>
        f.evaluate(TAKE_SNAPSHOT_FN, {
          responseSelectors: profile.response,
          ignoreSelectors: profile.ignore,
          useShadow,
          completionSelectors: profile.completionSelectors ?? [],
          waitingSelectors: profile.waitingSelectors ?? [],
          streamingSelectors: profile.streamingIndicator,
        });

      let snapshot = await takeSnap(frame);

      onPhase?.('sending', `Sending to ${profile.displayName || profile.name}...`);
      let injected = await frame.evaluate(INJECT_INPUT_FN, {
        selectors: profile.input,
        genericSelectors: GENERIC_INPUT_FALLBACKS,
        text: promptText,
        useShadow,
      });

      if (!injected.ok) {
        for (const candidate of page.frames()) {
          if (candidate === frame || candidate.isDetached()) continue;
          try {
            const altSnap = await takeSnap(candidate);
            const altInjected = await candidate.evaluate(INJECT_INPUT_FN, {
              selectors: profile.input,
              genericSelectors: GENERIC_INPUT_FALLBACKS,
              text: promptText,
              useShadow,
            });
            if (altInjected.ok) {
              frame = candidate;
              snapshot = altSnap;
              injected = altInjected;
              break;
            }
          } catch {
            // Cross-origin or detached iframe; skip safely
          }
        }
      }

      if (!injected.ok) {
        throw new Error(`Could not find prompt input on page (${injected.reason || 'unknown'}).`);
      }

      let clicked = await frame.evaluate(CLICK_SUBMIT_FN, {
        selectors: profile.submit,
        useShadow,
      });
      const submitWaitMs =
        typeof profile.submitWaitMs === 'number' && Number.isFinite(profile.submitWaitMs) && profile.submitWaitMs > 0
          ? Math.min(profile.submitWaitMs, 5000)
          : 0;
      if (!clicked.ok && submitWaitMs > 0) {
        const submitDeadline = Date.now() + submitWaitMs;
        while (!clicked.ok && Date.now() < submitDeadline) {
          await sleep(Math.min(50, Math.max(10, submitDeadline - Date.now())));
          clicked = await frame.evaluate(CLICK_SUBMIT_FN, {
            selectors: profile.submit,
            useShadow,
          });
        }
      }
      if (!clicked.ok) {
        const key = profile.submitKey || 'Enter';
        await page.keyboard.press(key);
      }

      onPhase?.('waiting', 'Waiting for reply...');
      const start = Date.now();
      const progressPatterns = [...(profile.progressPatterns ?? [])];
      const completionSelectors = profile.completionSelectors ?? [];
      const waitingSelectors = profile.waitingSelectors ?? [];
      const hasCompletionSelectors = completionSelectors.length > 0;
      const fallbackQuietMs =
        profile.fallbackQuietMs ??
        (hasCompletionSelectors ? Math.max(profile.quietMs * 4, 15000) : Math.max(profile.quietMs * 2, 3000));

      let lastText = '';
      let currentText = '';
      let lastSource = 'none';
      let lastChangeAt = 0;
      let lastMutationSeq = -1;
      let sawLoadingUI = false;
      let lastPollWasProgress = false;
      let enteredStreaming = false;
      let loggedProgress = false;

      try {
        while (Date.now() - start < profile.timeoutMs) {
          await sleep(250);
          let polled: PollReplyResult;
          try {
            polled = await frame.evaluate(POLL_REPLY_FN, {
              responseSelectors: profile.response,
              streamingSelectors: profile.streamingIndicator,
              ignoreSelectors: profile.ignore,
              useShadow,
              snapshot,
              promptText,
              progressPatterns,
              completionSelectors,
              waitingSelectors,
            });
          } catch {
            continue;
          }

          if (polled.loading || polled.progress) {
            sawLoadingUI = true;
          }
          lastPollWasProgress = polled.progress;

          if (polled.progress) {
            if (!loggedProgress) {
              loggedProgress = true;
              this.logger.debug('Waiting through intermediate progress status', {
                profile: profile.name,
                source: polled.source,
                sessionId: session.sessionId,
              });
            }
            if (!polled.text) {
              lastText = '';
              currentText = '';
              lastChangeAt = 0;
              lastSource = 'none';
            } else {
              lastChangeAt = Date.now();
            }
            continue;
          }

          if (!polled.text) {
            lastText = '';
            currentText = '';
            lastChangeAt = 0;
            lastSource = 'none';
            lastMutationSeq = polled.mutationSeq;
            continue;
          }

          currentText = polled.text;
          if (polled.text !== lastText) {
            lastText = polled.text;
            lastSource = polled.source;
            lastChangeAt = Date.now();
            lastMutationSeq = polled.mutationSeq;
            if (!enteredStreaming) {
              enteredStreaming = true;
              onPhase?.('streaming', 'Receiving reply...');
            }
            try {
              onPartialText?.(polled.text);
            } catch {
              // Ignore partial callback errors so reply extraction stays reliable
            }
          } else if (polled.mutationSeq !== lastMutationSeq) {
            lastMutationSeq = polled.mutationSeq;
            lastChangeAt = Date.now();
          }

          if (polled.loading) {
            lastChangeAt = Date.now();
            continue;
          }

          const requiredQuietMs = hasCompletionSelectors
            ? polled.completionDetected
              ? profile.quietMs
              : fallbackQuietMs
            : sawLoadingUI
              ? profile.quietMs
              : fallbackQuietMs;
          const nodeQuietMs = Date.now() - lastChangeAt;
          const domQuietOk =
            polled.msSinceLastMutation === null ||
            polled.msSinceLastMutation >= Math.min(requiredQuietMs, profile.quietMs);

          if (currentText && !polled.loading && !polled.progress && nodeQuietMs >= requiredQuietMs && domQuietOk) {
            this.logger.debug('Reply extracted', {
              profile: profile.name,
              source: lastSource,
              length: currentText.length,
              elapsedMs: Date.now() - start,
              completionDetected: polled.completionDetected,
              sessionId: session.sessionId,
            });
            return currentText;
          }
        }
      } finally {
        await frame.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId }).catch(() => {});
      }

      if (currentText && !lastPollWasProgress) {
        this.logger.warn('Reply timed out before quiet window completed; returning partial text', {
          profile: profile.name,
          length: currentText.length,
          sessionId: session.sessionId,
        });
        return currentText;
      }
      throw new Error(`Timed out waiting for reply after ${profile.timeoutMs}ms`);
    } finally {
      session.busy = false;
    }
  }

  async close(): Promise<void> {
    this.started = false;
    this.startingPromise = null;
    this.sessions.clear();
    this.activeSessionId = null;
    this.standbyPage = null;
    try {
      if (usesCdpConnection(this.config.browserMode)) {
        // Patchright disconnects the CDP client only; the normal Chrome process keeps running.
        await this.browser?.close();
      } else {
        await this.context?.close();
      }
    } catch {
      // Ignore close errors during shutdown
    }
    this.context = null;
    this.browser = null;
  }
}
