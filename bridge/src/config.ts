import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// In dist/src/config.js -> repo root is ../../..; handle both src/ and dist/src/
function findRepoRoot(): string {
  let cur = __dirname;
  for (let i = 0; i < 5; i += 1) {
    if (fs.existsSync(path.join(cur, 'profiles')) && fs.existsSync(path.join(cur, 'app'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(__dirname, '..', '..', '..');
}

export const REPO_ROOT = findRepoRoot();

export interface BridgeConfig {
  version: string;
  host: string;
  port: number;
  publicBridgeUrl: string;
  pairingToken: string;
  pairingTokenFile: string;
  browserMode: 'persistent' | 'cdp' | 'chrome-cdp';
  browserChannel: string;
  browserProfileDir: string;
  chromePath: string;
  cdpUrl: string;
  headless: boolean;
  browserAutostart: boolean;
  sttAdapter: 'auto' | 'mock' | 'cmd' | 'http';
  sttProvider: SttProvider;
  geminiSttModel: string;
  openaiSttModel: string;
  groqSttModel: string;
  elevenlabsSttModel: string;
  geminiApiKey: string;
  openaiApiKey: string;
  groqApiKey: string;
  elevenlabsApiKey: string;
  clovaSpeechSecretKey: string;
  clovaSpeechInvokeUrl: string;
  clovaBoostings: string;
  clovaCsrClientId: string;
  clovaCsrClientSecret: string;
  showSttTime: boolean;
  quietVoiceBoost: boolean;
  whisperUrl: string;
  whisperCmd: string;
  whisperModel: string;
  whisperLang: string;
  mockSttText: string;
  promptMode: 'concise' | 'detailed';
  concisePrefix: string;
  conciseSuffix: string;
  profilesDir: string;
  defaultProfile: string;
  dataDir: string;
  suppressPairingBanner: boolean;
  authScanIntervalMs: number;
  keepAliveIntervalMin: number;
  keepAliveReload: boolean;
  keepAliveReloadHours: number;
  keepSiteConnected: boolean;
  historyLimit: number;
  promptPresubmitTimeoutMs: number;
  promptReplyStartTimeoutMs: number;
  sttTimeoutMs: number;
  promptClientIdleAbortMs: number;
  bridgeLogDir: string;
  bridgeLogFileEnabled: boolean;
  sessionCheckIntervalMin: number;
  chromeLowMemory: boolean;
  chromeMemLogMinutes: number;
  chromeIdleRestartMb: number;
  chromeIdleRestartIdleMinutes: number;
}

export type SttProvider = 'local' | 'gemini' | 'openai' | 'groq' | 'elevenlabs' | 'clova';
export const DEFAULT_STT_PROVIDER: SttProvider = 'local';
export const DEFAULT_GEMINI_STT_MODEL = 'gemini-transcribe-1';
export const GEMINI_STT_MODELS = [
  'gemini-transcribe-1',
  'gemini-3.5-flash-lite',
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;
export const DEFAULT_OPENAI_STT_MODEL = 'gpt-transcribe';
export const OPENAI_STT_MODELS = [
  'gpt-transcribe',
  'gpt-4o-mini-transcribe',
  'gpt-4o-transcribe',
  'whisper-1',
] as const;
export const DEFAULT_GROQ_STT_MODEL = 'whisper-large-v3-turbo';
export const GROQ_STT_MODELS = [
  'whisper-large-v3-turbo',
  'whisper-large-v3',
] as const;
export const DEFAULT_ELEVENLABS_STT_MODEL = 'scribe_v3';
export const ELEVENLABS_STT_MODELS = [
  'scribe_v3',
] as const;
export const DEFAULT_CLOVA_SPEECH_INVOKE_URL = 'https://clovaspeech-gw.ncloud.com';
export const DEFAULT_SHOW_STT_TIME = false;
export const DEFAULT_QUIET_VOICE_BOOST = false;

export function validateClovaSpeechInvokeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid CLOVA Speech Invoke URL: must be a valid https:// URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('CLOVA Speech Invoke URL must use https:// (refusing to send Secret Key over non-HTTPS)');
  }
  if (parsed.username || parsed.password || /^https:\/\/[^/?#]*@/i.test(trimmed)) {
    throw new Error('CLOVA Speech Invoke URL must not include a username or password');
  }
  if (parsed.search || trimmed.includes('?')) {
    throw new Error('CLOVA Speech Invoke URL must not include a query string');
  }
  if (parsed.hash || trimmed.includes('#')) {
    throw new Error('CLOVA Speech Invoke URL must not include a fragment');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin;
}

export function parseSttProvider(val: unknown, fallback: SttProvider = DEFAULT_STT_PROVIDER): SttProvider {
  if (typeof val !== 'string') return fallback;
  const lower = val.trim().toLowerCase();
  if (
    lower === 'local' ||
    lower === 'gemini' ||
    lower === 'openai' ||
    lower === 'groq' ||
    lower === 'elevenlabs' ||
    lower === 'clova'
  ) {
    return lower;
  }
  return fallback;
}

export const DEFAULT_KEEP_ALIVE_INTERVAL_MIN = 60;
export const MIN_KEEP_ALIVE_INTERVAL_MIN = 0;
export const MAX_KEEP_ALIVE_INTERVAL_MIN = 720;
export const DEFAULT_KEEP_ALIVE_RELOAD = false;
export const DEFAULT_KEEP_ALIVE_RELOAD_HOURS = 1;
export const MIN_KEEP_ALIVE_RELOAD_HOURS = 1;
export const MAX_KEEP_ALIVE_RELOAD_HOURS = 24;
export const DEFAULT_KEEP_SITE_CONNECTED = true;

export const DEFAULT_HISTORY_LIMIT = 20;
export const MIN_HISTORY_LIMIT = 1;
export const MAX_HISTORY_LIMIT = 50;

export const DEFAULT_PROMPT_PRESUBMIT_TIMEOUT_MS = 25_000;
export const DEFAULT_PROMPT_REPLY_START_TIMEOUT_MS = 50_000;
export const MIN_PROMPT_TIMEOUT_MS = 100;
export const MAX_PROMPT_TIMEOUT_MS = 300_000;

export const DEFAULT_STT_TIMEOUT_MS = 20_000;
export const MIN_STT_TIMEOUT_MS = 500;
export const MAX_STT_TIMEOUT_MS = 120_000;

export const DEFAULT_PROMPT_CLIENT_IDLE_ABORT_MS = 15_000;
export const MIN_PROMPT_CLIENT_IDLE_ABORT_MS = 200;
export const MAX_PROMPT_CLIENT_IDLE_ABORT_MS = 300_000;

export const DEFAULT_SESSION_CHECK_INTERVAL_MIN = 5;
export const MIN_SESSION_CHECK_INTERVAL_MIN = 0;
export const MAX_SESSION_CHECK_INTERVAL_MIN = 1440;

export const DEFAULT_CHROME_LOW_MEMORY = true;

export const DEFAULT_CHROME_MEM_LOG_MINUTES = 5;
export const MIN_CHROME_MEM_LOG_MINUTES = 0;
export const MAX_CHROME_MEM_LOG_MINUTES = 1440;

export const DEFAULT_CHROME_IDLE_RESTART_MB = 0;
export const MIN_CHROME_IDLE_RESTART_MB = 0;
export const MAX_CHROME_IDLE_RESTART_MB = 16384;

export const DEFAULT_CHROME_IDLE_RESTART_IDLE_MINUTES = 10;
export const MIN_CHROME_IDLE_RESTART_IDLE_MINUTES = 1;
export const MAX_CHROME_IDLE_RESTART_IDLE_MINUTES = 1440;

function parseClampedInt(val: unknown, fallback: number, min: number, max: number): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, Math.round(val)));
  }
  return fallback;
}

export function parseChromeMemLogMinutes(
  val: unknown,
  fallback = DEFAULT_CHROME_MEM_LOG_MINUTES,
): number {
  return parseClampedInt(val, fallback, MIN_CHROME_MEM_LOG_MINUTES, MAX_CHROME_MEM_LOG_MINUTES);
}

export function parseChromeIdleRestartMb(
  val: unknown,
  fallback = DEFAULT_CHROME_IDLE_RESTART_MB,
): number {
  return parseClampedInt(val, fallback, MIN_CHROME_IDLE_RESTART_MB, MAX_CHROME_IDLE_RESTART_MB);
}

export function parseChromeIdleRestartIdleMinutes(
  val: unknown,
  fallback = DEFAULT_CHROME_IDLE_RESTART_IDLE_MINUTES,
): number {
  return parseClampedInt(
    val,
    fallback,
    MIN_CHROME_IDLE_RESTART_IDLE_MINUTES,
    MAX_CHROME_IDLE_RESTART_IDLE_MINUTES,
  );
}

export function resolveBridgeLogDir(
  envLogDir?: string,
  opts?: {
    repoRoot?: string;
  },
): string {
  const raw = (envLogDir ?? '').trim();
  const root = opts?.repoRoot ?? REPO_ROOT;
  if (raw) {
    return path.isAbsolute(raw) ? raw : path.resolve(root, raw);
  }
  return path.join(root, 'bridge', 'data', 'logs');
}

export function parseSessionCheckIntervalMin(
  val: unknown,
  fallback = DEFAULT_SESSION_CHECK_INTERVAL_MIN,
): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_SESSION_CHECK_INTERVAL_MIN, Math.max(MIN_SESSION_CHECK_INTERVAL_MIN, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_SESSION_CHECK_INTERVAL_MIN, Math.max(MIN_SESSION_CHECK_INTERVAL_MIN, Math.round(val)));
  }
  return fallback;
}

