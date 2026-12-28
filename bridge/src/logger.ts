const SENSITIVE_KEY_RE = /pass|pwd|otp|totp|code|token|secret|pin|authorization|cookie|apikey|api_key|x-goog-api-key/i;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const X_GOOG_KEY_RE = /(x-goog-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi;

function redactString(value: string): string {
  return value.replace(BEARER_RE, '$1[REDACTED]').replace(X_GOOG_KEY_RE, '$1[REDACTED]');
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
