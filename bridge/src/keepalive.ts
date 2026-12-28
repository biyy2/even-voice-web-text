export interface KeepAliveOptions {
  intervalMin: number;
  reload: boolean;
  reloadHours: number;
}

export interface KeepAliveStatus {
  intervalMin: number;
  reload: boolean;
  reloadHours: number;
  lastActivityAt: number;
  lastPingAt: number | null;
  lastPingResult: string | null;
  lastReloadAt: number | null;
  lastReloadResult: string | null;
}

export interface KeepAliveActions {
  runPing(): Promise<string>;
  runReload(): Promise<string>;
}

export interface KeepAliveClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export const DEFAULT_KEEP_ALIVE_CLOCK: KeepAliveClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = globalThis.setTimeout(fn, ms);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
      handle.unref();
    }
    return handle;
  },
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle);
  },
};

export function sanitizeKeepAliveError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const cleaned = raw
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'failed';
  return cleaned.length > 48 ? `${cleaned.slice(0, 45)}...` : cleaned;
}

export class KeepAliveScheduler {
  private opts: KeepAliveOptions;
  private lastActivityAt: number;
  private pingBaseAt: number;
  private reloadBaseAt: number;
  private lastPingAt: number | null = null;
  private lastPingResult: string | null = null;
  private lastReloadAt: number | null = null;
  private lastReloadResult: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    initialOpts: KeepAliveOptions,
    private readonly actions: KeepAliveActions,
    private readonly clock: KeepAliveClock = DEFAULT_KEEP_ALIVE_CLOCK,
  ) {
    this.opts = { ...initialOpts };
    const now = this.clock.now();
    this.lastActivityAt = now;
    this.pingBaseAt = now;
    this.reloadBaseAt = now;
  }

  start(): void {
    this.stopped = false;
    this.reschedule();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  recordActivity(): void {
    const ts = this.clock.now();
    this.lastActivityAt = ts;
    this.pingBaseAt = ts;
    this.reloadBaseAt = ts;
    this.reschedule();
  }

  updateSettings(next: KeepAliveOptions): void {
    this.opts = { ...next };
    const ts = this.clock.now();
    this.lastActivityAt = ts;
    this.pingBaseAt = ts;
    this.reloadBaseAt = ts;
    this.reschedule();
  }

  getStatus(): KeepAliveStatus {
    return {
      intervalMin: this.opts.intervalMin,
      reload: this.opts.reload,
      reloadHours: this.opts.reloadHours,
      lastActivityAt: this.lastActivityAt,
      lastPingAt: this.lastPingAt,
      lastPingResult: this.lastPingResult,
      lastReloadAt: this.lastReloadAt,
      lastReloadResult: this.lastReloadResult,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private reschedule(): void {
    this.clearTimer();
    if (this.stopped || this.inFlight) return;
    const pingDueAt = this.opts.intervalMin > 0 ? this.pingBaseAt + this.opts.intervalMin * MINUTE_MS : Infinity;
    const reloadDueAt = this.opts.reload ? this.reloadBaseAt + this.opts.reloadHours * HOUR_MS : Infinity;
    const earliest = Math.min(pingDueAt, reloadDueAt);
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(Math.max(0, earliest - this.clock.now()), MAX_TIMEOUT_MS);
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.runDue();
    }, delay);
  }

  async runDue(): Promise<void> {
    if (this.stopped) return;
    if (this.inFlight) return this.inFlight;

    const ts = this.clock.now();
    const pingDue = this.opts.intervalMin > 0 && ts >= this.pingBaseAt + this.opts.intervalMin * MINUTE_MS;
    const reloadDue = this.opts.reload && ts >= this.reloadBaseAt + this.opts.reloadHours * HOUR_MS;
    if (!pingDue && !reloadDue) {
      this.reschedule();
      return;
    }

    this.inFlight = (async () => {
      if (reloadDue) {
        let result: string;
        try {
          result = await this.actions.runReload();
        } catch (err) {
          result = `error:${sanitizeKeepAliveError(err)}`;
        }
        const doneAt = this.clock.now();
        this.lastReloadAt = doneAt;
        this.lastReloadResult = result;
        this.reloadBaseAt = Math.max(this.reloadBaseAt, doneAt);
        if (pingDue) {
          this.lastPingAt = doneAt;
          this.lastPingResult = result;
          this.pingBaseAt = Math.max(this.pingBaseAt, doneAt);
        }
      } else {
        let result: string;
        try {
          result = await this.actions.runPing();
        } catch (err) {
          result = `error:${sanitizeKeepAliveError(err)}`;
        }
        const doneAt = this.clock.now();
        this.lastPingAt = doneAt;
        this.lastPingResult = result;
        this.pingBaseAt = Math.max(this.pingBaseAt, doneAt);
      }
    })();

    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
      if (!this.stopped) {
        this.reschedule();
      }
    }
  }
}