export function parseSttTimeoutMs(val: unknown, fallback = DEFAULT_STT_TIMEOUT_MS): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_STT_TIMEOUT_MS, Math.max(MIN_STT_TIMEOUT_MS, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_STT_TIMEOUT_MS, Math.max(MIN_STT_TIMEOUT_MS, Math.round(val)));
  }
  return fallback;
}

export function parsePromptClientIdleAbortMs(val: unknown, fallback = DEFAULT_PROMPT_CLIENT_IDLE_ABORT_MS): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_PROMPT_CLIENT_IDLE_ABORT_MS, Math.max(MIN_PROMPT_CLIENT_IDLE_ABORT_MS, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_PROMPT_CLIENT_IDLE_ABORT_MS, Math.max(MIN_PROMPT_CLIENT_IDLE_ABORT_MS, Math.round(val)));
  }
  return fallback;
}

export function parsePromptTimeoutMs(val: unknown, fallback: number): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_PROMPT_TIMEOUT_MS, Math.max(MIN_PROMPT_TIMEOUT_MS, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_PROMPT_TIMEOUT_MS, Math.max(MIN_PROMPT_TIMEOUT_MS, Math.round(val)));
  }
  return fallback;
}

export function parseHistoryLimit(val: unknown, fallback = DEFAULT_HISTORY_LIMIT): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_HISTORY_LIMIT, Math.max(MIN_HISTORY_LIMIT, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_HISTORY_LIMIT, Math.max(MIN_HISTORY_LIMIT, Math.round(val)));
  }
  return fallback;
}

