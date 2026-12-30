import type { Logger } from './logger.js';

export interface SafeCookieExpiry {
  name: string;
  expires: number | null;
  session?: boolean;
}

export interface SessionCheckSnapshot {
  checked: boolean;
  ready: boolean;
  reason: string;
  site: string;
  profile: string;
  url: string;
  sessionId: string | null;
}

export interface SessionMonitorClock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const defaultSessionClock: SessionMonitorClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => {
    const handle = globalThis.setInterval(fn, ms);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
      handle.unref();
    }
    return handle;
  },
  clearInterval: (handle) => {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  },
};

export interface SessionMonitorDeps {
  isBusy(): boolean;
  checkReadiness(): Promise<SessionCheckSnapshot>;
  getCookies(url: string, sessionId?: string | null): Promise<SafeCookieExpiry[]>;
  getLastSuccessfulPromptAt(): number | null;
  getLastNavigationAt(): number | null;
  bridgeStartedAt: number;
  logger: Logger;
  clock?: SessionMonitorClock;
}

function sanitizeInline(raw: string, maxLen = 160): string {
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Extracts ONLY cookie name, expiry timestamp, and session flag.
 * Intentionally ignores cookie `value` (and any other fields) so secrets never enter memory/logs.
 */
export function extractSafeCookies(
  rawCookies: ReadonlyArray<{ name?: unknown; expires?: unknown; session?: unknown }>,
): SafeCookieExpiry[] {
  const out: SafeCookieExpiry[] = [];
  for (const raw of rawCookies) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.name !== 'string') continue;
    const name = sanitizeInline(raw.name, 96);
    if (!name) continue;
    const isSession = raw.session === true;
    const rawExpires = raw.expires;
    let expires: number | null = null;
    if (typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0) {
      expires = rawExpires;
    }
    out.push({
      name,
      expires: isSession ? null : expires,
      ...(isSession ? { session: true } : {}),
    });
  }
  return out;
}

function formatExpiryIso(expiresSec: number): string {
  // CDP Network.getCookies uses Unix epoch seconds; guard against ms if a mock passes ms.
  const ms = expiresSec > 1e12 ? expiresSec : expiresSec * 1000;
  try {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  } catch {
    return 'invalid';
  }
}

export function formatCookieExpiries(cookies: readonly SafeCookieExpiry[], maxCount = 25): string {
  if (!cookies.length) return '';
  const persistent: SafeCookieExpiry[] = [];
  const session: SafeCookieExpiry[] = [];
  for (const c of cookies) {
    if (c.session === true || c.expires === null) {
      session.push(c);
    } else {
      persistent.push(c);
    }
  }
  persistent.sort((a, b) => (a.expires ?? 0) - (b.expires ?? 0) || a.name.localeCompare(b.name));
  session.sort((a, b) => a.name.localeCompare(b.name));
  const combined = [...persistent, ...session];
  const limit = Math.max(1, maxCount);
  const shown = combined.slice(0, limit).map((c) => {
    const safeName = sanitizeInline(c.name, 96);
    if (c.session === true || c.expires === null) {
      return `${safeName}=session`;
    }
    return `${safeName}=${formatExpiryIso(c.expires)}`;
  });
  const remaining = combined.length - shown.length;
  if (remaining > 0) {
    shown.push(`...+${remaining}`);
  }
  return shown.join(', ');
}

export function formatMinutesSince(ts: number | null, nowMs: number): string {
  if (ts === null || !Number.isFinite(ts)) return 'none';
  return `${(Math.max(0, nowMs - ts) / 60_000).toFixed(1)}m`;
}

export function formatSessionLogLine(opts: {
  state: string;
  site: string;
  profile: string;
  reason: string;
  detectedAtMs: number;
  lastSuccessfulPromptAt: number | null;
  lastNavigationAt: number | null;
  bridgeStartedAt: number;
  cookies?: readonly SafeCookieExpiry[];
}): string {
  const site = sanitizeInline(opts.site || 'unknown', 64) || 'unknown';
  const profile = sanitizeInline(opts.profile || 'unknown', 64) || 'unknown';
  const reason = sanitizeInline(opts.reason || 'unknown', 180).replaceAll('"', "'") || 'unknown';
  const detectedIso = new Date(opts.detectedAtMs).toISOString();
  const sincePrompt = formatMinutesSince(opts.lastSuccessfulPromptAt, opts.detectedAtMs);
  const sinceNav = formatMinutesSince(opts.lastNavigationAt, opts.detectedAtMs);
  const sinceStart = formatMinutesSince(opts.bridgeStartedAt, opts.detectedAtMs);
  let line =
    `[session] state=${sanitizeInline(opts.state, 40)}` +
    ` site=${site}` +
    ` profile=${profile}` +
    ` reason="${reason}"` +
    ` detected=${detectedIso}` +
    ` since_last_prompt=${sincePrompt}` +
    ` since_last_nav=${sinceNav}` +
    ` since_bridge_start=${sinceStart}`;
  if (opts.cookies !== undefined) {
    line += ` cookies=[${formatCookieExpiries(opts.cookies)}]`;
  }
  return line;
}

export class SessionMonitor {
  private readonly clock: SessionMonitorClock;
  private readonly intervalMs: number;
  private timer: unknown = null;
  private stopped = false;
  private inFlight = false;
  private readonly lastStates = new Map<string, 'ready' | 'not-ready'>();

