import { chromium, type Browser, type BrowserContext, type Frame, type Page } from 'patchright';
import {
  cdpJsonVersionUrl,
  ensureNormalChromeCdp,
  needsStandbyBlankPage,
  probeCdpVersion,
  usesCdpConnection,
  usesManagedChromeCdp,
} from './chrome-cdp.js';
import type { ChromeIdleRestartResult } from './chrome-mem.js';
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
  CHAT_STATE_FN,
  CHECK_NUDGE_INPUT_FN,
  CHECK_SUBMIT_EFFECT_FN,
  CLICK_SUBMIT_FN,
  DISPOSE_SNAPSHOT_FN,
  FILL_AUTH_FN,
  FOCUS_INPUT_FN,
  INJECT_INPUT_FN,
  INSPECT_ACTIVE_ELEMENT_FN,
  PICK_ELEMENT_FN,
  POLL_REPLY_FN,
  PROBE_INPUT_READY_FN,
  REMOTE_INSERT_TEXT_FN,
  SCAN_AUTH_FN,
  TAKE_SNAPSHOT_FN,
  type AuthScanResult,
  type ChatStateSnapshot,
  type CheckNudgeInputResult,
  type CheckSubmitEffectResult,
  type InspectActiveElementResult,
  type PickElementTarget,
  type PollReplyResult,
} from './dom-hook.js';
import { sanitizeKeepAliveError } from './keepalive.js';
import type { Logger } from './logger.js';
import { extractDisplayHostname, type SiteProfile } from './profiles.js';
import { extractSafeCookies, type SafeCookieExpiry } from './session-monitor.js';
import { isBlankOrInternalUrl, normalizeUrl, tryNormalizeRestorableUrl } from './text.js';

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

export type PromptTimeoutStage = 'presubmit' | 'reply_start' | 'reply_complete';

function formatTimeoutDuration(timeoutMs: number): string {
  if (timeoutMs >= 1000 && timeoutMs % 1000 === 0) {
    return `${timeoutMs / 1000}s`;
  }
  return `${timeoutMs}ms`;
}

export class PromptTimeoutError extends Error {
  readonly httpStatus = 504;
  readonly code: 'prompt_presubmit_timeout' | 'prompt_reply_start_timeout' | 'prompt_timeout';
  readonly stage: PromptTimeoutStage;
  readonly detail: string;
  readonly timeoutMs: number;

  constructor(stage: PromptTimeoutStage, detail: string, timeoutMs: number) {
    super(`Page not ready or login required (${detail} timed out after ${formatTimeoutDuration(timeoutMs)})`);
    this.name = 'PromptTimeoutError';
    this.stage = stage;
    this.detail = detail;
    this.timeoutMs = timeoutMs;
    this.code =
      stage === 'presubmit'
        ? 'prompt_presubmit_timeout'
        : stage === 'reply_start'
          ? 'prompt_reply_start_timeout'
          : 'prompt_timeout';
  }
}

export class PromptPageNotReadyError extends Error {
  readonly httpStatus = 503;
  readonly code = 'page_not_ready';
  readonly detail: string;

  constructor(detail: string) {
    super(`Page not ready or login required (${detail})`);
    this.name = 'PromptPageNotReadyError';
    this.detail = detail;
  }
}

export class PromptSubmitFailedError extends Error {
  readonly httpStatus = 502;
  readonly code = 'prompt_submit_failed';
  readonly detail: string;

  constructor(detail: string) {
    super(`Failed to submit prompt (${detail})`);
    this.name = 'PromptSubmitFailedError';
    this.detail = detail;
  }
}

export class PromptCancelledError extends Error {
  readonly httpStatus = 409;
  readonly code = 'prompt_cancelled';
  readonly reason: string;

  constructor(reason = 'cancelled') {
    super('Prompt cancelled');
    this.name = 'PromptCancelledError';
    this.reason = reason;
  }
}

export interface NewChatVerificationState {
  url: string;
  specificCount: number;
  totalCount: number;
  lastText: string;
  textLength: number;
  allTexts: string[];
  inputFound: boolean;
  inputEmpty: boolean;
}

export interface NewChatResult {
  sessionId: string;
  verified: boolean;
  method: 'url' | 'click' | 'fallback-goto' | 'fallback-reload';
  selectorMatched?: boolean;
  warning?: string | null;
}

function normalizedUrlPathAndSearch(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin.toLowerCase()}${parsed.pathname}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