export function parseKeepAliveIntervalMin(val: unknown, fallback: number): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_KEEP_ALIVE_INTERVAL_MIN, Math.max(MIN_KEEP_ALIVE_INTERVAL_MIN, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_KEEP_ALIVE_INTERVAL_MIN, Math.max(MIN_KEEP_ALIVE_INTERVAL_MIN, Math.round(val)));
  }
  return fallback;
}

export function parseKeepAliveReloadHours(val: unknown, fallback: number): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(MAX_KEEP_ALIVE_RELOAD_HOURS, Math.max(MIN_KEEP_ALIVE_RELOAD_HOURS, Math.round(n)));
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(MAX_KEEP_ALIVE_RELOAD_HOURS, Math.max(MIN_KEEP_ALIVE_RELOAD_HOURS, Math.round(val)));
  }
  return fallback;
}

export function parseKeepAliveBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return fallback;
}

export function loadDotEnv(envFilePath: string): void {
  if (!fs.existsSync(envFilePath)) return;
  const raw = fs.readFileSync(envFilePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function validateCdpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CDP_URL: "${trimmed}"`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported CDP_URL protocol: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1') {
    throw new Error(
      `Refusing non-loopback CDP_URL host "${hostname}". CDP must bind only to 127.0.0.1, localhost, or ::1.`,
    );
  }
  return parsed.toString();
}

export function detectPublicBridgeUrl(port: number): string {
  const ifaces = os.networkInterfaces();
  const candidates: { addr: string; priority: number }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      const lower = name.toLowerCase();
      // Prefer VPN / Tailscale CGNAT range dynamically detected from OS interface
      const parts = addr.split('.').map(Number);
      const isCgnat = parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
      if (isCgnat || lower.includes('tailscale')) {
        candidates.push({ addr, priority: 1 });
      } else if (parts[0] === 192 && parts[1] === 168) {
        candidates.push({ addr, priority: 2 });
      } else if (parts[0] === 10) {
        candidates.push({ addr, priority: 3 });
      } else {
        candidates.push({ addr, priority: 4 });
      }
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const best = candidates[0]?.addr ?? '127.0.0.1';
  return `http://${best}:${port}`;
}

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val === '') return fallback;
  const lower = val.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return fallback;
}

