import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

const SENSITIVE_KEY_RE = /pass|pwd|otp|totp|code|token|secret|pin|authorization|cookie|apikey|api_key|x-goog-api-key|xi-api-key|x-clovaspeech-api-key|x-ncp-apigw-api-key-id|x-ncp-apigw-api-key|clova_speech_secret_key|clovaspeechsecretkey|clova_csr_client_id|clova_csr_client_secret|clovacsrclientid|clovacsrclientsecret/i;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const QUERY_TOKEN_RE = /([?&]token=)[^&\s"']+/gi;
const BANNER_TOKEN_RE = /(^|\r?\n)(\s*Token\s*:\s*)\S+/gi;
const X_GOOG_KEY_RE = /(x-goog-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;
const XI_API_KEY_RE = /(xi-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;
const X_CLOVASPEECH_KEY_RE = /(x-clovaspeech-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;
const X_NCP_KEY_RE = /(x-ncp-apigw-api-key(?:-id)?["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;
const CLOVA_SPEECH_CRED_RE = /((?:CLOVA_SPEECH_SECRET_KEY|clovaSpeechSecretKey)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;
const CLOVA_CSR_CRED_RE = /((?:CLOVA_CSR_CLIENT_ID|CLOVA_CSR_CLIENT_SECRET|clovaCsrClientId|clovaCsrClientSecret)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;

function redactString(value: string): string {
  return value
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(QUERY_TOKEN_RE, '$1[REDACTED]')
    .replace(BANNER_TOKEN_RE, '$1$2[REDACTED]')
    .replace(X_GOOG_KEY_RE, '$1[REDACTED]')
    .replace(XI_API_KEY_RE, '$1[REDACTED]')
    .replace(X_CLOVASPEECH_KEY_RE, '$1[REDACTED]')
    .replace(X_NCP_KEY_RE, '$1[REDACTED]')
    .replace(CLOVA_SPEECH_CRED_RE, '$1[REDACTED]')
    .replace(CLOVA_CSR_CRED_RE, '$1[REDACTED]');
}

export function redactLogLine(line: string): string {
  return redactString(line);
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export function createLogger(sink: (line: string) => void = (line) => console.log(line)): Logger {
  function emit(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: String(redactValue(msg)),
    };
    if (meta) {
      entry.meta = redactValue(meta);
    }
    sink(JSON.stringify(entry));
  }
  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}

export const DEFAULT_LOG_RETENTION_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const BRIDGE_LOG_FILE_RE = /^bridge-.*\.log$/;
const BRIDGE_LOG_DATED_RE = /^bridge-(\d{4})-(\d{2})-(\d{2})\.log$/;

export function formatLocalLogDate(date: Date = new Date()): string {
  const y = String(date.getFullYear()).padStart(4, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getBridgeLogFileName(date: Date = new Date()): string {
  return `bridge-${formatLocalLogDate(date)}.log`;
}

export function cleanupOldBridgeLogs(
  logDir: string,
  opts?: { retentionDays?: number; nowMs?: number },
): string[] {
  const retentionDays =
    typeof opts?.retentionDays === 'number' && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 0
      ? opts.retentionDays
      : DEFAULT_LOG_RETENTION_DAYS;
  const nowMs = opts?.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const todayMidnight = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const deleted: string[] = [];

  try {
    if (!fs.existsSync(logDir)) return deleted;
    const entries = fs.readdirSync(logDir);
    for (const entry of entries) {
      if (!BRIDGE_LOG_FILE_RE.test(entry)) continue;
      const fullPath = path.join(logDir, entry);
      try {
        const datedMatch = BRIDGE_LOG_DATED_RE.exec(entry);
        let shouldDelete = false;
        if (datedMatch) {
          const y = Number.parseInt(datedMatch[1]!, 10);
          const m = Number.parseInt(datedMatch[2]!, 10);
          const d = Number.parseInt(datedMatch[3]!, 10);
          const parsed = new Date(y, m - 1, d);
          if (parsed.getFullYear() === y && parsed.getMonth() === m - 1 && parsed.getDate() === d) {
            const ageDays = Math.round((todayMidnight - parsed.getTime()) / MS_PER_DAY);
            shouldDelete = ageDays > retentionDays;
          } else {
            const stat = fs.statSync(fullPath);
            shouldDelete = stat.isFile() && nowMs - stat.mtimeMs > retentionDays * MS_PER_DAY;
          }
        } else {
          const stat = fs.statSync(fullPath);
          shouldDelete = stat.isFile() && nowMs - stat.mtimeMs > retentionDays * MS_PER_DAY;
        }
        if (shouldDelete) {
          fs.unlinkSync(fullPath);
          deleted.push(entry);
        }
      } catch {
        // Ignore individual file errors so cleanup never crashes the bridge.
      }
    }
  } catch {
    // Ignore directory/disk errors so cleanup never crashes the bridge.
  }

  return deleted;
}

export class BridgeFileLogSink {
  private readonly retentionDays: number;
  private readonly nowFn: () => number;
  private paused = false;
  private closed = false;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly logDir: string,
    opts?: { retentionDays?: number; now?: () => number },
  ) {
    this.retentionDays = opts?.retentionDays ?? DEFAULT_LOG_RETENTION_DAYS;
    this.nowFn = opts?.now ?? (() => Date.now());
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  getLogFilePath(nowMs?: number): string {
    return path.join(this.logDir, getBridgeLogFileName(new Date(nowMs ?? this.nowFn())));
  }

  writeLine(line: string): void {
    if (this.paused || this.closed) return;
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      fs.appendFileSync(this.getLogFilePath(), `${redactString(line)}\n`, 'utf8');
    } catch {
      // Logging failures must never crash the bridge.
    }
  }

  cleanupOldLogs(): string[] {
    return cleanupOldBridgeLogs(this.logDir, {
      retentionDays: this.retentionDays,
      nowMs: this.nowFn(),
    });
  }

  startDailyCleanup(): void {
    this.cleanupOldLogs();
    if (this.cleanupTimer !== null) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanupOldLogs();
    }, MS_PER_DAY);
    if (
      typeof this.cleanupTimer === 'object' &&
      this.cleanupTimer !== null &&
      'unref' in this.cleanupTimer &&
      typeof this.cleanupTimer.unref === 'function'
    ) {
      this.cleanupTimer.unref();
    }
  }

  close(): void {
    this.closed = true;
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}

export function installConsoleLogMirror(sink: BridgeFileLogSink): {
  origLog: typeof console.log;
  origWarn: typeof console.warn;
  origError: typeof console.error;
  restore(): void;
} {
  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  console.log = (...args: unknown[]) => {
    origLog(...args);
    sink.writeLine(util.format(...args));
  };
  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    sink.writeLine(util.format(...args));
  };
  console.error = (...args: unknown[]) => {
    origError(...args);
    sink.writeLine(util.format(...args));
  };

  return {
    origLog,
    origWarn,
    origError,
    restore() {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    },
  };
}