export function isFreshConversationVerified(
  before: NewChatVerificationState,
  after: NewChatVerificationState,
): boolean {
  const beforeHasSpecific = before.specificCount > 0;
  const afterHasSpecific = after.specificCount > 0;
  const beforeHadText = before.textLength > 0 || before.lastText.length > 0;
  const afterHasText = after.textLength > 0 || after.lastText.length > 0;

  if (beforeHasSpecific && !afterHasSpecific) {
    return true;
  }
  if (beforeHadText && !afterHasText) {
    return true;
  }
  const beforeUrlKey = normalizedUrlPathAndSearch(before.url);
  const afterUrlKey = normalizedUrlPathAndSearch(after.url);
  const urlChanged = Boolean(beforeUrlKey && afterUrlKey && beforeUrlKey !== afterUrlKey);
  const prevLastGone =
    !before.lastText ||
    (after.lastText !== before.lastText && !after.allTexts.includes(before.lastText));

  if (before.specificCount > 0 && after.specificCount < before.specificCount && prevLastGone) {
    return true;
  }
  if (before.totalCount > 0 && after.totalCount === 0) {
    return true;
  }
  if (urlChanged && prevLastGone) {
    return true;
  }
  if (!beforeHasSpecific && !beforeHadText) {
    return !afterHasSpecific && !afterHasText && after.inputEmpty;
  }
  return false;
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

export interface BrowserControllerClock {
  now(): number;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface BrowserControllerDeps {
  connectOverCDP?: (endpointURL: string) => Promise<Browser>;
  ensureNormalChromeCdp?: typeof ensureNormalChromeCdp;
  clock?: BrowserControllerClock;
}

export interface BrowserControllerOptions {
  navigationTimeoutMs?: number;
  deps?: BrowserControllerDeps;
  wakeCheckIntervalMs?: number;
  wakeJumpThresholdMs?: number;
  cdpLivenessTimeoutMs?: number;
  promptPresubmitTimeoutMs?: number;
  promptReplyStartTimeoutMs?: number;
  newChatVerifyTimeoutMs?: number;
}

const DEFAULT_NAVIGATION_TIMEOUT_MS = 45000;
const DEFAULT_WAKE_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 15_000;
const DEFAULT_CDP_LIVENESS_TIMEOUT_MS = 3_000;
const DEFAULT_PAGE_TITLE_TIMEOUT_MS = 3_000;
const DEFAULT_FRAME_RESOLVE_TIMEOUT_MS = 5_000;
const DEFAULT_NEW_CHAT_VERIFY_TIMEOUT_MS = 4_000;
const DEFAULT_POLL_EVAL_TIMEOUT_MS = 10_000;
const DEFAULT_DISABLED_SUBMIT_WAIT_MS = 3_000;
const SAFE_ASCII_TYPE_CHAR_RE = /^[A-Za-z0-9.,!?;:'"()\-_+=]$/;

const DEFAULT_BROWSER_CLOCK: BrowserControllerClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => {
    const handle = globalThis.setInterval(fn, ms);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
      handle.unref();
    }
    return handle;
  },
  clearInterval: (handle) => {
    globalThis.clearInterval(handle);
  },
};

const CDP_DISCONNECT_ERROR_PATTERNS = [
  /target page, context or browser has been closed/i,
  /browser has been closed/i,
  /target closed/i,
  /connection closed/i,
  /has been disconnected/i,
  /browser has disconnected/i,
  /websocket.*closed/i,
  /cdp session closed/i,
  /protocol error.*(?:session closed|target closed|connection closed)/i,
];

export function isCdpDisconnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (!msg) return false;
  return CDP_DISCONNECT_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new PromptCancelledError());
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      reject(new PromptCancelledError());
    };
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function withTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new PromptCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      reject(new PromptCancelledError());
    };
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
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
  timeoutMs?: number;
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
  const hasDeadline = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
  const deadline = hasDeadline ? Date.now() + opts.timeoutMs! : Infinity;
  const remainingMs = (cap: number) => (hasDeadline ? Math.min(cap, deadline - Date.now()) : cap);

  const shouldPause = opts.pauseOnCloudflareChallenge !== false;
  if (shouldPause) {
    const cfBudget = remainingMs(DEFAULT_PAGE_TITLE_TIMEOUT_MS);
    if (cfBudget <= 0) {
      return {
        authState: cloneAuth(opts.previousAuthState ?? emptyAuth()),
        matchedFrame: null,
        pausedForCloudflareChallenge: false,
      };
    }
    try {
      if (await withTimeout(isPageOnCloudflareChallenge(page), cfBudget, 'cloudflare challenge check')) {
        return {
          authState: cloneAuth(opts.previousAuthState ?? emptyAuth()),
          matchedFrame: null,
          pausedForCloudflareChallenge: true,
        };
      }
    } catch {
      return {
        authState: cloneAuth(opts.previousAuthState ?? emptyAuth()),
        matchedFrame: null,
        pausedForCloudflareChallenge: false,
      };
    }
  }
  const frames = page.frames();
  for (const frame of frames) {
    const frameBudget = remainingMs(5_000);
    if (frameBudget <= 0) {
      break;
    }
    try {
      const res = await withTimeout(
        frame.evaluate(SCAN_AUTH_FN, {
          extraSelectors: profile.auth,
          url: frame.url() || page.url(),
          useShadow: profile.shadow !== false,
        }),
        frameBudget,
        'auth scan frame evaluate',
      );
      if (res.required) {
        const next: AuthState = { ...res, frameUrl: frame.url() };
        return {
          authState: next,
          matchedFrame: frame,
          pausedForCloudflareChallenge: false,
        };
      }
    } catch {
      // Cross-origin frame, timeout, or navigating; skip safely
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
  private connectionGen = 0;
  private cdpEverConnected = false;
  private cdpCheckNeeded = false;
  private wakeMonitorTimer: ReturnType<typeof setInterval> | null = null;
  private lastWakeCheckAt = 0;
  private lastNavigationAt: number | null = null;
  private lastActiveUrlBeforeDisconnect: string | null = null;
  private readonly disconnectedSessionUrls = new Map<string, string>();

  private readonly navigationTimeoutMs: number;
  private readonly connectOverCDPFn: (endpointURL: string) => Promise<Browser>;
  private readonly ensureNormalChromeCdpFn: typeof ensureNormalChromeCdp;
  private readonly clock: BrowserControllerClock;
  private readonly wakeCheckIntervalMs: number;
  private readonly wakeJumpThresholdMs: number;
  private readonly cdpLivenessTimeoutMs: number;
  private readonly promptPresubmitTimeoutMs: number;
  private readonly promptReplyStartTimeoutMs: number;
  private readonly newChatVerifyTimeoutMs: number;

  constructor(
    private readonly config: BridgeConfig,
    private readonly logger: Logger,
    opts: BrowserControllerOptions = {},
  ) {
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
    this.connectOverCDPFn = opts.deps?.connectOverCDP ?? ((endpointURL) => chromium.connectOverCDP(endpointURL));
    this.ensureNormalChromeCdpFn = opts.deps?.ensureNormalChromeCdp ?? ensureNormalChromeCdp;
    this.clock = opts.deps?.clock ?? DEFAULT_BROWSER_CLOCK;
    this.wakeCheckIntervalMs = opts.wakeCheckIntervalMs ?? DEFAULT_WAKE_CHECK_INTERVAL_MS;
    this.wakeJumpThresholdMs = opts.wakeJumpThresholdMs ?? DEFAULT_WAKE_JUMP_THRESHOLD_MS;
    this.cdpLivenessTimeoutMs = opts.cdpLivenessTimeoutMs ?? DEFAULT_CDP_LIVENESS_TIMEOUT_MS;
    this.promptPresubmitTimeoutMs = opts.promptPresubmitTimeoutMs ?? config.promptPresubmitTimeoutMs;
    this.promptReplyStartTimeoutMs = opts.promptReplyStartTimeoutMs ?? config.promptReplyStartTimeoutMs;
    this.newChatVerifyTimeoutMs = opts.newChatVerifyTimeoutMs ?? DEFAULT_NEW_CHAT_VERIFY_TIMEOUT_MS;
  }

  private isCdpMode(): boolean {
    return usesCdpConnection(this.config.browserMode);
  }

  private isBrowserConnected(): boolean {
    if (!this.browser) return false;
    if (typeof this.browser.isConnected === 'function') {
      return this.browser.isConnected();
    }
    return true;
  }

  private captureDisconnectedSessionSnapshot(): void {
    this.disconnectedSessionUrls.clear();
    let activeUrl: string | null = null;
    for (const [id, s] of this.sessions.entries()) {
      const currentUrl = s.page.isClosed() ? '' : s.page.url();
      const chosenUrl = !isBlankOrInternalUrl(currentUrl) ? currentUrl : s.requestedUrl;
      this.disconnectedSessionUrls.set(id, chosenUrl || '');
      if (id === this.activeSessionId && chosenUrl && !isBlankOrInternalUrl(chosenUrl)) {
        activeUrl = chosenUrl;
      }
    }
    if (activeUrl) {
      this.lastActiveUrlBeforeDisconnect = activeUrl;
    }
  }

  private clearCachedConnectionState(captureSessions: boolean): void {
    if (captureSessions && this.sessions.size > 0) {
      this.captureDisconnectedSessionSnapshot();
    }
    this.browser = null;
    this.context = null;
    this.standbyPage = null;
    this.sessions.clear();
    this.activeSessionId = null;
    this.started = false;
    this.cdpCheckNeeded = false;
  }

  private handleCdpConnectionLost(gen: number, reason: string): void {
    if (gen !== this.connectionGen) return;
    if (!this.browser && !this.context && !this.started) return;
    this.logger.warn('CDP connection lost; clearing cached browser state', {
      reason,
      connectionGen: gen,
    });
    this.connectionGen += 1;
    this.clearCachedConnectionState(true);
  }

  private resetCdpConnection(expectedGen: number, reason: string): boolean {
    if (expectedGen !== this.connectionGen) return false;
    const oldBrowser = this.browser;
    this.connectionGen += 1;
    this.clearCachedConnectionState(true);
    if (oldBrowser) {
      // Never block reconnect awaiting a half-open socket after sleep; in CDP mode close() only disconnects the client.
      this.logger.debug('Disconnecting stale CDP client', { reason, expectedGen });
      void Promise.resolve()
        .then(() => oldBrowser.close())
        .catch(() => {});
    }
    return true;
  }

  private attachCdpListeners(browser: Browser, context: BrowserContext, gen: number): void {
    if (typeof browser.on === 'function') {
      browser.on('disconnected', () => this.handleCdpConnectionLost(gen, 'browser-disconnected'));
    }
    if (typeof context.on === 'function') {
      context.on('close', () => this.handleCdpConnectionLost(gen, 'context-closed'));
    }
  }

  private checkWallClockJump(source: 'timer' | 'request'): void {
    if (!this.isCdpMode() || this.lastWakeCheckAt === 0) return;
    const now = this.clock.now();
    const elapsed = now - this.lastWakeCheckAt;
    this.lastWakeCheckAt = now;
    if (elapsed > this.wakeCheckIntervalMs + this.wakeJumpThresholdMs && this.browser && this.context) {
      this.cdpCheckNeeded = true;
      this.logger.info('Detected wall-clock jump; scheduling CDP liveness check', {
        source,
        elapsedMs: elapsed,
      });
    }
  }

  private startWakeMonitor(): void {
    if (!this.isCdpMode()) return;
    this.lastWakeCheckAt = this.clock.now();
    if (this.wakeMonitorTimer !== null) return;
    this.wakeMonitorTimer = this.clock.setInterval(() => {
      this.checkWallClockJump('timer');
    }, this.wakeCheckIntervalMs);
  }

  private stopWakeMonitor(): void {
    if (this.wakeMonitorTimer !== null) {
      this.clock.clearInterval(this.wakeMonitorTimer);
      this.wakeMonitorTimer = null;
    }
    this.lastWakeCheckAt = 0;
  }

  private async isCdpConnectionAlive(browser: Browser, context: BrowserContext): Promise<boolean> {
    if (typeof browser.isConnected === 'function' && !browser.isConnected()) {
      return false;
    }
    try {
      const maybeNewCdp = (browser as unknown as {
        newBrowserCDPSession?: () => Promise<{ send(method: string): Promise<unknown>; detach(): Promise<void> }>;
      }).newBrowserCDPSession;
      if (typeof maybeNewCdp === 'function') {
        const cdp = await withTimeout(maybeNewCdp.call(browser), this.cdpLivenessTimeoutMs, 'CDP session open');
        try {
          await withTimeout(cdp.send('Browser.getVersion'), this.cdpLivenessTimeoutMs, 'CDP Browser.getVersion');
        } finally {
          void Promise.resolve()
            .then(() => cdp.detach())
            .catch(() => {});
        }
        return true;
      }
      const openPage = context.pages().find((p) => !p.isClosed());
      if (openPage) {
        await withTimeout(openPage.title(), this.cdpLivenessTimeoutMs, 'CDP page title probe');
      }
      return true;
    } catch (err) {
      this.logger.warn('CDP liveness probe failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private adoptExistingCdpPages(ctx: BrowserContext): void {
    const pages = ctx.pages().filter((p) => !p.isClosed());
    for (const p of pages) {
      if (this.sessions.size >= MAX_SESSIONS) break;
      if (p === this.standbyPage) continue;
      if ([...this.sessions.values()].some((s) => s.page === p)) continue;
      const url = p.url();
      if (isBlankOrInternalUrl(url)) continue;
      const rec = this.createSessionRecord(p);
      rec.requestedUrl = url;
    }
    if (!this.activeSessionId && this.sessions.size > 0) {
      if (this.lastActiveUrlBeforeDisconnect) {
        const matched = [...this.sessions.values()].find((s) =>
          urlsMatchForSession(s.page.url(), this.lastActiveUrlBeforeDisconnect!),
        );
        if (matched) {
          this.activeSessionId = matched.sessionId;
          return;
        }
      }
      this.activeSessionId = [...this.sessions.values()][0]!.sessionId;
    }
  }

  private async bringPageToFrontSafely(page: Page): Promise<void> {
    try {
      await page.bringToFront();
    } catch (err) {
      if (this.isCdpMode() && isCdpDisconnectError(err)) {
        throw err;
      }
    }
  }

  private async reconnectCdp(failedGen: number, reason: string): Promise<BrowserContext> {
    if (this.startingPromise) {
      return this.startingPromise;
    }
    if (this.connectionGen !== failedGen && this.context && this.browser && this.isBrowserConnected() && !this.cdpCheckNeeded) {
      return this.context;
    }
    this.resetCdpConnection(this.connectionGen, reason);
    return this.ensureContextStarted('reconnect');
  }

  private async withCdpRecovery<T>(
    opName: string,
    fn: (attempt: number) => Promise<T>,
    opts: { allowRetry?: () => boolean } = {},
  ): Promise<T> {
    if (!this.isCdpMode()) {
      return fn(0);
    }
    const genBefore = this.connectionGen;
    try {
      return await fn(0);
    } catch (err) {
      if (!isCdpDisconnectError(err)) {
        throw err;
      }
      if (opts.allowRetry && !opts.allowRetry()) {
        if (this.connectionGen === genBefore) {
          this.resetCdpConnection(genBefore, `${opName}-error-no-retry`);
        }
        throw err;
      }
      this.logger.warn('CDP operation failed with closed-target/disconnect error; reconnecting and retrying once', {
        op: opName,
        error: err instanceof Error ? err.message : String(err),
      });
      await this.reconnectCdp(genBefore, `${opName}-recovery`);
      return await fn(1);
    }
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

  private resolveSession(
    sessionId?: string | null,
    opts?: { allowDisconnectedRemap?: boolean },
  ): InternalSession | null {
    this.pruneClosedSessions();
    const trimmed = (sessionId ?? '').trim();
    if (trimmed) {
      const found = this.sessions.get(trimmed);
      if (found) {
        return found;
      }
      if (
        opts?.allowDisconnectedRemap !== false &&
        this.isCdpMode() &&
        this.disconnectedSessionUrls.has(trimmed)
      ) {
        const savedUrl = this.disconnectedSessionUrls.get(trimmed) || '';
        if (savedUrl) {
          const remapped = this.findSessionForUrl(savedUrl);
          if (remapped) return remapped;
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
      throw new SessionNotFoundError(trimmed);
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

  private async ensureContextStarted(reason: 'start' | 'reconnect' = 'start'): Promise<BrowserContext> {
    if (this.startingPromise) {
      return this.startingPromise;
    }
    this.pruneClosedSessions();
    if (this.isCdpMode()) {
      this.checkWallClockJump('request');
      if (this.context && this.browser && this.isBrowserConnected() && !this.cdpCheckNeeded) {
        return this.context;
      }
    } else if (this.context) {
      return this.context;
    }

    const startTask = (async (): Promise<BrowserContext> => {
      if (this.isCdpMode()) {
        if (this.context && this.browser) {
          if (!this.isBrowserConnected()) {
            this.logger.warn('Cached CDP browser is disconnected; reconnecting');
            this.resetCdpConnection(this.connectionGen, 'not-connected');
          } else if (this.cdpCheckNeeded) {
            const alive = await this.isCdpConnectionAlive(this.browser, this.context);
            if (alive && this.context && this.browser) {
              this.cdpCheckNeeded = false;
              this.logger.info('CDP liveness check passed; reusing existing connection');
              return this.context;
            }
            this.logger.warn('CDP liveness check failed; reconnecting');
            this.resetCdpConnection(this.connectionGen, 'liveness-failed');
          }
        }

        const isReconnect = this.cdpEverConnected || reason === 'reconnect';
        const safeUrl = validateCdpUrl(this.config.cdpUrl);
        if (isReconnect) {
          this.logger.info('Reconnecting to Chrome CDP', {
            browserMode: this.config.browserMode,
            cdpUrl: safeUrl,
            reason,
          });
        }
        try {
          if (this.config.browserMode === 'chrome-cdp') {
            const launch = await this.ensureNormalChromeCdpFn({
              cdpUrl: safeUrl,
              userDataDir: this.config.browserProfileDir,
              headless: this.config.headless,
              chromePath: this.config.chromePath || undefined,
              lowMemory: this.config.chromeLowMemory,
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
          const browser = await this.connectOverCDPFn(safeUrl);
          const contexts = browser.contexts();
          const context = contexts[0] ?? (await browser.newContext());
          const gen = ++this.connectionGen;
          this.browser = browser;
          this.context = context;
          this.started = true;
          this.cdpEverConnected = true;
          this.cdpCheckNeeded = false;
          this.attachCdpListeners(browser, context, gen);
          this.adoptExistingCdpPages(context);
          this.startWakeMonitor();
          if (isReconnect) {
            this.logger.info('Chrome CDP reconnected', {
              browserMode: this.config.browserMode,
              cdpUrl: safeUrl,
              adoptedSessions: this.sessions.size,
            });
          }
          return context;
        } catch (err) {
          if (isReconnect) {
            this.logger.warn('Chrome CDP reconnection failed', {
              browserMode: this.config.browserMode,
              cdpUrl: safeUrl,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          throw err;
        }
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
      try {
        title = await withTimeout(s.page.title(), DEFAULT_PAGE_TITLE_TIMEOUT_MS, 'page.title');
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        title = '';
      }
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
    if (this.isCdpMode() && !this.isBrowserConnected()) return false;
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

  getLastNavigationAt(): number | null {
    return this.lastNavigationAt;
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
    return this.withCdpRecovery('listSessions', async () => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
      this.pruneClosedSessions();
      const out: BrowserSessionSnapshot[] = [];
      for (const s of this.sessions.values()) {
        if (s.page.isClosed()) continue;
        out.push(await this.snapshotSession(s));
      }
      return out;
    });
  }

  async ensureStarted(): Promise<Page> {
    return this.withCdpRecovery('ensureStarted', async () => {
      const session = await this.ensureSession();
      return session.page;
    });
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
    return this.withCdpRecovery('openOrSwitchSession', async () => {
      const ctx = await this.ensureContextStarted();
      this.pruneClosedSessions();
      const shouldActivate = opts.activate !== false;

      if (!opts.forceNew) {
        const existing = this.findSessionForUrl(url);
        if (existing) {
          this.touchSession(existing);
          if (shouldActivate) {
            this.activeSessionId = existing.sessionId;
            await this.bringPageToFrontSafely(existing.page);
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
          await this.bringPageToFrontSafely(blankIdle.page);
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
        await this.bringPageToFrontSafely(created.page);
      }
      const navigationWarning = await this.navigateOpenedSession(created, url, previousActiveId, true);

      return {
        session: await this.snapshotSession(created),
        reused: false,
        evictedSessionId,
        navigationWarning,
      };
    });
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
      if (this.isCdpMode() && isCdpDisconnectError(err)) {
        throw err;
      }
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
    return this.withCdpRecovery('switchSession', async () => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
      const s = this.resolveSession(sessionId);
      if (!s) {
        throw new SessionNotFoundError(sessionId);
      }
      this.activeSessionId = s.sessionId;
      this.touchSession(s);
      await this.bringPageToFrontSafely(s.page);
      return this.snapshotSession(s);
    });
  }

  async closeSession(sessionId: string): Promise<CloseSessionResult> {
    return this.withCdpRecovery('closeSession', async () => {
      const s = this.resolveSession(sessionId, { allowDisconnectedRemap: false });
      if (!s) {
        throw new SessionNotFoundError(sessionId);
      }
      await this.closePageSafely(s);
      if (this.activeSessionId) {
        const next = this.sessions.get(this.activeSessionId);
        if (next && !next.page.isClosed()) {
          await this.bringPageToFrontSafely(next.page);
        }
      }
      return {
        closedSessionId: sessionId,
        activeSessionId: this.activeSessionId,
      };
    });
  }

  async getPageInfo(
    sessionId?: string | null,
  ): Promise<{ url: string; requestedUrl: string; title: string; browserReady: boolean; sessionId: string | null }> {
    return this.withCdpRecovery('getPageInfo', async () => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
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
        title = await withTimeout(s.page.title(), DEFAULT_PAGE_TITLE_TIMEOUT_MS, 'page.title');
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        title = '';
      }
      return {
        url: s.page.url(),
        requestedUrl: s.requestedUrl,
        title,
        browserReady: true,
        sessionId: s.sessionId,
      };
    });
  }

  private async performNavigate(
    session: InternalSession,
    url: string,
  ): Promise<{ url: string; title: string; sessionId: string }> {
    session.requestedUrl = url;
    await session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
    this.lastNavigationAt = this.clock.now();
    await session.page.waitForTimeout(300);
    let title = '';
    try {
      title = await withTimeout(session.page.title(), DEFAULT_PAGE_TITLE_TIMEOUT_MS, 'page.title');
    } catch (err) {
      if (this.isCdpMode() && isCdpDisconnectError(err)) {
        throw err;
      }
      title = '';
    }
    return { url: session.page.url(), title, sessionId: session.sessionId };
  }

  async navigate(
    url: string,
    sessionId?: string | null,
  ): Promise<{ url: string; title: string; sessionId: string }> {
    return this.withCdpRecovery('navigate', async () => {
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
    });
  }

  async screenshotPng(sessionId?: string | null): Promise<Buffer> {
    return this.withCdpRecovery('screenshotPng', async () => {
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
    });
  }

  private async resolveTargetFrame(
    page: Page,
    profile: SiteProfile,
    timeoutMs = DEFAULT_FRAME_RESOLVE_TIMEOUT_MS,
  ): Promise<Frame> {
    if (!profile.frame) return page.mainFrame();
    const deadline = Date.now() + Math.max(50, timeoutMs);
    const parts = profile.frame.split('>>').map((s) => s.trim()).filter(Boolean);
    let currentFrame: Frame = page.mainFrame();
    for (const selector of parts) {
      const remHandle = deadline - Date.now();
      if (remHandle <= 0) {
        throw new Error(`resolveTargetFrame timed out after ${timeoutMs}ms`);
      }
      const handle = await withTimeout(currentFrame.$(selector), remHandle, 'resolveTargetFrame query');
      if (!handle) {
        return page.mainFrame();
      }
      const remContent = deadline - Date.now();
      if (remContent <= 0) {
        throw new Error(`resolveTargetFrame timed out after ${timeoutMs}ms`);
      }
      const nested = await withTimeout(handle.contentFrame(), remContent, 'resolveTargetFrame contentFrame');
      if (!nested) {
        return page.mainFrame();
      }
      currentFrame = nested;
    }
    return currentFrame;
  }

  async isOnCloudflareChallenge(sessionId?: string | null): Promise<boolean> {
    return this.withCdpRecovery('isOnCloudflareChallenge', async () => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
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
    });
  }

  async scanAuth(
    profile: SiteProfile,
    sessionId?: string | null,
    opts?: { pauseOnCloudflareChallenge?: boolean; timeoutMs?: number },
  ): Promise<AuthState> {
    return this.withCdpRecovery('scanAuth', async () => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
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
        timeoutMs: opts?.timeoutMs,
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
    });
  }

  async submitAuth(
    values: Record<string, string>,
    action: 'submit' | 'click' = 'submit',
    clickSelector?: string,
    profile?: SiteProfile,
    sessionId?: string | null,
  ): Promise<{ filledCount: number; submitted: boolean; sessionId: string }> {
    return this.withCdpRecovery('submitAuth', async () => {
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
    });
  }

  async remoteClick(x: number, y: number, sessionId?: string | null): Promise<RemoteClickResult> {
    return this.withCdpRecovery('remoteClick', async () => {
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
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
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
    });
  }

  async pickElementAt(
    x: number,
    y: number,
    target: PickElementTarget,
    sessionId?: string | null,
    ignoreSelectors: string[] = [],
  ): Promise<PickElementResult> {
    return this.withCdpRecovery('pickElementAt', async () => {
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
    });
  }

  private safeFrameUrl(frame: Frame): string {
    return frame.isDetached() ? '' : frame.url();
  }

  private async resolveCandidateFrames(page: Page, profile?: SiteProfile): Promise<Frame[]> {
    let primary: Frame = page.mainFrame();
    if (profile) {
      try {
        primary = await this.resolveTargetFrame(page, profile, DEFAULT_FRAME_RESOLVE_TIMEOUT_MS);
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        primary = page.mainFrame();
      }
    }
    const frames: Frame[] = [primary];
    for (const f of page.frames()) {
      if (f !== primary && !f.isDetached()) {
        frames.push(f);
      }
    }
    return frames;
  }

  private async findFocusedElement(
    page: Page,
    profile?: SiteProfile,
  ): Promise<{ frame: Frame; info: InspectActiveElementResult } | null> {
    const inputSelectors = profile?.input ?? GENERIC_INPUT_FALLBACKS;
    const useShadow = profile?.shadow !== false;
    let currentFrame: Frame = page.mainFrame();
    for (let depth = 0; depth < 5; depth += 1) {
      if (currentFrame.isDetached()) return null;
      let info: InspectActiveElementResult;
      try {
        info = await withTimeout(
          currentFrame.evaluate(INSPECT_ACTIVE_ELEMENT_FN, {
            inputSelectors,
            useShadow,
          }),
          2000,
          'inspect active element',
        );
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        return null;
      }
      if (!info || typeof info !== 'object' || typeof info.hasActive !== 'boolean') {
        return null;
      }
      if (!info.isIframe) {
        return { frame: currentFrame, info };
      }

      let nextFrame: Frame | null = null;
      if (typeof currentFrame.evaluateHandle === 'function') {
        let handle: Awaited<ReturnType<Frame['evaluateHandle']>> | null = null;
        try {
          handle = await withTimeout(
            currentFrame.evaluateHandle(() => {
              let el: Element | null = document.activeElement;
              while (el && el.shadowRoot && el.shadowRoot.activeElement) {
                el = el.shadowRoot.activeElement;
              }
              return el;
            }),
            2000,
            'resolve active iframe handle',
          );
          const elHandle = handle.asElement();
          if (elHandle) {
            const contentFrame = await elHandle.contentFrame();
            if (contentFrame && !contentFrame.isDetached()) {
              nextFrame = contentFrame;
            }
          }
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
        } finally {
          if (handle) {
            void Promise.resolve()
              .then(() => handle!.dispose())
              .catch(() => {});
          }
        }
      }

      if (!nextFrame) {
        const pool =
          typeof currentFrame.childFrames === 'function'
            ? currentFrame.childFrames().filter((f) => !f.isDetached())
            : page.frames().filter((f) => f !== currentFrame && !f.isDetached());
        const iframeName = (info.iframeName || '').trim();
        const iframeSrc = (info.iframeSrc || '').trim();
        nextFrame =
          (iframeName
            ? pool.find((f) => (typeof f.name === 'function' ? f.name() : '') === iframeName)
            : null) ??
          (iframeSrc ? pool.find((f) => f.url().includes(iframeSrc)) : null) ??
          pool[0] ??
          null;
      }

      if (!nextFrame || nextFrame === currentFrame || nextFrame.isDetached()) {
        return { frame: currentFrame, info };
      }
      currentFrame = nextFrame;
    }
    return null;
  }

  private async typeTrustedChar(page: Page, ch: string): Promise<void> {
    if (typeof page.keyboard.type === 'function') {
      await page.keyboard.type(ch);
      return;
    }
    await page.keyboard.press(ch);
  }

  private async nudgeFocusedInputAfterFill(opts: {
    page: Page;
    frame: Frame;
    mode: 'active' | 'profile';
    inputSelectors: string[];
    useShadow: boolean;
    lengthBeforeNudge: number;
    expectedExactText?: string;
    signal?: AbortSignal;
    deadlineMs?: number;
  }): Promise<{
    nudged: boolean;
    method: string;
    valueLength: number | null;
    matchesExactText: boolean | null;
  }> {
    const {
      page,
      frame,
      mode,
      inputSelectors,
      useShadow,
      lengthBeforeNudge,
      expectedExactText,
      signal,
      deadlineMs,
    } = opts;

    const remainingMs = (cap: number): number => {
      if (deadlineMs === undefined) return cap;
      const rem = deadlineMs - Date.now();
      return rem > 0 ? Math.min(cap, rem) : 0;
    };

    const runCheck = async (extra: {
      expectedChar?: string;
      expectedLengthBefore?: number;
      expectedExactText?: string;
      restoreExactText?: boolean;
      refocusOnly?: boolean;
    }): Promise<CheckNudgeInputResult | null> => {
      const budget = remainingMs(1000);
      if (budget <= 0) return null;
      try {
        return await withTimeoutAndAbort(
          frame.evaluate(CHECK_NUDGE_INPUT_FN, {
            nudgeMode: mode,
            nudgeSelectors: inputSelectors,
            nudgeGenericSelectors: GENERIC_INPUT_FALLBACKS,
            useShadow,
            ...extra,
          }),
          budget,
          'checking input nudge',
          signal,
        );
      } catch (err) {
        if (err instanceof PromptCancelledError || signal?.aborted) {
          throw new PromptCancelledError();
        }
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        return null;
      }
    };

    const pressWithBounds = async (key: string): Promise<boolean> => {
      const budget = remainingMs(1000);
      if (budget <= 0) return false;
      try {
        await withTimeoutAndAbort(page.keyboard.press(key), budget, `pressing ${key} nudge key`, signal);
        return true;
      } catch (err) {
        if (err instanceof PromptCancelledError || signal?.aborted) {
          throw new PromptCancelledError();
        }
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        return false;
      }
    };

    if (!(await pressWithBounds('a'))) {
      return { nudged: false, method: 'skipped-deadline', valueLength: null, matchesExactText: null };
    }

    let check = await runCheck({
      expectedChar: 'a',
      expectedLengthBefore: lengthBeforeNudge,
    });
    if (!check || check.ok !== true) {
      return { nudged: true, method: 'keyboard-nudge:press', valueLength: null, matchesExactText: null };
    }

    if (!check.insertedExpectedChar && !check.atMaxLength) {
      await runCheck({ refocusOnly: true });
      if (await pressWithBounds('a')) {
        check = await runCheck({
          expectedChar: 'a',
          expectedLengthBefore: lengthBeforeNudge,
        });
      }
    }

    if (check?.insertedExpectedChar) {
      await pressWithBounds('Backspace');
      if (expectedExactText !== undefined) {
        const after = await runCheck({ expectedExactText, restoreExactText: true });
        if (after?.restored) {
          await pressWithBounds('ArrowRight');
        }
        return {
          nudged: true,
          method: after?.restored ? 'keyboard-nudge:a+Backspace+restore' : 'keyboard-nudge:a+Backspace',
          valueLength: after?.valueLength ?? null,
          matchesExactText: after?.matchesExactText ?? null,
        };
      }
      const after = await runCheck({});
      return {
        nudged: true,
        method: 'keyboard-nudge:a+Backspace',
        valueLength: after?.valueLength ?? null,
        matchesExactText: null,
      };
    }

    if (expectedExactText !== undefined) {
      const after = await runCheck({ expectedExactText, restoreExactText: true });
      return {
        nudged: true,
        method: check?.atMaxLength ? 'keyboard-nudge:a-at-maxlength' : 'keyboard-nudge:a-only',
        valueLength: after?.valueLength ?? check?.valueLength ?? null,
        matchesExactText: after?.matchesExactText ?? check?.matchesExactText ?? null,
      };
    }

    return {
      nudged: true,
      method: check?.atMaxLength ? 'keyboard-nudge:a-at-maxlength' : 'keyboard-nudge:a-only',
      valueLength: check?.valueLength ?? null,
      matchesExactText: check?.matchesExactText ?? null,
    };
  }

  private async submitRemoteInputInFrame(
    page: Page,
    frame: Frame,
    profile: SiteProfile | undefined,
    beforeInputLength: number,
    beforeUserMsgCount: number,
  ): Promise<{
    submitMethod: string;
    verified: boolean;
    readBackLength: number | null;
    userMsgCountAfter: number | null;
  }> {
    const useShadow = profile?.shadow !== false;
    const inputSelectors = profile?.input ?? GENERIC_INPUT_FALLBACKS;
    const submitSelectors = profile?.submit ?? [];
    const submitKey = profile?.submitKey || 'Enter';
    const submitWaitMs =
      typeof profile?.submitWaitMs === 'number' && Number.isFinite(profile.submitWaitMs) && profile.submitWaitMs > 0
        ? Math.min(profile.submitWaitMs, 5000)
        : 0;

    const checkEffectOnce = async (): Promise<CheckSubmitEffectResult | null> => {
      try {
        return await withTimeout(
          frame.evaluate(CHECK_SUBMIT_EFFECT_FN, {
            inputSelectors,
            genericInputSelectors: GENERIC_INPUT_FALLBACKS,
            useShadow,
          }),
          1000,
          'checking remote submit effect',
        );
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        return null;
      }
    };

    const focusInnerAndPressKey = async (key: string): Promise<void> => {
      try {
        await withTimeout(
          frame.evaluate(FOCUS_INPUT_FN, {
            focusSelectors: inputSelectors,
            genericFocusSelectors: GENERIC_INPUT_FALLBACKS,
            useShadow,
          }),
          1000,
          'focusing remote input',
        );
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
      }
      await page.keyboard.press(key);
    };

    let clicked: { ok: boolean; selector?: string; matchedTag?: string; method?: string; disabled?: boolean } = {
      ok: false,
    };
    if (submitSelectors.length > 0) {
      clicked = await frame.evaluate(CLICK_SUBMIT_FN, {
        selectors: submitSelectors,
        useShadow,
      });
      if (!clicked.ok && clicked.disabled) {
        await this.nudgeFocusedInputAfterFill({
          page,
          frame,
          mode: 'profile',
          inputSelectors,
          useShadow,
          lengthBeforeNudge: beforeInputLength,
        });
        clicked = await frame.evaluate(CLICK_SUBMIT_FN, {
          selectors: submitSelectors,
          useShadow,
        });
      }
      const effectiveSubmitWaitMs = clicked.disabled
        ? Math.max(submitWaitMs, DEFAULT_DISABLED_SUBMIT_WAIT_MS)
        : submitWaitMs;
      if (!clicked.ok && effectiveSubmitWaitMs > 0) {
        const submitDeadline = Date.now() + effectiveSubmitWaitMs;
        while (!clicked.ok && Date.now() < submitDeadline) {
          await sleep(Math.min(50, Math.max(10, submitDeadline - Date.now())));
          clicked = await frame.evaluate(CLICK_SUBMIT_FN, {
            selectors: submitSelectors,
            useShadow,
          });
        }
      }
    }

    if (clicked.ok) {
      let verified = false;
      let lastEffect: CheckSubmitEffectResult | null = null;
      for (const waitMs of [120, 250, 250]) {
        await sleep(waitMs);
        lastEffect = await checkEffectOnce();
        if (
          lastEffect &&
          (lastEffect.inputLength < beforeInputLength ||
            lastEffect.userMessageCount > beforeUserMsgCount ||
            lastEffect.mutationSeq > 0)
        ) {
          verified = true;
          break;
        }
      }
      if (verified) {
        return {
          submitMethod: `button:${clicked.selector || 'unknown'} (${clicked.method || 'click'})`,
          verified: true,
          readBackLength: lastEffect?.inputLength ?? null,
          userMsgCountAfter: lastEffect?.userMessageCount ?? null,
        };
      }
      this.logger.warn('Remote submit button click showed no effect; falling back to keyboard submit', {
        profile: profile?.name ?? 'none',
        selector: clicked.selector,
        submitKey,
      });
      await focusInnerAndPressKey(submitKey);
      let retryVerified = false;
      let retryEffect: CheckSubmitEffectResult | null = null;
      for (const waitMs of [120, 250, 250]) {
        await sleep(waitMs);
        retryEffect = await checkEffectOnce();
        if (
          retryEffect &&
          (retryEffect.inputLength < beforeInputLength || retryEffect.userMessageCount > beforeUserMsgCount)
        ) {
          retryVerified = true;
          break;
        }
      }
      return {
        submitMethod: `keyboard-fallback:${submitKey}`,
        verified: retryVerified,
        readBackLength: retryEffect?.inputLength ?? null,
        userMsgCountAfter: retryEffect?.userMessageCount ?? null,
      };
    }

    const preEnterEffect = await checkEffectOnce();
    if (
      preEnterEffect &&
      (preEnterEffect.inputLength < beforeInputLength || preEnterEffect.userMessageCount > beforeUserMsgCount)
    ) {
      return {
        submitMethod: 'already-submitted',
        verified: true,
        readBackLength: preEnterEffect.inputLength,
        userMsgCountAfter: preEnterEffect.userMessageCount,
      };
    }

    await focusInnerAndPressKey(submitKey);
    await sleep(100);
    const afterEffect = await checkEffectOnce();
    const verified = Boolean(
      afterEffect &&
        (afterEffect.inputLength < beforeInputLength || afterEffect.userMessageCount > beforeUserMsgCount),
    );
    return {
      submitMethod: `keyboard:${submitKey}`,
      verified,
      readBackLength: afterEffect?.inputLength ?? null,
      userMsgCountAfter: afterEffect?.userMessageCount ?? null,
    };
  }

  async remoteType(
    text: string,
    sessionId?: string | null,
    profile?: SiteProfile,
  ): Promise<{ ok: true; sessionId: string }> {
    return this.withCdpRecovery('remoteType', async () => {
      const session = await this.ensureSession(sessionId);
      this.touchSession(session);
      const localText = String(text ?? '');
      if (localText.length === 0) {
        return { ok: true, sessionId: session.sessionId };
      }

      const inputSelectors = profile?.input ?? GENERIC_INPUT_FALLBACKS;
      const useShadow = profile?.shadow !== false;
      const focused = await this.findFocusedElement(session.page, profile);
      const focusedTag = focused?.info.activeTag || 'none';
      const focusedFrameUrl = focused ? this.safeFrameUrl(focused.frame) : '';
      const lastChar = localText.slice(-1);
      const canTypeLastChar = SAFE_ASCII_TYPE_CHAR_RE.test(lastChar);

      // Branch 1: Ordinary light-DOM editable focused
      if (
        focused &&
        focused.info.isDirectlyEditable &&
        !focused.info.inShadow &&
        !focused.info.hasInnerEditable
      ) {
        const beforeLen = focused.info.valueLength;
        let method = 'keyboard-insertText';
        if (canTypeLastChar) {
          if (localText.length > 1) {
            await session.page.keyboard.insertText(localText.slice(0, -1));
            method = 'keyboard-insertText+type';
          } else {
            method = 'keyboard-type';
          }
          await this.typeTrustedChar(session.page, lastChar);
        } else {
          await session.page.keyboard.insertText(localText);
        }
        let readBackLength: number | null = null;
        try {
          const after = await withTimeout(
            focused.frame.evaluate(INSPECT_ACTIVE_ELEMENT_FN, { inputSelectors, useShadow }),
            1000,
            'read back remote type',
          );
          if (after && typeof after.valueLength === 'number') {
            readBackLength = after.valueLength;
            if (focused.frame !== session.page.mainFrame() && after.valueLength === beforeLen) {
              const fb = await focused.frame.evaluate(REMOTE_INSERT_TEXT_FN, {
                mode: 'active' as const,
                selectors: inputSelectors,
                genericSelectors: GENERIC_INPUT_FALLBACKS,
                text: localText,
                useShadow,
              });
              if (fb.ok) {
                const nudgeRes = await this.nudgeFocusedInputAfterFill({
                  page: session.page,
                  frame: focused.frame,
                  mode: 'active',
                  inputSelectors,
                  useShadow,
                  lengthBeforeNudge: fb.valueLength ?? beforeLen + localText.length,
                });
                readBackLength = nudgeRes.valueLength ?? fb.valueLength ?? readBackLength;
                method = `dom-fallback:${fb.mode || 'editable'}+${nudgeRes.method}`;
              }
            } else if (!canTypeLastChar && after.valueLength > beforeLen) {
              const nudgeRes = await this.nudgeFocusedInputAfterFill({
                page: session.page,
                frame: focused.frame,
                mode: 'active',
                inputSelectors,
                useShadow,
                lengthBeforeNudge: after.valueLength,
              });
              readBackLength = nudgeRes.valueLength ?? readBackLength;
              method = `${method}+${nudgeRes.method}`;
            }
          }
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
        }
        this.logger.debug('Remote type completed', {
          endpoint: '/api/remote/type',
          sessionId: session.sessionId,
          focusedTag,
          focusedFrameUrl,
          retargetedTag: focusedTag,
          inShadow: false,
          textLength: localText.length,
          readBackLength,
          method,
        });
        return { ok: true, sessionId: session.sessionId };
      }

      // Branch 2: Shadow-DOM editable, custom-element host with inner editable, or non-editable inside profile input
      if (
        focused &&
        ((focused.info.inShadow && focused.info.isDirectlyEditable) ||
          focused.info.hasInnerEditable ||
          focused.info.isProfileInput)
      ) {
        const res = await focused.frame.evaluate(REMOTE_INSERT_TEXT_FN, {
          mode: 'active' as const,
          selectors: inputSelectors,
          genericSelectors: GENERIC_INPUT_FALLBACKS,
          text: localText,
          useShadow,
        });
        if (res.ok) {
          const nudgeRes = await this.nudgeFocusedInputAfterFill({
            page: session.page,
            frame: focused.frame,
            mode: 'active',
            inputSelectors,
            useShadow,
            lengthBeforeNudge: res.valueLength ?? localText.length,
          });
          this.logger.debug('Remote type completed', {
            endpoint: '/api/remote/type',
            sessionId: session.sessionId,
            focusedTag,
            focusedFrameUrl,
            retargetedTag: res.innerTag || '',
            inShadow: Boolean(res.inShadow),
            textLength: localText.length,
            readBackLength: nudgeRes.valueLength ?? res.valueLength ?? null,
            method: `retarget-active:${res.mode || 'editable'}+${nudgeRes.method}`,
          });
          return { ok: true, sessionId: session.sessionId };
        }
      }

      // Branch 3: Nothing editable focused -> resolve profile input across candidate frames
      const candidateFrames = await this.resolveCandidateFrames(session.page, profile);
      for (const cand of candidateFrames) {
        let probe;
        try {
          probe = await withTimeout(
            cand.evaluate(REMOTE_INSERT_TEXT_FN, {
              mode: 'profile' as const,
              selectors: inputSelectors,
              genericSelectors: GENERIC_INPUT_FALLBACKS,
              text: localText,
              useShadow,
              focusOnly: true,
            }),
            2000,
            'probe remote input',
          );
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
          continue;
        }
        if (!probe.ok) continue;

        const targetFrameUrl = this.safeFrameUrl(cand);
        if (probe.inShadow || probe.matchedTag !== probe.innerTag) {
          const inserted = await cand.evaluate(REMOTE_INSERT_TEXT_FN, {
            mode: 'profile' as const,
            selectors: inputSelectors,
            genericSelectors: GENERIC_INPUT_FALLBACKS,
            text: localText,
            useShadow,
            focusOnly: false,
          });
          const nudgeRes = await this.nudgeFocusedInputAfterFill({
            page: session.page,
            frame: cand,
            mode: 'profile',
            inputSelectors,
            useShadow,
            lengthBeforeNudge: inserted.valueLength ?? localText.length,
          });
          this.logger.debug('Remote type completed', {
            endpoint: '/api/remote/type',
            sessionId: session.sessionId,
            focusedTag,
            focusedFrameUrl,
            targetFrameUrl,
            retargetedTag: inserted.innerTag || probe.innerTag || '',
            inShadow: Boolean(inserted.inShadow ?? probe.inShadow),
            textLength: localText.length,
            readBackLength: nudgeRes.valueLength ?? inserted.valueLength ?? null,
            method: `retarget-profile:${inserted.mode || probe.mode || 'editable'}+${nudgeRes.method}`,
          });
          return { ok: true, sessionId: session.sessionId };
        }

        let method = 'focus-profile+keyboard-insertText';
        if (canTypeLastChar) {
          if (localText.length > 1) {
            await session.page.keyboard.insertText(localText.slice(0, -1));
            method = 'focus-profile+keyboard-insertText+type';
          } else {
            method = 'focus-profile+keyboard-type';
          }
          await this.typeTrustedChar(session.page, lastChar);
        } else {
          await session.page.keyboard.insertText(localText);
        }
        let readBackLength: number | null = null;
        try {
          const after = await withTimeout(
            cand.evaluate(INSPECT_ACTIVE_ELEMENT_FN, { inputSelectors, useShadow }),
            1000,
            'read back remote type',
          );
          if (after && typeof after.valueLength === 'number') {
            readBackLength = after.valueLength;
            if (after.valueLength === probe.previousLength) {
              const fb = await cand.evaluate(REMOTE_INSERT_TEXT_FN, {
                mode: 'profile' as const,
                selectors: inputSelectors,
                genericSelectors: GENERIC_INPUT_FALLBACKS,
                text: localText,
                useShadow,
                focusOnly: false,
              });
              if (fb.ok) {
                const nudgeRes = await this.nudgeFocusedInputAfterFill({
                  page: session.page,
                  frame: cand,
                  mode: 'profile',
                  inputSelectors,
                  useShadow,
                  lengthBeforeNudge: fb.valueLength ?? localText.length,
                });
                readBackLength = nudgeRes.valueLength ?? fb.valueLength ?? readBackLength;
                method = `retarget-profile-fallback:${fb.mode || 'editable'}+${nudgeRes.method}`;
              }
            } else if (!canTypeLastChar && after.valueLength > (probe.previousLength ?? 0)) {
              const nudgeRes = await this.nudgeFocusedInputAfterFill({
                page: session.page,
                frame: cand,
                mode: 'profile',
                inputSelectors,
                useShadow,
                lengthBeforeNudge: after.valueLength,
              });
              readBackLength = nudgeRes.valueLength ?? readBackLength;
              method = `${method}+${nudgeRes.method}`;
            }
          }
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
        }
        this.logger.debug('Remote type completed', {
          endpoint: '/api/remote/type',
          sessionId: session.sessionId,
          focusedTag,
          focusedFrameUrl,
          targetFrameUrl,
          retargetedTag: probe.innerTag || '',
          inShadow: Boolean(probe.inShadow),
          textLength: localText.length,
          readBackLength,
          method,
        });
        return { ok: true, sessionId: session.sessionId };
      }

      await session.page.keyboard.insertText(localText);
      this.logger.debug('Remote type completed', {
        endpoint: '/api/remote/type',
        sessionId: session.sessionId,
        focusedTag,
        focusedFrameUrl,
        retargetedTag: '',
        inShadow: false,
        textLength: localText.length,
        readBackLength: null,
        method: 'keyboard-insertText-fallback',
      });
      return { ok: true, sessionId: session.sessionId };
    });
  }

  async remoteKey(
    key: string,
    sessionId?: string | null,
    profile?: SiteProfile,
  ): Promise<{ ok: true; sessionId: string; key: string }> {
    const normalized = String(key ?? '').trim();
    if (!ALLOWED_REMOTE_KEYS.has(normalized)) {
      throw new Error(`Unsupported remote key: ${normalized}`);
    }
    return this.withCdpRecovery('remoteKey', async () => {
      const session = await this.ensureSession(sessionId);
      this.touchSession(session);
      const inputSelectors = profile?.input ?? GENERIC_INPUT_FALLBACKS;
      const useShadow = profile?.shadow !== false;
      const submitKey = profile?.submitKey || 'Enter';
      const isSubmitKey = normalized === 'Enter' || normalized === submitKey;
      const focused = await this.findFocusedElement(session.page, profile);
      const focusedTag = focused?.info.activeTag || 'none';
      const focusedFrameUrl = focused ? this.safeFrameUrl(focused.frame) : '';

      if (!isSubmitKey) {
        let retargetedTag = focused?.info.activeTag || '';
        if (focused && !focused.info.isDirectlyEditable && focused.info.hasInnerEditable) {
          try {
            const focusedRes = await focused.frame.evaluate(REMOTE_INSERT_TEXT_FN, {
              mode: 'active' as const,
              selectors: inputSelectors,
              genericSelectors: GENERIC_INPUT_FALLBACKS,
              text: '',
              useShadow,
              focusOnly: true,
            });
            if (focusedRes.ok && focusedRes.innerTag) {
              retargetedTag = focusedRes.innerTag;
            }
          } catch (err) {
            if (this.isCdpMode() && isCdpDisconnectError(err)) {
              throw err;
            }
          }
        }
        await session.page.keyboard.press(normalized);
        this.logger.debug('Remote key completed', {
          endpoint: '/api/remote/key',
          sessionId: session.sessionId,
          key: normalized,
          focusedTag,
          focusedFrameUrl,
          retargetedTag,
          submitMethod: `keyboard:${normalized}`,
        });
        return { ok: true, sessionId: session.sessionId, key: normalized };
      }

      // Subcase A: Ordinary light-DOM editable focused
      if (
        focused &&
        focused.info.isDirectlyEditable &&
        !focused.info.inShadow &&
        !focused.info.hasInnerEditable
      ) {
        await session.page.keyboard.press(normalized);
        let readBackLength: number | null = null;
        try {
          const after = await withTimeout(
            focused.frame.evaluate(INSPECT_ACTIVE_ELEMENT_FN, { inputSelectors, useShadow }),
            1000,
            'read back remote key',
          );
          if (after && typeof after.valueLength === 'number') {
            readBackLength = after.valueLength;
          }
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
        }
        this.logger.debug('Remote key completed', {
          endpoint: '/api/remote/key',
          sessionId: session.sessionId,
          key: normalized,
          focusedTag,
          focusedFrameUrl,
          retargetedTag: focusedTag,
          readBackLength,
          submitMethod: `keyboard:${normalized}`,
        });
        return { ok: true, sessionId: session.sessionId, key: normalized };
      }

      // Subcase B: Shadow-DOM editable, custom-element host with inner editable, or inside profile input
      if (
        focused &&
        ((focused.info.inShadow && focused.info.isDirectlyEditable) ||
          focused.info.hasInnerEditable ||
          focused.info.isProfileInput)
      ) {
        let effect: CheckSubmitEffectResult | null = null;
        try {
          effect = await withTimeout(
            focused.frame.evaluate(CHECK_SUBMIT_EFFECT_FN, {
              inputSelectors,
              genericInputSelectors: GENERIC_INPUT_FALLBACKS,
              useShadow,
            }),
            1000,
            'check remote submit input',
          );
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
        }
        const beforeLen = Math.max(focused.info.valueLength, effect?.inputLength ?? 0);
        if (beforeLen > 0) {
          const sub = await this.submitRemoteInputInFrame(
            session.page,
            focused.frame,
            profile,
            beforeLen,
            effect?.userMessageCount ?? 0,
          );
          this.logger.debug('Remote key completed', {
            endpoint: '/api/remote/key',
            sessionId: session.sessionId,
            key: normalized,
            focusedTag,
            focusedFrameUrl,
            retargetedTag: focused.info.innerTag || effect?.innerTag || '',
            readBackLength: sub.readBackLength,
            submitMethod: sub.submitMethod,
            verified: sub.verified,
          });
          return { ok: true, sessionId: session.sessionId, key: normalized };
        }
        let retargetedTag = focused.info.innerTag || '';
        if (!focused.info.isDirectlyEditable && focused.info.hasInnerEditable) {
          try {
            const focusedRes = await focused.frame.evaluate(REMOTE_INSERT_TEXT_FN, {
              mode: 'active' as const,
              selectors: inputSelectors,
              genericSelectors: GENERIC_INPUT_FALLBACKS,
              text: '',
              useShadow,
              focusOnly: true,
            });
            if (focusedRes.ok && focusedRes.innerTag) {
              retargetedTag = focusedRes.innerTag;
            }
          } catch (err) {
            if (this.isCdpMode() && isCdpDisconnectError(err)) {
              throw err;
            }
          }
        }
        await session.page.keyboard.press(normalized);
        this.logger.debug('Remote key completed', {
          endpoint: '/api/remote/key',
          sessionId: session.sessionId,
          key: normalized,
          focusedTag,
          focusedFrameUrl,
          retargetedTag,
          readBackLength: 0,
          submitMethod: `keyboard:${normalized}`,
        });
        return { ok: true, sessionId: session.sessionId, key: normalized };
      }

      // Subcase C: Nothing editable focused -> look for non-empty input across candidate frames
      const candidateFrames = await this.resolveCandidateFrames(session.page, profile);
      let foundEffect: CheckSubmitEffectResult | null = null;
      for (const cand of candidateFrames) {
        let effect: CheckSubmitEffectResult | null = null;
        try {
          effect = await withTimeout(
            cand.evaluate(CHECK_SUBMIT_EFFECT_FN, {
              inputSelectors,
              genericInputSelectors: GENERIC_INPUT_FALLBACKS,
              useShadow,
            }),
            1500,
            'check remote submit input',
          );
        } catch (err) {
          if (this.isCdpMode() && isCdpDisconnectError(err)) {
            throw err;
          }
          continue;
        }
        if (effect && effect.inputFound && !foundEffect) {
          foundEffect = effect;
        }
        if (effect && effect.inputFound && effect.inputLength > 0) {
          const targetFrameUrl = this.safeFrameUrl(cand);
          const sub = await this.submitRemoteInputInFrame(
            session.page,
            cand,
            profile,
            effect.inputLength,
            effect.userMessageCount,
          );
          this.logger.debug('Remote key completed', {
            endpoint: '/api/remote/key',
            sessionId: session.sessionId,
            key: normalized,
            focusedTag,
            focusedFrameUrl,
            targetFrameUrl,
            retargetedTag: effect.innerTag || '',
            readBackLength: sub.readBackLength,
            submitMethod: sub.submitMethod,
            verified: sub.verified,
          });
          return { ok: true, sessionId: session.sessionId, key: normalized };
        }
      }

      await session.page.keyboard.press(normalized);
      this.logger.debug('Remote key completed', {
        endpoint: '/api/remote/key',
        sessionId: session.sessionId,
        key: normalized,
        focusedTag,
        focusedFrameUrl,
        retargetedTag: '',
        readBackLength: foundEffect?.inputLength ?? null,
        submitMethod: `keyboard:${normalized}`,
      });
      return { ok: true, sessionId: session.sessionId, key: normalized };
    });
  }

  async remoteScroll(
    deltaY: number,
    deltaX = 0,
    sessionId?: string | null,
  ): Promise<{ ok: true; sessionId: string; deltaX: number; deltaY: number }> {
    return this.withCdpRecovery('remoteScroll', async () => {
      const session = await this.ensureSession(sessionId);
      this.touchSession(session);
      const clampedY = Math.max(-4000, Math.min(4000, Math.round(Number.isFinite(deltaY) ? deltaY : 0)));
      const clampedX = Math.max(-4000, Math.min(4000, Math.round(Number.isFinite(deltaX) ? deltaX : 0)));
      const viewport = await resolveViewport(session.page);
      await session.page.mouse.move(Math.floor(viewport.width / 2), Math.floor(viewport.height / 2));
      await session.page.mouse.wheel(clampedX, clampedY);
      return { ok: true, sessionId: session.sessionId, deltaX: clampedX, deltaY: clampedY };
    });
  }

  private async readChatVerificationState(
    page: Page,
    frame: Frame,
    profile: SiteProfile,
    timeoutMs = 2000,
  ): Promise<NewChatVerificationState> {
    const fallback: NewChatVerificationState = {
      url: page.isClosed() ? '' : page.url(),
      specificCount: 0,
      totalCount: 0,
      lastText: '',
      textLength: 0,
      allTexts: [],
      inputFound: false,
      inputEmpty: true,
    };
    try {
      const state: ChatStateSnapshot = await withTimeout(
        frame.evaluate(CHAT_STATE_FN, {
          responseSelectors: profile.response,
          inputSelectors: profile.input,
          genericInputSelectors: GENERIC_INPUT_FALLBACKS,
          ignoreSelectors: profile.ignore,
          waitingSelectors: profile.waitingSelectors ?? [],
          useShadow: profile.shadow !== false,
        }),
        Math.max(100, timeoutMs),
        'chat state check',
      );
      return {
        url: page.isClosed() ? '' : page.url(),
        specificCount: state.specificCount,
        totalCount: state.totalCount,
        lastText: state.lastText,
        textLength: state.textLength,
        allTexts: state.allTexts,
        inputFound: state.inputFound,
        inputEmpty: state.inputEmpty,
      };
    } catch (err) {
      if (this.isCdpMode() && isCdpDisconnectError(err)) {
        throw err;
      }
      return fallback;
    }
  }

  private async pollFreshConversation(
    page: Page,
    profile: SiteProfile,
    before: NewChatVerificationState,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(200, timeoutMs);
    while (true) {
      let frame: Frame = page.mainFrame();
      try {
        frame = await this.resolveTargetFrame(page, profile, Math.min(2000, Math.max(100, deadline - Date.now())));
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        frame = page.mainFrame();
      }
      const after = await this.readChatVerificationState(
        page,
        frame,
        profile,
        Math.min(1500, Math.max(100, deadline - Date.now())),
      );
      if (isFreshConversationVerified(before, after)) {
        return true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      await sleep(Math.min(200, remaining));
    }
  }

  private resolveNewChatFallbackUrl(profile: SiteProfile, session: InternalSession): string | null {
    if (profile.startUrl && /^https?:\/\//i.test(profile.startUrl)) {
      return profile.startUrl;
    }
    const requested = (session.requestedUrl || '').trim();
    const current = session.page.isClosed() ? '' : session.page.url();
    if (
      requested &&
      /^https?:\/\//i.test(requested) &&
      !isBlankOrInternalUrl(requested) &&
      normalizedUrlPathAndSearch(requested) !== normalizedUrlPathAndSearch(current)
    ) {
      return requested;
    }
    return null;
  }

  async newChat(profile: SiteProfile, sessionId?: string | null): Promise<NewChatResult> {
    return this.withCdpRecovery('newChat', async () => {
      const session = await this.ensureSession(sessionId);
      this.touchSession(session);
      const page = session.page;
      let frame: Frame = page.mainFrame();
      try {
        frame = await this.resolveTargetFrame(page, profile, DEFAULT_FRAME_RESOLVE_TIMEOUT_MS);
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        frame = page.mainFrame();
      }

      const beforeState = await this.readChatVerificationState(page, frame, profile, 2000);

      let selectorMatched = false;
      if (profile.newChat) {
        if (/^https?:\/\//i.test(profile.newChat)) {
          await page.goto(profile.newChat, { waitUntil: 'domcontentloaded', timeout: 30000 });
          this.lastNavigationAt = this.clock.now();
          const verified = await this.pollFreshConversation(page, profile, beforeState, this.newChatVerifyTimeoutMs);
          const warning = verified ? null : 'Could not verify a fresh conversation after navigating to new chat URL';
          this.logger.info('New chat URL navigation completed', {
            profile: profile.name,
            method: 'url',
            verified,
            selectorMatched: true,
            sessionId: session.sessionId,
          });
          return { sessionId: session.sessionId, verified, method: 'url', selectorMatched: true, warning };
        }
        const selectors = profile.newChat.split(',').map((s) => s.trim()).filter(Boolean);
        let clicked: { ok: boolean; selector?: string; matchedTag?: string; method?: string } = { ok: false };
        const candidateFrames: Frame[] = [frame];
        if (page.mainFrame() !== frame && !page.mainFrame().isDetached()) {
          candidateFrames.push(page.mainFrame());
        }
        for (const f of page.frames()) {
          if (f !== frame && f !== page.mainFrame() && !f.isDetached()) {
            candidateFrames.push(f);
          }
        }
        for (const cand of candidateFrames) {
          try {
            const res = await withTimeout(
              cand.evaluate(CLICK_SUBMIT_FN, {
                selectors,
                useShadow: profile.shadow !== false,
              }),
              3000,
              'newChat click',
            );
            if (res.ok) {
              clicked = res;
              break;
            }
          } catch (err) {
            if (this.isCdpMode() && isCdpDisconnectError(err)) {
              throw err;
            }
          }
        }
        selectorMatched = clicked.ok;
        if (clicked.ok) {
          const verified = await this.pollFreshConversation(page, profile, beforeState, this.newChatVerifyTimeoutMs);
          if (verified) {
            this.logger.info('New chat started and verified', {
              profile: profile.name,
              method: 'click',
              verified: true,
              selectorMatched: true,
              selector: clicked.selector,
              clickMethod: clicked.method,
              sessionId: session.sessionId,
            });
            return { sessionId: session.sessionId, verified: true, method: 'click', selectorMatched: true, warning: null };
          }
          this.logger.warn('New chat click did not verify a fresh conversation; falling back', {
            profile: profile.name,
            selector: clicked.selector,
            sessionId: session.sessionId,
          });
        } else {
          this.logger.warn('New chat selector matched no control; falling back', {
            profile: profile.name,
            sessionId: session.sessionId,
          });
        }
      }

      const fallbackUrl = this.resolveNewChatFallbackUrl(profile, session);
      let method: 'fallback-goto' | 'fallback-reload';
      if (fallbackUrl) {
        await page.goto(fallbackUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        this.lastNavigationAt = this.clock.now();
        method = 'fallback-goto';
      } else {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
        this.lastNavigationAt = this.clock.now();
        method = 'fallback-reload';
      }
      const verified = await this.pollFreshConversation(page, profile, beforeState, this.newChatVerifyTimeoutMs);
      const warning = verified
        ? null
        : !selectorMatched
          ? 'New chat control not found and fallback did not reset the conversation'
          : 'Could not verify a fresh conversation after new chat';
      this.logger.info('New chat fallback completed', {
        profile: profile.name,
        method,
        verified,
        selectorMatched,
        warning,
        sessionId: session.sessionId,
      });
      return { sessionId: session.sessionId, verified, method, selectorMatched, warning };
    });
  }

  async keepAlivePing(
    profile: SiteProfile,
    timeoutMs = 8000,
    sessionId?: string | null,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.withCdpRecovery('keepAlivePing', async (attempt) => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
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
          } catch (err) {
            if (this.isCdpMode() && isCdpDisconnectError(err)) {
              throw err;
            }
            // Cross-origin, detached, or inaccessible iframe; ignore safely
          }
        }
        return { ok: true };
      } catch (err) {
        if (this.isCdpMode() && isCdpDisconnectError(err) && attempt === 0) {
          throw err;
        }
        return { ok: false, error: sanitizeKeepAliveError(err) };
      }
    });
  }

  async keepAliveReload(timeoutMs = 30000, sessionId?: string | null): Promise<void> {
    return this.withCdpRecovery('keepAliveReload', async () => {
      if (this.isCdpMode() && (this.cdpEverConnected || this.context !== null)) {
        await this.ensureContextStarted();
      }
      const session = this.resolveSession(sessionId);
      if (!session || session.page.isClosed()) {
        throw new Error('Browser not ready');
      }
      await session.page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
      this.lastNavigationAt = this.clock.now();
    });
  }

  /**
   * Cheap read-only readiness check with NO screenshot, navigation, reload, focus, or typing.
   * Mirrors the auth + prompt-input detection used by sendPromptAndWait.
   */
  async checkPageReadiness(
    profile: SiteProfile,
    sessionId?: string | null,
  ): Promise<{
    checked: boolean;
    ready: boolean;
    reason: string;
    url: string;
    sessionId: string | null;
    authKind: AuthState['kind'];
  }> {
    if (!this.isRunning(sessionId)) {
      return {
        checked: false,
        ready: false,
        reason: 'browser-not-running',
        url: '',
        sessionId: null,
        authKind: null,
      };
    }
    let session: InternalSession | null;
    try {
      session = this.resolveSession(sessionId);
    } catch {
      session = null;
    }
    if (!session || session.page.isClosed()) {
      return {
        checked: false,
        ready: false,
        reason: 'no-active-session',
        url: '',
        sessionId: null,
        authKind: null,
      };
    }
    const page = session.page;
    const url = page.url();
    if (isBlankOrInternalUrl(url)) {
      return {
        checked: false,
        ready: false,
        reason: 'blank-page',
        url,
        sessionId: session.sessionId,
        authKind: null,
      };
    }
    try {
      if (await withTimeout(isPageOnCloudflareChallenge(page), 3000, 'readiness cloudflare check')) {
        return {
          checked: true,
          ready: false,
          reason: 'cloudflare_challenge',
          url,
          sessionId: session.sessionId,
          authKind: 'captcha',
        };
      }
      const authOutcome = await scanPageAuth(page, profile, {
        pauseOnCloudflareChallenge: false,
        timeoutMs: 4000,
      });
      if (authOutcome.authState.required) {
        return {
          checked: true,
          ready: false,
          reason: authOutcome.authState.kind === 'captcha' ? 'captcha_required' : 'login_required',
          url,
          sessionId: session.sessionId,
          authKind: authOutcome.authState.kind,
        };
      }
      const useShadow = profile.shadow !== false;
      const deadline = Date.now() + 4000;
      const primaryFrame = await this.resolveTargetFrame(
        page,
        profile,
        Math.max(100, Math.min(2000, deadline - Date.now())),
      );
      let found = false;
      let lastReason = 'No visible input element found';
      try {
        const res = await withTimeout(
          primaryFrame.evaluate(PROBE_INPUT_READY_FN, {
            selectors: profile.input,
            genericSelectors: GENERIC_INPUT_FALLBACKS,
            useShadow,
          }),
          Math.max(100, Math.min(2000, deadline - Date.now())),
          'readiness input probe',
        );
        if (res.found) {
          found = true;
        } else if (res.reason) {
          lastReason = res.reason;
        }
      } catch {
        // Check alternate frames below
      }
      if (!found) {
        const altCandidates = page.frames().filter((f) => f !== primaryFrame && !f.isDetached());
        for (let i = 0; i < altCandidates.length; i += 1) {
          const rem = deadline - Date.now();
          if (rem <= 0) break;
          const sliceMs = Math.max(100, Math.floor(rem / Math.max(1, altCandidates.length - i)));
          try {
            const altRes = await withTimeout(
              altCandidates[i]!.evaluate(PROBE_INPUT_READY_FN, {
                selectors: profile.input,
                genericSelectors: GENERIC_INPUT_FALLBACKS,
                useShadow,
              }),
              sliceMs,
              'readiness alt frame input probe',
            );
            if (altRes.found) {
              found = true;
              break;
            }
          } catch {
            // Cross-origin, detached, or timed out; skip safely
          }
        }
      }
      if (found) {
        return {
          checked: true,
          ready: true,
          reason: 'ready',
          url,
          sessionId: session.sessionId,
          authKind: null,
        };
      }
      return {
        checked: true,
        ready: false,
        reason: `Could not find prompt input on page (${lastReason})`,
        url,
        sessionId: session.sessionId,
        authKind: null,
      };
    } catch (err) {
      return {
        checked: true,
        ready: false,
        reason: sanitizeKeepAliveError(err),
        url,
        sessionId: session.sessionId,
        authKind: null,
      };
    }
  }

  /**
   * Fetches cookie names and expiry timestamps via CDP Network.getCookies.
   * NEVER reads, returns, or logs cookie values.
   */
  async getCookiesForUrl(url: string, sessionId?: string | null): Promise<SafeCookieExpiry[]> {
    if (!this.isRunning(sessionId)) return [];
    let session: InternalSession | null;
    try {
      session = this.resolveSession(sessionId);
    } catch {
      return [];
    }
    if (!session || session.page.isClosed()) return [];
    const targetUrl = (url || session.page.url() || '').trim();
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return [];
    const ctx = session.page.context();
    if (!ctx || typeof ctx.newCDPSession !== 'function') return [];
    let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | null = null;
    try {
      cdp = await withTimeout(ctx.newCDPSession(session.page), 3000, 'CDP cookie session open');
      const result = (await withTimeout(
        cdp.send('Network.getCookies', { urls: [targetUrl] }),
        3000,
        'CDP Network.getCookies',
      )) as { cookies?: ReadonlyArray<{ name?: unknown; expires?: unknown; session?: unknown }> } | null;
      return extractSafeCookies(Array.isArray(result?.cookies) ? result.cookies : []);
    } catch {
      return [];
    } finally {
      if (cdp) {
        void Promise.resolve()
          .then(() => cdp!.detach())
          .catch(() => {});
      }
    }
  }

  async sendPromptAndWait(
    promptText: string,
    profile: SiteProfile,
    onPhase?: (phase: BridgePhase, message: string) => void,
    sessionId?: string | null,
    onPartialText?: (text: string) => void,
    opts?: {
      presubmitDeadline?: number;
      presubmitTimeoutMs?: number;
      replyStartTimeoutMs?: number;
      signal?: AbortSignal;
      onProgressText?: (text: string) => void;
    },
  ): Promise<string> {
    let submitted = false;
    const signal = opts?.signal;
    if (signal?.aborted) {
      throw new PromptCancelledError();
    }
    const presubmitTimeoutMs = opts?.presubmitTimeoutMs ?? this.promptPresubmitTimeoutMs;
    const presubmitDeadline = opts?.presubmitDeadline ?? Date.now() + presubmitTimeoutMs;
    const replyStartTimeoutMs = Math.min(opts?.replyStartTimeoutMs ?? this.promptReplyStartTimeoutMs, profile.timeoutMs);

    const assertNotAborted = () => {
      if (signal?.aborted) {
        throw new PromptCancelledError();
      }
    };

    const remainingPresubmitMs = (stage: string): number => {
      assertNotAborted();
      const rem = presubmitDeadline - Date.now();
      if (rem <= 0) {
        throw new PromptTimeoutError('presubmit', stage, presubmitTimeoutMs);
      }
      return rem;
    };

    const boundedPresubmit = async <T>(stage: string, fn: (remMs: number) => Promise<T>): Promise<T> => {
      const rem = remainingPresubmitMs(stage);
      try {
        return await withTimeoutAndAbort(fn(rem), rem, stage, signal);
      } catch (err) {
        if (err instanceof PromptCancelledError || signal?.aborted) {
          throw new PromptCancelledError();
        }
        if (this.isCdpMode() && isCdpDisconnectError(err)) {
          throw err;
        }
        if (err instanceof PromptTimeoutError) {
          throw err;
        }
        if (err instanceof Error && / timed out after \d+ms$/.test(err.message)) {
          throw new PromptTimeoutError('presubmit', stage, presubmitTimeoutMs);
        }
        throw err;
      }
    };

    return this.withCdpRecovery(
      'sendPromptAndWait',
      async () => {
        assertNotAborted();
        const session = await boundedPresubmit('connecting to browser', () => this.ensureSession(sessionId));
        if (session.busy) {
          throw new Error('Another prompt is currently in progress on this session');
        }
        session.busy = true;
        const acquiredBusy = true;
        this.touchSession(session);
        const page = session.page;
        let snapshotIdToDispose: string | undefined;
        let activeFrame: Frame | null = null;
        let exitedByTimeout = false;
        let exitedByAbort = false;
        try {
          let frame = await boundedPresubmit('resolving page frame', (rem) =>
            this.resolveTargetFrame(page, profile, Math.min(rem, DEFAULT_FRAME_RESOLVE_TIMEOUT_MS)),
          );
          const useShadow = profile.shadow !== false;

          onPhase?.('sending', `Sending to ${profile.displayName || profile.name}...`);
          let injected = await boundedPresubmit('filling prompt input', () =>
            frame.evaluate(INJECT_INPUT_FN, {
              selectors: profile.input,
              genericSelectors: GENERIC_INPUT_FALLBACKS,
              text: promptText,
              useShadow,
            }),
          );

          if (!injected.ok) {
            const altCandidates = page.frames().filter((candidate) => candidate !== frame && !candidate.isDetached());
            for (let idx = 0; idx < altCandidates.length; idx += 1) {
              assertNotAborted();
              const candidate = altCandidates[idx]!;
              const rem = presubmitDeadline - Date.now();
              if (rem <= 0) break;
              const sliceMs = Math.max(100, Math.floor(rem / Math.max(1, altCandidates.length - idx)));
              try {
                const altInjected = await withTimeoutAndAbort(
                  candidate.evaluate(INJECT_INPUT_FN, {
                    selectors: profile.input,
                    genericSelectors: GENERIC_INPUT_FALLBACKS,
                    text: promptText,
                    useShadow,
                  }),
                  sliceMs,
                  'probing frame input',
                  signal,
                );
                if (altInjected.ok) {
                  frame = candidate;
                  injected = altInjected;
                  break;
                }
              } catch (err) {
                if (err instanceof PromptCancelledError || signal?.aborted) {
                  throw new PromptCancelledError();
                }
                if (this.isCdpMode() && isCdpDisconnectError(err)) {
                  throw err;
                }
                // Cross-origin, timed out, or detached iframe; skip safely
              }
            }
          }

          if (!injected.ok) {
            if (Date.now() >= presubmitDeadline) {
              exitedByTimeout = true;
              throw new PromptTimeoutError('presubmit', 'finding prompt input', presubmitTimeoutMs);
            }
            throw new PromptPageNotReadyError(`Could not find prompt input on page (${injected.reason || 'unknown'})`);
          }

          activeFrame = frame;
          let nudgeMethod = 'skipped-mock';
          let valueLengthAfterNudge = injected.valueLength;
          let valueMatchesAfterNudge = injected.valueMatches;
          if (typeof injected.mode === 'string') {
            const nudgeRes = await this.nudgeFocusedInputAfterFill({
              page,
              frame,
              mode: 'profile',
              inputSelectors: profile.input,
              useShadow,
              lengthBeforeNudge: injected.valueLength ?? promptText.length,
              expectedExactText:
                injected.kind === 'contenteditable' && promptText.includes('\n') ? undefined : promptText,
              signal,
              deadlineMs: presubmitDeadline,
            });
            nudgeMethod = nudgeRes.method;
            if (nudgeRes.valueLength !== null) {
              valueLengthAfterNudge = nudgeRes.valueLength;
            }
            if (nudgeRes.matchesExactText !== null) {
              valueMatchesAfterNudge = nudgeRes.matchesExactText;
            }
          }

          this.logger.debug('Prompt input filled', {
            profile: profile.name,
            sessionId: session.sessionId,
            pageUrl: page.isClosed() ? '' : page.url(),
            frameUrl: frame.isDetached() ? '' : frame.url(),
            frameName: frame.isDetached() || typeof frame.name !== 'function' ? '' : frame.name(),
            selector: injected.selector,
            matchedTag: injected.matchedTag,
            innerTag: injected.innerTag,
            mode: injected.mode,
            nudgeMethod,
            promptLength: promptText.length,
            valueLength: valueLengthAfterNudge,
            valueMatches: valueMatchesAfterNudge,
          });

          // Capture the reply-detection baseline immediately BEFORE submitting (after the input is filled)
          // so appended replies in an existing conversation and late mutations during fill are handled cleanly.
          const snapshot = await boundedPresubmit('capturing reply baseline', () =>
            frame.evaluate(TAKE_SNAPSHOT_FN, {
              responseSelectors: profile.response,
              progressSelectors: profile.progressSelectors ?? [],
              ignoreSelectors: profile.ignore,
              useShadow,
              completionSelectors: profile.completionSelectors ?? [],
              waitingSelectors: profile.waitingSelectors ?? [],
              streamingSelectors: profile.streamingIndicator,
            }),
          );
          snapshotIdToDispose = snapshot.snapshotId;

          let clicked: { ok: boolean; selector?: string; matchedTag?: string; method?: string; disabled?: boolean } = {
            ok: false,
          };
          if (Array.isArray(profile.submit) && profile.submit.length > 0) {
            clicked = await boundedPresubmit('submitting prompt', () =>
              frame.evaluate(CLICK_SUBMIT_FN, {
                selectors: profile.submit,
                useShadow,
              }),
            );
            const submitWaitMs =
              typeof profile.submitWaitMs === 'number' && Number.isFinite(profile.submitWaitMs) && profile.submitWaitMs > 0
                ? Math.min(profile.submitWaitMs, 5000)
                : 0;
            const effectiveSubmitWaitMs = clicked.disabled
              ? Math.max(submitWaitMs, DEFAULT_DISABLED_SUBMIT_WAIT_MS)
              : submitWaitMs;
            if (!clicked.ok && effectiveSubmitWaitMs > 0) {
              const nowMs = Date.now();
              const headroomMs = clicked.disabled && presubmitDeadline - nowMs > 1200 ? 600 : 0;
              const submitDeadline = Math.min(presubmitDeadline - headroomMs, nowMs + effectiveSubmitWaitMs);
              while (!clicked.ok && Date.now() < submitDeadline) {
                await sleepAbortable(Math.min(50, Math.max(10, submitDeadline - Date.now())), signal);
                if (Date.now() >= submitDeadline) break;
                clicked = await boundedPresubmit('submitting prompt', () =>
                  frame.evaluate(CLICK_SUBMIT_FN, {
                    selectors: profile.submit,
                    useShadow,
                  }),
                );
              }
            }
          }

          const hasSubmitEffectProbe = typeof snapshot.userMessageCount === 'number';
          const userMsgCountBefore = hasSubmitEffectProbe ? snapshot.userMessageCount! : 0;

          const checkSubmitEffectOnce = async (): Promise<CheckSubmitEffectResult | null> => {
            try {
              return await withTimeoutAndAbort(
                frame.evaluate(CHECK_SUBMIT_EFFECT_FN, {
                  inputSelectors: profile.input,
                  genericInputSelectors: GENERIC_INPUT_FALLBACKS,
                  useShadow,
                  snapshotId: snapshot.snapshotId,
                }),
                1000,
                'checking submit effect',
                signal,
              );
            } catch (err) {
              if (err instanceof PromptCancelledError || signal?.aborted) {
                throw new PromptCancelledError();
              }
              if (this.isCdpMode() && isCdpDisconnectError(err)) {
                throw err;
              }
              return null;
            }
          };

          const isSubmitEffectVerified = (eff: CheckSubmitEffectResult | null): boolean =>
            Boolean(
              eff &&
                (eff.inputLength < promptText.length ||
                  eff.userMessageCount > userMsgCountBefore ||
                  eff.mutationSeq > 0),
            );

          const pollSubmitEffect = async (
            waitsMs: number[] = [120, 250, 250],
          ): Promise<{ verified: boolean; lastEffect: CheckSubmitEffectResult | null }> => {
            let lastEffect: CheckSubmitEffectResult | null = null;
            for (const waitMs of waitsMs) {
              await sleepAbortable(waitMs, signal);
              lastEffect = await checkSubmitEffectOnce();
              if (isSubmitEffectVerified(lastEffect)) {
                return { verified: true, lastEffect };
              }
            }
            return { verified: false, lastEffect };
          };

          const focusAndPressSubmitKey = async (key: string): Promise<void> => {
            try {
              await withTimeoutAndAbort(
                frame.evaluate(FOCUS_INPUT_FN, {
                  focusSelectors: profile.input,
                  genericFocusSelectors: GENERIC_INPUT_FALLBACKS,
                  useShadow,
                }),
                1000,
                'focusing prompt input',
                signal,
              );
            } catch (err) {
              if (err instanceof PromptCancelledError || signal?.aborted) {
                throw new PromptCancelledError();
              }
              if (this.isCdpMode() && isCdpDisconnectError(err)) {
                throw err;
              }
            }
            await boundedPresubmit('submitting prompt via keyboard', () => page.keyboard.press(key));
          };

          if (clicked.ok) {
            submitted = true;
            if (hasSubmitEffectProbe) {
              const clickRes = await pollSubmitEffect([120, 250, 250]);
              this.logger.debug('Prompt submit click attempted', {
                profile: profile.name,
                sessionId: session.sessionId,
                submitMethod: `button:${clicked.selector || 'unknown'} (${clicked.method || 'click'})`,
                verified: clickRes.verified,
                inputCleared: clickRes.lastEffect ? clickRes.lastEffect.inputLength < promptText.length : null,
                userMsgCountBefore,
                userMsgCountAfter: clickRes.lastEffect?.userMessageCount ?? null,
                mutationSeq: clickRes.lastEffect?.mutationSeq ?? null,
              });
              if (!clickRes.verified) {
                const key = profile.submitKey || 'Enter';
                this.logger.warn('Submit button click showed no effect; falling back to keyboard submit', {
                  profile: profile.name,
                  sessionId: session.sessionId,
                  selector: clicked.selector,
                  submitKey: key,
                });
                await focusAndPressSubmitKey(key);
                const retryRes = await pollSubmitEffect([120, 250, 250]);
                this.logger.debug('Prompt keyboard fallback submit checked', {
                  profile: profile.name,
                  sessionId: session.sessionId,
                  submitMethod: `keyboard:${key}`,
                  verified: retryRes.verified,
                  inputCleared: retryRes.lastEffect ? retryRes.lastEffect.inputLength < promptText.length : null,
                  userMsgCountBefore,
                  userMsgCountAfter: retryRes.lastEffect?.userMessageCount ?? null,
                  mutationSeq: retryRes.lastEffect?.mutationSeq ?? null,
                });
                if (!retryRes.verified) {
                  throw new PromptSubmitFailedError('submit button click and keyboard fallback had no effect');
                }
              }
            } else {
              this.logger.debug('Prompt submit click attempted', {
                profile: profile.name,
                sessionId: session.sessionId,
                submitMethod: `button:${clicked.selector || 'unknown'} (${clicked.method || 'click'})`,
              });
            }
          } else {
            const key = profile.submitKey || 'Enter';
            if (hasSubmitEffectProbe) {
              const preEnter = await checkSubmitEffectOnce();
              if (isSubmitEffectVerified(preEnter)) {
                submitted = true;
                this.logger.debug('Prompt already submitted before keyboard Enter', {
                  profile: profile.name,
                  sessionId: session.sessionId,
                  inputCleared: preEnter ? preEnter.inputLength < promptText.length : null,
                  userMsgCountBefore,
                  userMsgCountAfter: preEnter?.userMessageCount ?? null,
                  mutationSeq: preEnter?.mutationSeq ?? null,
                });
              }
            }
            if (!submitted) {
              await focusAndPressSubmitKey(key);
              submitted = true;
              if (hasSubmitEffectProbe) {
                const enterRes = await pollSubmitEffect([120, 250, 250]);
                this.logger.debug('Prompt submitted via keyboard', {
                  profile: profile.name,
                  sessionId: session.sessionId,
                  submitMethod: `keyboard:${key}`,
                  buttonDisabled: Boolean(clicked.disabled),
                  verified: enterRes.verified,
                  inputCleared: enterRes.lastEffect ? enterRes.lastEffect.inputLength < promptText.length : null,
                  userMsgCountBefore,
                  userMsgCountAfter: enterRes.lastEffect?.userMessageCount ?? null,
                  mutationSeq: enterRes.lastEffect?.mutationSeq ?? null,
                });
                if (!enterRes.verified) {
                  throw new PromptSubmitFailedError(
                    clicked.disabled
                      ? 'submit button remained disabled and keyboard Enter had no effect'
                      : 'keyboard submission had no effect',
                  );
                }
              } else {
                this.logger.debug('Prompt submitted via keyboard', {
                  profile: profile.name,
                  sessionId: session.sessionId,
                  submitMethod: `keyboard:${key}`,
                  buttonDisabled: Boolean(clicked.disabled),
                });
              }
            }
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
          let lastSourceIsGeneric = true;
          let lastChangeAt = 0;
          let lastMutationSeq = -1;
          let sawLoadingUI = false;
          let replyStarted = false;
          let lastPollWasProgress = false;
          let enteredStreaming = false;
          let loggedProgress = false;
          let lastProgressText = '';
          let loggedProgressText = false;

          while (true) {
            assertNotAborted();
            const elapsed = Date.now() - start;
            if (!replyStarted && elapsed >= replyStartTimeoutMs) {
              exitedByTimeout = true;
              throw new PromptTimeoutError('reply_start', 'waiting for reply to start', replyStartTimeoutMs);
            }
            if (elapsed >= profile.timeoutMs) {
              break;
            }
            const activeRemaining = replyStarted
              ? profile.timeoutMs - elapsed
              : Math.min(replyStartTimeoutMs - elapsed, profile.timeoutMs - elapsed);
            await sleepAbortable(Math.min(250, Math.max(10, activeRemaining)), signal);

            const elapsedAfterSleep = Date.now() - start;
            if (!replyStarted && elapsedAfterSleep >= replyStartTimeoutMs) {
              exitedByTimeout = true;
              throw new PromptTimeoutError('reply_start', 'waiting for reply to start', replyStartTimeoutMs);
            }
            if (elapsedAfterSleep >= profile.timeoutMs) {
              break;
            }

            const pollBudget = Math.min(
              DEFAULT_POLL_EVAL_TIMEOUT_MS,
              Math.max(
                100,
                replyStarted
                  ? profile.timeoutMs - elapsedAfterSleep
                  : Math.min(replyStartTimeoutMs - elapsedAfterSleep, profile.timeoutMs - elapsedAfterSleep),
              ),
            );

            let polled: PollReplyResult;
            try {
              polled = await withTimeoutAndAbort(
                frame.evaluate(POLL_REPLY_FN, {
                  responseSelectors: profile.response,
                  progressSelectors: profile.progressSelectors ?? [],
                  streamingSelectors: profile.streamingIndicator,
                  ignoreSelectors: profile.ignore,
                  useShadow,
                  snapshot,
                  promptText,
                  progressPatterns,
                  completionSelectors,
                  waitingSelectors,
                }),
                pollBudget,
                'POLL_REPLY_FN',
                signal,
              );
            } catch (err) {
              if (err instanceof PromptCancelledError || signal?.aborted) {
                exitedByAbort = true;
                throw new PromptCancelledError();
              }
              if (this.isCdpMode() && (isCdpDisconnectError(err) || (this.browser && !this.isBrowserConnected()))) {
                throw err;
              }
              if (!replyStarted && Date.now() - start >= replyStartTimeoutMs) {
                exitedByTimeout = true;
                throw new PromptTimeoutError('reply_start', 'waiting for reply to start', replyStartTimeoutMs);
              }
              continue;
            }

            const polledProgressText = typeof polled.progressText === 'string' ? polled.progressText.trim() : '';
            if (polled.text || polled.loading || polled.progress || polledProgressText) {
              if (!replyStarted) {
                this.logger.debug('Reply started', {
                  profile: profile.name,
                  sessionId: session.sessionId,
                  source: polled.source,
                  elapsedMs: Date.now() - start,
                  loading: polled.loading,
                  progress: polled.progress,
                  textLength: polled.text.length,
                });
              }
              replyStarted = true;
            }

            if (polled.loading || polled.progress) {
              sawLoadingUI = true;
            }
            lastPollWasProgress = polled.progress;

            if (!enteredStreaming && !polled.text && polledProgressText && polledProgressText !== lastProgressText) {
              lastProgressText = polledProgressText;
              if (!loggedProgressText) {
                loggedProgressText = true;
                this.logger.debug('Live progress text detected', {
                  profile: profile.name,
                  progressSource: polled.progressSource || 'none',
                  length: polledProgressText.length,
                  sessionId: session.sessionId,
                });
              }
              try {
                opts?.onProgressText?.(polledProgressText);
              } catch {
                // Ignore progress callback errors so reply extraction stays reliable
              }
            }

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
              lastSourceIsGeneric = true;
              lastMutationSeq = polled.mutationSeq;
              continue;
            }

            const polledIsGeneric =
              typeof polled.isGenericSource === 'boolean'
                ? polled.isGenericSource
                : !polled.source ||
                  polled.source === 'none' ||
                  polled.source === 'generic-diff' ||
                  /\[aria-live\b|\[role=["']?(?:log|region|main|feed|list|status)["']?\]/i.test(polled.source);
            if (lastText && !lastSourceIsGeneric && polledIsGeneric) {
              // Never downgrade a reply captured from a specific selector to a generic/live-region source.
              continue;
            }

            currentText = polled.text;
            const upgradedFromGeneric = Boolean(lastText && lastSourceIsGeneric && !polledIsGeneric);
            if (polled.text !== lastText || upgradedFromGeneric) {
              lastText = polled.text;
              lastSource = polled.source;
              lastSourceIsGeneric = polledIsGeneric;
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

          if (currentText && !lastPollWasProgress) {
            this.logger.warn('Reply timed out before quiet window completed; returning partial text', {
              profile: profile.name,
              length: currentText.length,
              sessionId: session.sessionId,
            });
            return currentText;
          }
          exitedByTimeout = true;
          throw new PromptTimeoutError('reply_complete', 'waiting for reply', profile.timeoutMs);
        } catch (err) {
          if (err instanceof PromptTimeoutError) {
            exitedByTimeout = true;
          } else if (err instanceof PromptCancelledError || signal?.aborted) {
            exitedByAbort = true;
          }
          throw err;
        } finally {
          if (snapshotIdToDispose && activeFrame) {
            const disposePromise = activeFrame.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshotIdToDispose });
            if (exitedByTimeout || exitedByAbort) {
              // Do not block releasing session.busy when exiting due to a timeout or abort on a frozen/loading page.
              void withTimeout(disposePromise, 500, 'dispose snapshot').catch(() => {});
            } else {
              await withTimeout(disposePromise, 1000, 'dispose snapshot').catch(() => {});
            }
          }
          if (acquiredBusy) {
            session.busy = false;
          }
        }
      },
      { allowRetry: () => !submitted && !signal?.aborted },
    );
  }

  async gracefulRestartChromeCdp(opts?: {
    shouldAbort?: () => boolean;
    probeCdpVersion?: typeof probeCdpVersion;
    closeWaitTimeoutMs?: number;
    pollMs?: number;
  }): Promise<ChromeIdleRestartResult> {
    if (!usesManagedChromeCdp(this.config.browserMode)) {
      return { restarted: false, reason: 'not-managed-chrome-cdp' };
    }
    if (this.startingPromise) {
      return { restarted: false, reason: 'starting' };
    }
    if (this.hasAnyBusySession() || opts?.shouldAbort?.()) {
      return { restarted: false, reason: 'busy' };
    }
    if (!this.browser || !this.isBrowserConnected()) {
      return { restarted: false, reason: 'not-connected' };
    }

    const active = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
    const rawCandidateUrl =
      active && !active.page.isClosed() && !isBlankOrInternalUrl(active.page.url())
        ? active.page.url()
        : active?.requestedUrl || this.lastActiveUrlBeforeDisconnect || '';
    const previousActiveUrl = tryNormalizeRestorableUrl(rawCandidateUrl);

    if (this.hasAnyBusySession() || opts?.shouldAbort?.()) {
      return { restarted: false, reason: 'busy' };
    }

    const maybeNewCdp = (this.browser as unknown as {
      newBrowserCDPSession?: () => Promise<{ send(method: string): Promise<unknown>; detach(): Promise<void> }>;
    }).newBrowserCDPSession;
    if (typeof maybeNewCdp !== 'function') {
      return { restarted: false, reason: 'cdp-session-unavailable' };
    }

    const cdp = await withTimeout(maybeNewCdp.call(this.browser), this.cdpLivenessTimeoutMs, 'CDP session open');
    try {
      await withTimeout(cdp.send('Browser.close'), this.cdpLivenessTimeoutMs, 'CDP Browser.close');
    } catch (err) {
      if (!isCdpDisconnectError(err)) {
        void Promise.resolve()
          .then(() => cdp.detach())
          .catch(() => {});
        return { restarted: false, reason: 'close-failed' };
      }
    } finally {
      void Promise.resolve()
        .then(() => cdp.detach())
        .catch(() => {});
    }

    this.resetCdpConnection(this.connectionGen, 'idle-restart');

    const safeUrl = validateCdpUrl(this.config.cdpUrl);
    const versionUrl = cdpJsonVersionUrl(safeUrl);
    const probeFn = opts?.probeCdpVersion ?? probeCdpVersion;
    const closeWaitTimeoutMs = opts?.closeWaitTimeoutMs ?? 10_000;
    const pollMs = opts?.pollMs ?? 250;
    const deadline = Date.now() + closeWaitTimeoutMs;

    let exited = false;
    while (Date.now() < deadline) {
      if (!(await probeFn(versionUrl))) {
        exited = true;
        break;
      }
      await sleep(pollMs);
    }

    if (!exited) {
      this.logger.warn('Chrome did not exit after Browser.close; aborting idle restart');
      await this.ensureContextStarted('reconnect').catch(() => {});
      return { restarted: false, reason: 'close-timeout' };
    }

    await this.ensureContextStarted('reconnect');

    if (previousActiveUrl && this.sessions.size === 0) {
      try {
        await this.openOrSwitchSession(previousActiveUrl, { activate: true });
      } catch (err) {
        this.logger.warn('Idle restart completed but restoring previous tab failed', {
          error: sanitizeKeepAliveError(err),
        });
      }
    }

    return { restarted: true, restoredUrl: previousActiveUrl || null };
  }

  async close(): Promise<void> {
    this.stopWakeMonitor();
    this.connectionGen += 1;
    const oldBrowser = this.browser;
    const oldContext = this.context;
    this.started = false;
    this.startingPromise = null;
    this.cdpEverConnected = false;
    this.cdpCheckNeeded = false;
    this.lastActiveUrlBeforeDisconnect = null;
    this.disconnectedSessionUrls.clear();
    this.sessions.clear();
    this.activeSessionId = null;
    this.standbyPage = null;
    this.context = null;
    this.browser = null;
    try {
      if (this.isCdpMode()) {
        // Patchright disconnects the CDP client only; the normal Chrome process keeps running.
        await oldBrowser?.close();
      } else {
        await oldContext?.close();
      }
    } catch {
      // Ignore close errors during shutdown
    }
  }
}