function resolveFromRoot(p: string | undefined, fallbackRel: string): string {
  const raw = p && p.trim() ? p.trim() : fallbackRel;
  return path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw);
}

export function loadConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  const envFile = process.env.ENV_FILE || path.join(REPO_ROOT, '.env');
  loadDotEnv(envFile);

  const port = overrides.port ?? (Number.parseInt(process.env.PORT || '8788', 10) || 8788);
  const browserModeRaw = (overrides.browserMode ?? process.env.BROWSER_MODE ?? 'persistent').toLowerCase();
  let browserMode: 'persistent' | 'cdp' | 'chrome-cdp';
  if (browserModeRaw === 'cdp') {
    browserMode = 'cdp';
  } else if (browserModeRaw === 'chrome-cdp') {
    browserMode = 'chrome-cdp';
  } else {
    browserMode = 'persistent';
  }
  const rawCdpUrl = overrides.cdpUrl ?? (process.env.CDP_URL || 'http://127.0.0.1:9222');
  const cdpUrl =
    browserMode === 'cdp' || browserMode === 'chrome-cdp' ? validateCdpUrl(rawCdpUrl) : rawCdpUrl;

  const sttRaw = (overrides.sttAdapter ?? process.env.STT_ADAPTER ?? 'auto').toLowerCase();
  const sttAdapter: 'auto' | 'mock' | 'cmd' | 'http' =
    sttRaw === 'mock' ? 'mock' : sttRaw === 'http' ? 'http' : sttRaw === 'cmd' ? 'cmd' : 'auto';

  const modeRaw = (overrides.promptMode ?? process.env.PROMPT_MODE ?? 'concise').toLowerCase();
  const promptMode: 'concise' | 'detailed' = modeRaw === 'detailed' ? 'detailed' : 'concise';

  const publicUrlEnv = (overrides.publicBridgeUrl ?? process.env.PUBLIC_BRIDGE_URL ?? '').trim();

  return {
    version: '0.1.0',
    host: overrides.host ?? (process.env.HOST || '0.0.0.0'),
    port,
    publicBridgeUrl: publicUrlEnv || detectPublicBridgeUrl(port),
    pairingToken: overrides.pairingToken ?? (process.env.PAIRING_TOKEN || '').trim(),
    pairingTokenFile: overrides.pairingTokenFile ?? resolveFromRoot(process.env.PAIRING_TOKEN_FILE, 'bridge/.pairing-token'),
    browserMode,
    browserChannel: overrides.browserChannel ?? (process.env.BROWSER_CHANNEL || '').trim(),
    browserProfileDir: overrides.browserProfileDir ?? resolveFromRoot(process.env.BROWSER_PROFILE_DIR, 'browser-profile'),
    chromePath: overrides.chromePath ?? (process.env.CHROME_PATH || '').trim(),
    cdpUrl,
    headless: overrides.headless ?? parseBool(process.env.HEADLESS, false),
    browserAutostart: overrides.browserAutostart ?? parseBool(process.env.BROWSER_AUTOSTART, true),
    sttAdapter,
    sttProvider:
      overrides.sttProvider !== undefined
        ? parseSttProvider(overrides.sttProvider, DEFAULT_STT_PROVIDER)
        : parseSttProvider(process.env.STT_PROVIDER, DEFAULT_STT_PROVIDER),
    geminiSttModel:
      (overrides.geminiSttModel ?? process.env.GEMINI_STT_MODEL ?? DEFAULT_GEMINI_STT_MODEL).trim() ||
      DEFAULT_GEMINI_STT_MODEL,
    openaiSttModel:
      (overrides.openaiSttModel ?? process.env.OPENAI_STT_MODEL ?? DEFAULT_OPENAI_STT_MODEL).trim() ||
      DEFAULT_OPENAI_STT_MODEL,
    groqSttModel:
      (overrides.groqSttModel ?? process.env.GROQ_STT_MODEL ?? DEFAULT_GROQ_STT_MODEL).trim() ||
      DEFAULT_GROQ_STT_MODEL,
    elevenlabsSttModel:
      (overrides.elevenlabsSttModel ?? process.env.ELEVENLABS_STT_MODEL ?? DEFAULT_ELEVENLABS_STT_MODEL).trim() ||
      DEFAULT_ELEVENLABS_STT_MODEL,
    geminiApiKey: (overrides.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '').trim(),
    openaiApiKey: (overrides.openaiApiKey ?? process.env.OPENAI_API_KEY ?? '').trim(),
    groqApiKey: (overrides.groqApiKey ?? process.env.GROQ_API_KEY ?? '').trim(),
    elevenlabsApiKey: (overrides.elevenlabsApiKey ?? process.env.ELEVENLABS_API_KEY ?? '').trim(),
    clovaSpeechSecretKey: (overrides.clovaSpeechSecretKey ?? process.env.CLOVA_SPEECH_SECRET_KEY ?? '').trim(),
    clovaSpeechInvokeUrl:
      (overrides.clovaSpeechInvokeUrl ?? process.env.CLOVA_SPEECH_INVOKE_URL ?? '').trim() ||
      DEFAULT_CLOVA_SPEECH_INVOKE_URL,
    clovaBoostings: (overrides.clovaBoostings ?? process.env.CLOVA_SPEECH_BOOSTINGS ?? '').trim(),
    clovaCsrClientId: (overrides.clovaCsrClientId ?? process.env.CLOVA_CSR_CLIENT_ID ?? '').trim(),
    clovaCsrClientSecret: (overrides.clovaCsrClientSecret ?? process.env.CLOVA_CSR_CLIENT_SECRET ?? '').trim(),
    showSttTime:
      overrides.showSttTime !== undefined
        ? parseKeepAliveBool(overrides.showSttTime, DEFAULT_SHOW_STT_TIME)
        : parseKeepAliveBool(process.env.SHOW_STT_TIME, DEFAULT_SHOW_STT_TIME),
    quietVoiceBoost:
      overrides.quietVoiceBoost !== undefined
        ? parseKeepAliveBool(overrides.quietVoiceBoost, DEFAULT_QUIET_VOICE_BOOST)
        : parseKeepAliveBool(process.env.QUIET_VOICE_BOOST, DEFAULT_QUIET_VOICE_BOOST),
    whisperUrl: (overrides.whisperUrl ?? process.env.WHISPER_URL ?? '').trim(),
    whisperCmd: overrides.whisperCmd ?? (process.env.WHISPER_CMD || '').trim(),
    whisperModel: overrides.whisperModel ?? (process.env.WHISPER_MODEL || 'base').trim(),
    whisperLang: overrides.whisperLang ?? (process.env.WHISPER_LANG || 'auto').trim(),
    mockSttText: overrides.mockSttText ?? (process.env.MOCK_STT_TEXT || '').trim(),
    promptMode,
    concisePrefix: overrides.concisePrefix ?? (process.env.CONCISE_PREFIX ?? ''),
    conciseSuffix: overrides.conciseSuffix ?? (process.env.CONCISE_SUFFIX ?? ''),
    profilesDir: overrides.profilesDir ?? resolveFromRoot(process.env.PROFILES_DIR, 'profiles'),
    defaultProfile: overrides.defaultProfile ?? (process.env.DEFAULT_PROFILE || 'auto').trim(),
    dataDir: overrides.dataDir ?? resolveFromRoot(process.env.DATA_DIR, 'data'),
    suppressPairingBanner: overrides.suppressPairingBanner ?? parseBool(process.env.SUPPRESS_PAIRING_BANNER, false),
    authScanIntervalMs: overrides.authScanIntervalMs ?? 3000,
    keepAliveIntervalMin:
      overrides.keepAliveIntervalMin !== undefined
        ? parseKeepAliveIntervalMin(overrides.keepAliveIntervalMin, DEFAULT_KEEP_ALIVE_INTERVAL_MIN)
        : parseKeepAliveIntervalMin(process.env.KEEP_ALIVE_INTERVAL_MIN, DEFAULT_KEEP_ALIVE_INTERVAL_MIN),
    keepAliveReload:
      overrides.keepAliveReload !== undefined
        ? parseKeepAliveBool(overrides.keepAliveReload, DEFAULT_KEEP_ALIVE_RELOAD)
        : parseKeepAliveBool(process.env.KEEP_ALIVE_RELOAD, DEFAULT_KEEP_ALIVE_RELOAD),
    keepAliveReloadHours:
      overrides.keepAliveReloadHours !== undefined
        ? parseKeepAliveReloadHours(overrides.keepAliveReloadHours, DEFAULT_KEEP_ALIVE_RELOAD_HOURS)
        : parseKeepAliveReloadHours(process.env.KEEP_ALIVE_RELOAD_HOURS, DEFAULT_KEEP_ALIVE_RELOAD_HOURS),
    keepSiteConnected:
      overrides.keepSiteConnected !== undefined
        ? parseKeepAliveBool(overrides.keepSiteConnected, DEFAULT_KEEP_SITE_CONNECTED)
        : parseKeepAliveBool(process.env.KEEP_SITE_CONNECTED, DEFAULT_KEEP_SITE_CONNECTED),
    historyLimit:
      overrides.historyLimit !== undefined
        ? parseHistoryLimit(overrides.historyLimit, DEFAULT_HISTORY_LIMIT)
        : parseHistoryLimit(process.env.HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT),
    promptPresubmitTimeoutMs:
      overrides.promptPresubmitTimeoutMs !== undefined
        ? parsePromptTimeoutMs(overrides.promptPresubmitTimeoutMs, DEFAULT_PROMPT_PRESUBMIT_TIMEOUT_MS)
        : parsePromptTimeoutMs(process.env.PROMPT_PRESUBMIT_TIMEOUT_MS, DEFAULT_PROMPT_PRESUBMIT_TIMEOUT_MS),
    promptReplyStartTimeoutMs:
      overrides.promptReplyStartTimeoutMs !== undefined
        ? parsePromptTimeoutMs(overrides.promptReplyStartTimeoutMs, DEFAULT_PROMPT_REPLY_START_TIMEOUT_MS)
        : parsePromptTimeoutMs(process.env.PROMPT_REPLY_START_TIMEOUT_MS, DEFAULT_PROMPT_REPLY_START_TIMEOUT_MS),
    sttTimeoutMs:
      overrides.sttTimeoutMs !== undefined
        ? parseSttTimeoutMs(overrides.sttTimeoutMs, DEFAULT_STT_TIMEOUT_MS)
        : parseSttTimeoutMs(process.env.STT_TIMEOUT_MS, DEFAULT_STT_TIMEOUT_MS),
    promptClientIdleAbortMs:
      overrides.promptClientIdleAbortMs !== undefined
        ? parsePromptClientIdleAbortMs(overrides.promptClientIdleAbortMs, DEFAULT_PROMPT_CLIENT_IDLE_ABORT_MS)
        : parsePromptClientIdleAbortMs(process.env.PROMPT_CLIENT_IDLE_ABORT_MS, DEFAULT_PROMPT_CLIENT_IDLE_ABORT_MS),
    bridgeLogDir: overrides.bridgeLogDir ?? resolveBridgeLogDir(process.env.BRIDGE_LOG_DIR),
    bridgeLogFileEnabled:
      overrides.bridgeLogFileEnabled ?? parseBool(process.env.BRIDGE_LOG_FILE_ENABLED, true),
    sessionCheckIntervalMin:
      overrides.sessionCheckIntervalMin !== undefined
        ? parseSessionCheckIntervalMin(overrides.sessionCheckIntervalMin, DEFAULT_SESSION_CHECK_INTERVAL_MIN)
        : parseSessionCheckIntervalMin(process.env.SESSION_CHECK_INTERVAL_MIN, DEFAULT_SESSION_CHECK_INTERVAL_MIN),
    chromeLowMemory:
      overrides.chromeLowMemory ?? parseBool(process.env.CHROME_LOW_MEMORY, DEFAULT_CHROME_LOW_MEMORY),
    chromeMemLogMinutes:
      overrides.chromeMemLogMinutes !== undefined
        ? parseChromeMemLogMinutes(overrides.chromeMemLogMinutes, DEFAULT_CHROME_MEM_LOG_MINUTES)
        : parseChromeMemLogMinutes(process.env.CHROME_MEM_LOG_MINUTES, DEFAULT_CHROME_MEM_LOG_MINUTES),
    chromeIdleRestartMb:
      overrides.chromeIdleRestartMb !== undefined
        ? parseChromeIdleRestartMb(overrides.chromeIdleRestartMb, DEFAULT_CHROME_IDLE_RESTART_MB)
        : parseChromeIdleRestartMb(process.env.CHROME_IDLE_RESTART_MB, DEFAULT_CHROME_IDLE_RESTART_MB),
    chromeIdleRestartIdleMinutes:
      overrides.chromeIdleRestartIdleMinutes !== undefined
        ? parseChromeIdleRestartIdleMinutes(
            overrides.chromeIdleRestartIdleMinutes,
            DEFAULT_CHROME_IDLE_RESTART_IDLE_MINUTES,
          )
        : parseChromeIdleRestartIdleMinutes(
            process.env.CHROME_IDLE_RESTART_IDLE_MINUTES,
            DEFAULT_CHROME_IDLE_RESTART_IDLE_MINUTES,
          ),
  };
}