  constructor(
    intervalMin: number,
    private readonly deps: SessionMonitorDeps,
  ) {
    this.clock = deps.clock ?? defaultSessionClock;
    this.intervalMs = Number.isFinite(intervalMin) && intervalMin > 0 ? Math.round(intervalMin * 60_000) : 0;
  }

  private stateKey(sessionId: string | null | undefined, profile: string): string {
    return `${sessionId ?? ''}|${profile || 'unknown'}`;
  }

  start(): void {
    this.stopped = false;
    if (this.intervalMs <= 0 || this.timer !== null) return;
    this.timer = this.clock.setInterval(() => {
      void this.runPeriodicCheck();
    }, this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.clock.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async safeGetCookies(url: string, sessionId?: string | null): Promise<SafeCookieExpiry[]> {
    try {
      const cookies = await this.deps.getCookies(url, sessionId);
      return extractSafeCookies(cookies);
    } catch {
      return [];
    }
  }

  async runPeriodicCheck(): Promise<void> {
    if (this.stopped || this.inFlight || this.deps.isBusy()) return;
    this.inFlight = true;
    try {
      const snap = await this.deps.checkReadiness();
      if (this.stopped || !snap.checked) return;
      const key = this.stateKey(snap.sessionId, snap.profile);
      const prev = this.lastStates.get(key);
      const detectedAtMs = this.clock.now();

      if (prev === undefined) {
        if (snap.ready) {
          this.lastStates.set(key, 'ready');
          return;
        }
        this.lastStates.set(key, 'not-ready');
        const cookies = await this.safeGetCookies(snap.url, snap.sessionId);
        this.deps.logger.warn(
          formatSessionLogLine({
            state: 'unknown->not-ready',
            site: snap.site,
            profile: snap.profile,
            reason: snap.reason,
            detectedAtMs,
            lastSuccessfulPromptAt: this.deps.getLastSuccessfulPromptAt(),
            lastNavigationAt: this.deps.getLastNavigationAt(),
            bridgeStartedAt: this.deps.bridgeStartedAt,
            cookies,
          }),
        );
        return;
      }

      if (prev === 'ready' && !snap.ready) {
        this.lastStates.set(key, 'not-ready');
        const cookies = await this.safeGetCookies(snap.url, snap.sessionId);
        this.deps.logger.warn(
          formatSessionLogLine({
            state: 'ready->not-ready',
            site: snap.site,
            profile: snap.profile,
            reason: snap.reason,
            detectedAtMs,
            lastSuccessfulPromptAt: this.deps.getLastSuccessfulPromptAt(),
            lastNavigationAt: this.deps.getLastNavigationAt(),
            bridgeStartedAt: this.deps.bridgeStartedAt,
            cookies,
          }),
        );
        return;
      }

      if (prev === 'not-ready' && snap.ready) {
        this.lastStates.set(key, 'ready');
        this.deps.logger.info(
          formatSessionLogLine({
            state: 'not-ready->ready',
            site: snap.site,
            profile: snap.profile,
            reason: snap.reason,
            detectedAtMs,
            lastSuccessfulPromptAt: this.deps.getLastSuccessfulPromptAt(),
            lastNavigationAt: this.deps.getLastNavigationAt(),
            bridgeStartedAt: this.deps.bridgeStartedAt,
          }),
        );
      }
    } catch {
      // Never let background diagnostics crash the bridge.
    } finally {
      this.inFlight = false;
    }
  }

  recordPromptSuccess(info: { site: string; profile: string; sessionId?: string | null }): void {
    const key = this.stateKey(info.sessionId, info.profile);
    const prev = this.lastStates.get(key);
    this.lastStates.set(key, 'ready');
    if (prev === 'not-ready') {
      this.deps.logger.info(
        formatSessionLogLine({
          state: 'not-ready->ready',
          site: info.site,
          profile: info.profile,
          reason: 'prompt_succeeded',
          detectedAtMs: this.clock.now(),
          lastSuccessfulPromptAt: this.deps.getLastSuccessfulPromptAt(),
          lastNavigationAt: this.deps.getLastNavigationAt(),
          bridgeStartedAt: this.deps.bridgeStartedAt,
        }),
      );
    }
  }

  async reportPromptNotReady(info: {
    site: string;
    profile: string;
    url: string;
    sessionId?: string | null;
    reason: string;
  }): Promise<void> {
    const key = this.stateKey(info.sessionId, info.profile);
    const prev = this.lastStates.get(key);
    this.lastStates.set(key, 'not-ready');
    const cookies = await this.safeGetCookies(info.url, info.sessionId);
    const state = prev === 'ready' ? 'ready->not-ready' : 'prompt-failed->not-ready';
    this.deps.logger.warn(
      formatSessionLogLine({
        state,
        site: info.site,
        profile: info.profile,
        reason: info.reason,
        detectedAtMs: this.clock.now(),
        lastSuccessfulPromptAt: this.deps.getLastSuccessfulPromptAt(),
        lastNavigationAt: this.deps.getLastNavigationAt(),
        bridgeStartedAt: this.deps.bridgeStartedAt,
        cookies,
      }),
    );
  }
}
