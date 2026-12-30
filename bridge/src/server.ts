import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { AudioDecodeError, decodeUploadedAudioToWav } from './audio-decode.js';
import { extractBearerFromHeader, loadOrCreatePairingToken, verifyBearerToken, type PairingTokenResult } from './auth-token.js';
import { BookmarkStore, type Bookmark } from './bookmarks.js';
import {
  ALLOWED_REMOTE_KEYS,
  BrowserController,
  MAX_SESSIONS,
  PromptCancelledError,
  PromptPageNotReadyError,
  PromptSubmitFailedError,
  PromptTimeoutError,
  SessionNotFoundError,
  type AuthState,
  type BridgePhase,
  type BrowserSessionSnapshot,
} from './browser.js';
import { parseCdpPort, usesCdpConnection, usesManagedChromeCdp } from './chrome-cdp.js';
import {
  ChromeMemoryMonitor,
  measureChromeMemory,
  type ChromeMemoryMeasureFn,
  type ChromeMemoryMonitorClock,
} from './chrome-mem.js';
import { parseHistoryLimit, type BridgeConfig, type SttProvider } from './config.js';
import { HistoryStore, normalizeSiteKey } from './history.js';
import { KeepAliveScheduler, sanitizeKeepAliveError, type KeepAliveClock } from './keepalive.js';
import type { Logger } from './logger.js';
import {
  deleteCustomProfile,
  loadProfiles,
  ProfileValidationError,
  resolveSiteDisplayLabel,
  saveCustomProfile,
  selectProfile,
  type SaveCustomProfileInput,
  type SiteProfile,
} from './profiles.js';
import { PromptProgressTracker } from './prompt-progress.js';
import { processQuietVoiceWav } from './quiet-voice.js';
import { SessionMonitor, type SessionMonitorClock } from './session-monitor.js';
import {
  SettingsStore,
  SettingsValidationError,
  type BridgeSettings,
  type BridgeSettingsPatch,
} from './settings.js';
import {
  ClovaSttAdapter,
  createSttAdapter,
  ElevenLabsSttAdapter,
  GeminiSttAdapter,
  GroqSttAdapter,
  isEmptyTranscriptError,
  OpenAiSttAdapter,
  resolveVoiceLang,
  sanitizeSttTranscript,
  SttAbortedError,
  SttNoResponseError,
  type SttAdapter,
} from './stt.js';
import {
  cleanAnswerText,
  isBlankOrInternalUrl,
  normalizeUrl,
  paginateForHud,
  tryNormalizeRestorableUrl,
} from './text.js';
import { analyzeWavPcm } from './wav.js';

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

export interface BridgeServerOptions {
  keepAliveClock?: KeepAliveClock;
  sessionCheckClock?: SessionMonitorClock;
  chromeMemClock?: ChromeMemoryMonitorClock;
  chromeMemMeasure?: ChromeMemoryMeasureFn;
  sttFetch?: typeof fetch;
  navigationTimeoutMs?: number;
  sseDisconnectGraceMs?: number;
  promptClientIdleAbortMs?: number;
  promptCancelWaitMs?: number;
}

interface ActivePromptRun {
  gen: number;
  sessionId: string | null;
  progressReqId: number;
  controller: AbortController;
  donePromise: Promise<void>;
  resolveDone: () => void;
  usedProgressPolling: boolean;
  lastProgressPollAt: number;
  idleTimer: ReturnType<typeof setInterval> | null;
  abortedReason: string | null;
}

export interface SessionSummary {
  sessionId: string;
  url: string;
  title: string;
  active: boolean;
  profile: string;
  profileDisplay: string;
  authRequired: boolean;
  authKind: AuthState['kind'];
  busy: boolean;
  createdAt: number;
  lastUsedAt: number;
}

interface NavigateResult {
  ok: true;
  sessionId: string | null;
  url: string;
  title: string;
  activeProfile: string;
  activeProfileDisplay: string;
  authRequired: boolean;
  auth: AuthState;
  skipped?: boolean;
}

export interface BridgeServerHandle {
  server: http.Server;
  port: number;
  token: string;
  tokenSource: PairingTokenResult['source'];
  browser: BrowserController;
  stt: SttAdapter;
  keepAlive: KeepAliveScheduler;
  sessionMonitor: SessionMonitor;
  chromeMemoryMonitor: ChromeMemoryMonitor;
  settings: SettingsStore;
  reloadProfiles(): SiteProfile[];
  getProfiles(): SiteProfile[];
  waitForStartupRestore(): Promise<void>;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25 MB for audio uploads
const AUTH_WINDOW_MS = 60_000;
const MAX_AUTH_FAILURES_PER_WINDOW = 20;

export function isQuietPollingRequest(method: string | undefined, pathname: string): boolean {
  if ((method || '').toUpperCase() !== 'GET') return false;
  return (
    pathname === '/api/screenshot' ||
    pathname === '/api/browser/screenshot' ||
    pathname === '/api/status' ||
    pathname === '/api/events' ||
    pathname.startsWith('/api/events/')
  );
}

function setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, If-None-Match, X-Evwt-Lang, X-Evwt-Mode, X-Evwt-Profile, X-Evwt-Session, X-Evwt-Boost, X-Evwt-Spk, X-Evwt-Audio-Format, X-Evwt-Audio-Fallback',
  );
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export function computeScreenshotEtag(png: Buffer | Uint8Array): string {
  const digest = crypto.createHash('sha1').update(png).digest('hex');
  return `"${digest}"`;
}

export function etagMatchesIfNoneMatch(
  ifNoneMatchHeader: string | string[] | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader) return false;
  const rawList = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader : [ifNoneMatchHeader];
  const normalizeWeak = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2).trim() : tag);
  const normalizedTarget = normalizeWeak(etag.trim());

  for (const raw of rawList) {
    for (const part of raw.split(',')) {
      const candidate = part.trim();
      if (!candidate) continue;
      if (candidate === '*') return true;
      if (normalizeWeak(candidate) === normalizedTarget) return true;
    }
  }
  return false;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readRawBodyTimed(req: http.IncomingMessage): Promise<{ buffer: Buffer; uploadRecvMs: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let firstByteAt: number | null = null;
    req.on('data', (chunk: Buffer) => {
      if (firstByteAt === null) {
        firstByteAt = performance.now();
      }
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const uploadRecvMs = firstByteAt !== null ? Math.max(0, Math.round(performance.now() - firstByteAt)) : 0;
      resolve({ buffer: Buffer.concat(chunks), uploadRecvMs });
    });
    req.on('error', reject);
  });
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return readRawBodyTimed(req).then((res) => res.buffer);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const raw = await readRawBody(req);
  if (raw.byteLength === 0) return {} as T;
  return JSON.parse(raw.toString('utf8')) as T;
}

export const LEGACY_DEFAULT_CONCISE_SUFFIX = 'Answer concisely in 3 short sentences, plain text.';
export const DEFAULT_CONCISE_SUFFIX_KO =
  '표나 마크다운 쓰지 말고, 핵심만 한국어 평문 3문장 이내로 아주 짧게 답해줘.';
export const DEFAULT_CONCISE_SUFFIX_EN =
  'No tables or markdown. Answer concisely in 3 short plain-text sentences.';

export function resolveConciseSuffix(question: string, savedConciseSuffix: string): string {
  const trimmed = savedConciseSuffix.trim();
  if (!trimmed || trimmed === LEGACY_DEFAULT_CONCISE_SUFFIX) {
    return /[가-힣]/.test(question) ? DEFAULT_CONCISE_SUFFIX_KO : DEFAULT_CONCISE_SUFFIX_EN;
  }
  return trimmed;
}

export function formatPromptText(
  rawText: string,
  settings: Pick<BridgeSettings, 'promptMode' | 'concisePrefix' | 'conciseSuffix'>,
  modeOverride?: string,
): string {
  const trimmedQuestion = rawText.trim();
  const mode = modeOverride === 'detailed' || modeOverride === 'concise' ? modeOverride : settings.promptMode;
  if (mode !== 'concise') return trimmedQuestion;
  const suffix = resolveConciseSuffix(trimmedQuestion, settings.conciseSuffix);
  const parts = [settings.concisePrefix.trim(), trimmedQuestion, suffix].filter(Boolean);
  return parts.join('\n\n');
}

export function resolveVoiceBoost(
  queryParam: string | null,
  headerParam: string | string[] | undefined,
  savedDefault: boolean,
): boolean {
  const parseFlag = (raw: string | string[] | null | undefined): boolean | null => {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val !== 'string') return null;
    const lower = val.trim().toLowerCase();
    if (lower === '1' || lower === 'true') return true;
    if (lower === '0' || lower === 'false') return false;
    return null;
  };
  const fromQuery = parseFlag(queryParam);
  if (fromQuery !== null) return fromQuery;
  const fromHeader = parseFlag(headerParam);
  if (fromHeader !== null) return fromHeader;
  return savedDefault;
}

export const VOICE_STT_PROVIDERS: readonly SttProvider[] = [
  'local',
  'gemini',
  'openai',
  'groq',
  'elevenlabs',
  'clova',
];

export type VoiceSttChoice =
  | { kind: 'none' }
  | { kind: 'override'; provider: SttProvider }
  | { kind: 'invalid' };

export function sanitizeSingleLineLogValue(raw: string, maxLen = 256): string {
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const SPEAKER_DIAG_RE =
  /^self:(\d+),other:(\d+),unknown:(\d+)(?:;dir:([A-Za-z0-9.,=_-]*))?(?:;mode:(filtered|unfiltered))?$/;
const SPEAKER_DIR_ENTRY_RE = /^(-?\d+(?:\.\d+)?|null|overflow)=(\d+)$/;

export function formatSpeakerLogLine(rawSpk: string, opts?: { reason?: string }): string | null {
  const cleaned = sanitizeSingleLineLogValue(rawSpk, 256);
  if (!cleaned) return null;
  const match = SPEAKER_DIAG_RE.exec(cleaned);
  if (match) {
    const selfCount = Number.parseInt(match[1]!, 10);
    const otherCount = Number.parseInt(match[2]!, 10);
    const unknownCount = Number.parseInt(match[3]!, 10);
    const dirRaw = match[4] ?? '';
    const mode = match[5] ?? null;
    let dirFormatted = '{}';
    if (dirRaw && dirRaw !== 'none') {
      const pairs: string[] = [];
      for (const entry of dirRaw.split(',').slice(0, 32)) {
        const entryMatch = SPEAKER_DIR_ENTRY_RE.exec(entry);
        if (entryMatch) {
          pairs.push(`${entryMatch[1]}:${entryMatch[2]}`);
        }
      }
      dirFormatted = `{${pairs.join(', ')}}`;
    }
    let line = `[speaker] self=${selfCount} other=${otherCount} unknown=${unknownCount} dir=${dirFormatted}`;
    if (mode) {
      line += ` mode=${mode}`;
    }
    if (opts?.reason === 'zero_self_frames' || (selfCount === 0 && !mode)) {
      line += ' (0 self frames)';
    } else if (opts?.reason === 'short_audio') {
      line += ' (short audio, skipped STT)';
    }
    return line;
  }
  let line = `[speaker] ${cleaned}`;
  if (opts?.reason === 'zero_self_frames' && !line.includes('0 self frames')) {
    line += ' (0 self frames)';
  }
  return line;
}

export function formatTimingLogLine(rawTiming: string): string | null {
  const cleaned = sanitizeSingleLineLogValue(rawTiming, 256);
  if (!cleaned) return null;
  return `[timing] ${cleaned}`;
}

/** Per-request whisper-mode STT override. Only applies when boost is enabled and boostStt is present. */
export function resolveVoiceSttOverride(boostEnabled: boolean, raw: string | null | undefined): VoiceSttChoice {
  if (!boostEnabled || raw === null || raw === undefined) return { kind: 'none' };
  const v = raw.trim().toLowerCase();
  const found = VOICE_STT_PROVIDERS.find((p) => p === v);
  return found ? { kind: 'override', provider: found } : { kind: 'invalid' };
}

function resolveSessionIdParam(
  req: http.IncomingMessage,
  reqUrl: URL,
  bodySessionId?: unknown,
): string | undefined {
  if (typeof bodySessionId === 'string' && bodySessionId.trim()) {
    return bodySessionId.trim();
  }
  const fromQuery = reqUrl.searchParams.get('sessionId');
  if (fromQuery && fromQuery.trim()) {
    return fromQuery.trim();
  }
  const fromHeader = String(req.headers['x-evwt-session'] || '').trim();
  return fromHeader || undefined;
}

export async function createBridgeServer(
  config: BridgeConfig,
  logger: Logger,
  opts?: BridgeServerOptions,
): Promise<BridgeServerHandle> {
  const { token, source: tokenSource } = loadOrCreatePairingToken(config);
  let profiles: SiteProfile[] = loadProfiles(config.profilesDir);
  const localStt = createSttAdapter(config);
  const browser = new BrowserController(config, logger, { navigationTimeoutMs: opts?.navigationTimeoutMs });
  const bookmarks = new BookmarkStore(config.dataDir);
  const settings = new SettingsStore(config.dataDir, config);
  const history = new HistoryStore(50, config.dataDir);
  const promptProgress = new PromptProgressTracker();
  const tempDir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(tempDir, { recursive: true });

  const resolveActiveStt = (
    providerOverride?: SttProvider,
  ): { provider: SttProvider; model: string; adapter: SttAdapter } => {
    const s = { ...settings.get() };
    if (providerOverride) s.sttProvider = providerOverride;
    const secrets = settings.getSttSecrets();
    const cloudTimeoutMs = config.sttTimeoutMs;
    if (s.sttProvider === 'gemini') {
      return {
        provider: 'gemini',
        model: s.geminiSttModel,
        adapter: new GeminiSttAdapter(s.geminiSttModel, secrets.geminiApiKey, cloudTimeoutMs, opts?.sttFetch),
      };
    }
    if (s.sttProvider === 'openai') {
      return {
        provider: 'openai',
        model: s.openaiSttModel,
        adapter: new OpenAiSttAdapter(s.openaiSttModel, secrets.openaiApiKey, cloudTimeoutMs, opts?.sttFetch),
      };
    }
    if (s.sttProvider === 'groq') {
      return {
        provider: 'groq',
        model: s.groqSttModel,
        adapter: new GroqSttAdapter(s.groqSttModel, secrets.groqApiKey, cloudTimeoutMs, opts?.sttFetch),
      };
    }
    if (s.sttProvider === 'elevenlabs') {
      return {
        provider: 'elevenlabs',
        model: s.elevenlabsSttModel,
        adapter: new ElevenLabsSttAdapter(
          s.elevenlabsSttModel,
          secrets.elevenlabsApiKey,
          cloudTimeoutMs,
          opts?.sttFetch,
        ),
      };
    }
    if (s.sttProvider === 'clova') {
      return {
        provider: 'clova',
        model: '',
        adapter: new ClovaSttAdapter({
          speechSecretKey: secrets.clovaSpeechSecretKey,
          speechInvokeUrl: s.clovaSpeechInvokeUrl,
          boostings: s.clovaBoostings,
          csrClientId: secrets.clovaCsrClientId,
          csrClientSecret: secrets.clovaCsrClientSecret,
          timeoutMs: cloudTimeoutMs,
          fetchImpl: opts?.sttFetch,
        }),
      };
    }
    return {
      provider: 'local',
      model: config.whisperModel,
      adapter: localStt,
    };
  };

  let selectedProfileName = config.defaultProfile || 'auto';
  function reloadProfiles(): SiteProfile[] {
    profiles = loadProfiles(config.profilesDir);
    if (selectedProfileName !== 'auto' && !profiles.some((p) => p.name === selectedProfileName)) {
      selectedProfileName = 'auto';
    }
    return profiles;
  }
  let currentPhase: BridgePhase = 'idle';
  let currentMessage = 'Ready';
  let currentAuth: AuthState = { required: false, kind: null, fields: [] };
  let promptBusy = false;
  let promptGenSeq = 0;
  let activePrompt: ActivePromptRun | null = null;
  let sseDisconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const sseDisconnectGraceMs = opts?.sseDisconnectGraceMs ?? 5_000;
  const promptClientIdleAbortMs = opts?.promptClientIdleAbortMs ?? config.promptClientIdleAbortMs;
  const promptCancelWaitMs = opts?.promptCancelWaitMs ?? 3_000;
  let activeBrowserOps = 0;
  let idleRestartInFlight = false;
  let keepAliveInFlight: Promise<string> | null = null;
  let lastSttDurationMs: number | null = null;
  let lastSttProvider: SttProvider | null = null;
  let currentVoiceStt: { durationMs: number; provider: SttProvider } | null = null;
  let currentPromptTranscript: string | null = null;
  let closing = false;
  let latestNavId = 0;
  let inFlightNavOp: { url: string; navId: number; promise: Promise<NavigateResult> } | null = null;
  let startupRestorePromise: Promise<void> | null = null;
  const sessionClockNow = () => (opts?.sessionCheckClock ? opts.sessionCheckClock.now() : Date.now());
  const bridgeStartedAt = sessionClockNow();
  let lastSuccessfulPromptAt: number | null = null;

  const isUserBusy = () => promptBusy || activeBrowserOps > 0 || idleRestartInFlight || browser.hasAnyBusySession();
  const clearSseDisconnectGraceTimer = () => {
    if (sseDisconnectGraceTimer !== null) {
      clearTimeout(sseDisconnectGraceTimer);
      sseDisconnectGraceTimer = null;
    }
  };

  const abortActivePrompt = async (
    reason: string,
    abortOpts?: { sessionId?: string | null; gen?: number; waitMs?: number },
  ): Promise<boolean> => {
    const target = activePrompt;
    if (!target) return false;
    if (abortOpts?.gen !== undefined && target.gen !== abortOpts.gen) return false;
    if (abortOpts?.sessionId && target.sessionId && target.sessionId !== abortOpts.sessionId) return false;
    if (target.idleTimer !== null) {
      clearInterval(target.idleTimer);
      target.idleTimer = null;
    }
    if (!target.abortedReason) {
      target.abortedReason = reason;
      logger.debug('Aborting in-flight prompt', {
        gen: target.gen,
        sessionId: target.sessionId,
        reason,
      });
      target.controller.abort(new PromptCancelledError(reason));
      promptProgress.finish(target.progressReqId, { phase: 'error', clearText: true });
    }
    const waitMs = abortOpts?.waitMs ?? promptCancelWaitMs;
    if (waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        target.donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
    }
    return true;
  };

  const beginPromptRun = async (
    sessionId: string | null,
    initialPhase: BridgePhase,
  ): Promise<ActivePromptRun> => {
    if (activePrompt) {
      await abortActivePrompt('superseded', { waitMs: promptCancelWaitMs });
    }
    const gen = ++promptGenSeq;
    const controller = new AbortController();
    const progressReqId = promptProgress.begin(sessionId, initialPhase);
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const run: ActivePromptRun = {
      gen,
      sessionId,
      progressReqId,
      controller,
      donePromise,
      resolveDone,
      usedProgressPolling: false,
      lastProgressPollAt: Date.now(),
      idleTimer: null,
      abortedReason: null,
    };
    const pollCheckMs = Math.min(250, Math.max(25, Math.floor(promptClientIdleAbortMs / 4)));
    run.idleTimer = setInterval(() => {
      if (activePrompt?.gen !== run.gen || run.controller.signal.aborted) {
        if (run.idleTimer !== null) {
          clearInterval(run.idleTimer);
          run.idleTimer = null;
        }
        return;
      }
      if (run.usedProgressPolling && Date.now() - run.lastProgressPollAt >= promptClientIdleAbortMs) {
        void abortActivePrompt('client_poll_idle', { gen: run.gen, waitMs: 0 });
      }
    }, pollCheckMs);
    if (typeof run.idleTimer === 'object' && run.idleTimer !== null && 'unref' in run.idleTimer && typeof run.idleTimer.unref === 'function') {
      run.idleTimer.unref();
    }
    activePrompt = run;
    promptBusy = true;
    return run;
  };

  const endPromptRun = (run: ActivePromptRun): void => {
    if (run.idleTimer !== null) {
      clearInterval(run.idleTimer);
      run.idleTimer = null;
    }
    if (activePrompt?.gen === run.gen) {
      activePrompt = null;
      promptBusy = false;
      currentPromptTranscript = null;
      currentVoiceStt = null;
    }
    run.resolveDone();
  };

  const isRunCurrent = (run: ActivePromptRun): boolean =>
    activePrompt?.gen === run.gen && !run.controller.signal.aborted;

  const waitForKeepAlive = async (maxWaitMs = 5_000, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw new PromptCancelledError();
    }
    const task = keepAliveInFlight;
    if (!task) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      rejectAbort?.(new PromptCancelledError());
    };
    let rejectAbort: ((err: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      await Promise.race([
        task.catch(() => {}),
        abortPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
          if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  };

  function selectProfileForUrls(
    url: string,
    requestedUrl?: string | null,
    profileName: string = selectedProfileName,
  ): SiteProfile {
    let profile = selectProfile(profiles, url, profileName);
    if (profile.name === 'generic' && requestedUrl && requestedUrl !== url) {
      // Label tabs parked on an SSO/login host by the site they were opened for.
      profile = selectProfile(profiles, requestedUrl, profileName);
    }
    return profile;
  }

  function resolveDisplayLabel(profile: SiteProfile, url: string, requestedUrl?: string | null): string {
    return resolveSiteDisplayLabel({
      profile,
      url,
      requestedUrl,
      bookmarks: bookmarks.list(),
    });
  }

  function enrichSessionSnapshot(snap: BrowserSessionSnapshot): SessionSummary {
    const profile = selectProfileForUrls(snap.url, snap.requestedUrl);
    return {
      sessionId: snap.sessionId,
      url: snap.url,
      title: snap.title,
      active: snap.active,
      profile: profile.name,
      profileDisplay: resolveDisplayLabel(profile, snap.url, snap.requestedUrl),
      authRequired: snap.authState.required,
      authKind: snap.authState.kind,
      busy: snap.busy,
      createdAt: snap.createdAt,
      lastUsedAt: snap.lastUsedAt,
    };
  }

  async function buildSessionListPayload(): Promise<{
    sessions: SessionSummary[];
    activeSessionId: string | null;
    maxSessions: number;
  }> {
    const snaps = await browser.listSessions();
    const sessions = snaps.map(enrichSessionSnapshot);
    const activeSessionId = browser.getActiveSessionId();
    return { sessions, activeSessionId, maxSessions: MAX_SESSIONS };
  }

  const sseClients = new Set<http.ServerResponse>();
  const authFailures = new Map<string, RateLimitEntry>();

  function emitPhase(
    phase: BridgePhase,
    message: string,
    extra?: { code?: string; sttProvider?: SttProvider },
  ): void {
    currentPhase = phase;
    currentMessage = message;
    const payloadObj: Record<string, unknown> = {
      phase,
      message,
      activeSessionId: browser.getActiveSessionId(),
      ts: new Date().toISOString(),
    };
    if (extra?.code) {
      payloadObj.code = extra.code;
    }
    if (extra?.sttProvider) {
      payloadObj.sttProvider = extra.sttProvider;
    }
    if (currentVoiceStt) {
      payloadObj.sttDurationMs = currentVoiceStt.durationMs;
      payloadObj.sttProvider = currentVoiceStt.provider;
    }
    if (currentPromptTranscript) {
      payloadObj.transcript = currentPromptTranscript;
    }
    const payload = JSON.stringify(payloadObj);
    for (const client of sseClients) {
      try {
        client.write(`event: status\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  async function emitSessions(): Promise<void> {
    if (sseClients.size === 0) return;
    try {
      const list = await buildSessionListPayload();
      const payload = JSON.stringify({ ...list, ts: new Date().toISOString() });
      for (const client of sseClients) {
        try {
          client.write(`event: sessions\ndata: ${payload}\n\n`);
        } catch {
          sseClients.delete(client);
        }
      }
    } catch {
      // ignore SSE broadcast errors
    }
  }

  const initialSettings = settings.get();
  const keepAlive = new KeepAliveScheduler(
    {
      intervalMin: initialSettings.keepAliveIntervalMin,
      reload: initialSettings.keepAliveReload,
      reloadHours: initialSettings.keepAliveReloadHours,
    },
    {
      runPing: () => {
        if (isUserBusy() || keepAliveInFlight) {
          return Promise.resolve('skipped:busy');
        }
        if (!browser.isRunning()) {
          return Promise.resolve('skipped:not-ready');
        }
        const task = (async (): Promise<string> => {
          try {
            const sessions = await browser.listSessions();
            const candidates = sessions.filter((s) => !isBlankOrInternalUrl(s.url) && !s.busy);
            if (candidates.length === 0) {
              return 'skipped:not-ready';
            }
            let okCount = 0;
            let skippedAuth = 0;
            let lastError: string | null = null;
            for (const s of candidates) {
              if (await browser.isOnCloudflareChallenge(s.sessionId)) {
                skippedAuth += 1;
                continue;
              }
              const profile = selectProfile(profiles, s.url, selectedProfileName);
              const preAuth = await browser.scanAuth(profile, s.sessionId);
              if (preAuth.required) {
                skippedAuth += 1;
                if (s.active) currentAuth = preAuth;
                continue;
              }
              const res = await browser.keepAlivePing(profile, 8000, s.sessionId);
              if (!res.ok) {
                lastError = sanitizeKeepAliveError(res.error);
                continue;
              }
              const postAuth = await browser.scanAuth(profile, s.sessionId);
              if (s.active) currentAuth = postAuth;
              if (postAuth.required) {
                skippedAuth += 1;
              } else {
                okCount += 1;
              }
            }
            if (lastError && okCount === 0) {
              return `error:${lastError}`;
            }
            if (okCount === 0 && skippedAuth > 0) {
              return 'skipped:auth-required';
            }
            return skippedAuth > 0 ? 'ok:auth-required' : 'ok';
          } catch (err) {
            const short = sanitizeKeepAliveError(err);
            logger.warn('Keep-alive ping failed', { error: short });
            return `error:${short}`;
          } finally {
            keepAliveInFlight = null;
          }
        })();
        keepAliveInFlight = task;
        return task;
      },
      runReload: () => {
        if (isUserBusy() || keepAliveInFlight) {
          return Promise.resolve('skipped:busy');
        }
        if (!browser.isRunning()) {
          return Promise.resolve('skipped:not-ready');
        }
        const task = (async (): Promise<string> => {
          try {
            const sessions = await browser.listSessions();
            const candidates = sessions.filter((s) => !isBlankOrInternalUrl(s.url) && !s.busy);
            if (candidates.length === 0) {
              return 'skipped:not-ready';
            }
            let okCount = 0;
            let skippedAuth = 0;
            let lastError: string | null = null;
            for (const s of candidates) {
              if (await browser.isOnCloudflareChallenge(s.sessionId)) {
                skippedAuth += 1;
                continue;
              }
              const profile = selectProfile(profiles, s.url, selectedProfileName);
              const preAuth = await browser.scanAuth(profile, s.sessionId);
              if (preAuth.required) {
                skippedAuth += 1;
                if (s.active) currentAuth = preAuth;
                continue;
              }
              try {
                await browser.keepAliveReload(30000, s.sessionId);
                const postAuth = await browser.scanAuth(profile, s.sessionId);
                if (s.active) currentAuth = postAuth;
                if (postAuth.required) {
                  skippedAuth += 1;
                } else {
                  okCount += 1;
                }
              } catch (err) {
                lastError = sanitizeKeepAliveError(err);
              }
            }
            if (lastError && okCount === 0) {
              return `error:${lastError}`;
            }
            if (okCount === 0 && skippedAuth > 0) {
              return 'skipped:auth-required';
            }
            return skippedAuth > 0 ? 'ok:auth-required' : 'ok';
          } catch (err) {
            const short = sanitizeKeepAliveError(err);
            logger.warn('Keep-alive reload failed', { error: short });
            return `error:${short}`;
          } finally {
            keepAliveInFlight = null;
          }
        })();
        keepAliveInFlight = task;
        return task;
      },
    },
    opts?.keepAliveClock,
  );

  const sessionMonitor = new SessionMonitor(config.sessionCheckIntervalMin, {
    isBusy: () => isUserBusy() || Boolean(keepAliveInFlight) || closing,
    checkReadiness: async () => {
      if (!browser.isRunning()) {
        return {
          checked: false,
          ready: false,
          reason: 'browser-not-running',
          site: 'unknown',
          profile: 'unknown',
          url: '',
          sessionId: null,
        };
      }
      const info = await resolveActiveProfile();
      const readiness = await browser.checkPageReadiness(info.profile, info.sessionId);
      return {
        checked: readiness.checked,
        ready: readiness.ready,
        reason: readiness.reason,
        site: info.profileDisplay || info.profile.name,
        profile: info.profile.name,
        url: readiness.url || info.url,
        sessionId: readiness.sessionId ?? info.sessionId,
      };
    },
    getCookies: (url, sessionId) => browser.getCookiesForUrl(url, sessionId),
    getLastSuccessfulPromptAt: () => lastSuccessfulPromptAt,
    getLastNavigationAt: () => browser.getLastNavigationAt(),
    bridgeStartedAt,
    logger,
    clock: opts?.sessionCheckClock,
  });

  const cdpMode = usesCdpConnection(config.browserMode);
  const managedChromeCdp = usesManagedChromeCdp(config.browserMode);
  const chromeMemoryMonitor = new ChromeMemoryMonitor(
    {
      logIntervalMin: cdpMode ? config.chromeMemLogMinutes : 0,
      idleRestartMb: managedChromeCdp ? config.chromeIdleRestartMb : 0,
      idleRestartMinIdleMin: config.chromeIdleRestartIdleMinutes,
    },
    {
      measure:
        opts?.chromeMemMeasure ??
        (() =>
          measureChromeMemory({
            profileDir: managedChromeCdp ? config.browserProfileDir : undefined,
            debuggingPort: cdpMode ? parseCdpPort(config.cdpUrl) : undefined,
          })),
      logger,
      clock: opts?.chromeMemClock,
      isBusy: () => isUserBusy() || Boolean(keepAliveInFlight) || Boolean(inFlightNavOp) || closing,
      getLastActivityAt: () =>
        Math.max(
          bridgeStartedAt,
          keepAlive.getStatus().lastActivityAt,
          lastSuccessfulPromptAt ?? 0,
          browser.getLastNavigationAt() ?? 0,
        ),
      triggerRestart: async () => {
        if (isUserBusy() || Boolean(keepAliveInFlight) || Boolean(inFlightNavOp) || closing) {
          return { restarted: false, reason: 'busy' };
        }
        idleRestartInFlight = true;
        try {
          return await browser.gracefulRestartChromeCdp({
            shouldAbort: () =>
              promptBusy || activeBrowserOps > 0 || Boolean(keepAliveInFlight) || Boolean(inFlightNavOp) || closing,
          });
        } finally {
          idleRestartInFlight = false;
        }
      },
    },
  );

  function isRateLimited(ip: string): boolean {
    const entry = authFailures.get(ip);
    if (!entry) return false;
    if (Date.now() - entry.windowStart > AUTH_WINDOW_MS) {
      authFailures.delete(ip);
      return false;
    }
    return entry.count >= MAX_AUTH_FAILURES_PER_WINDOW;
  }

  function recordAuthFailure(ip: string): void {
    const now = Date.now();
    const entry = authFailures.get(ip);
    if (!entry || now - entry.windowStart > AUTH_WINDOW_MS) {
      authFailures.set(ip, { count: 1, windowStart: now });
    } else {
      entry.count += 1;
    }
  }

  async function resolveActiveProfile(
    sessionId?: string | null,
  ): Promise<{
    profile: SiteProfile;
    profileDisplay: string;
    url: string;
    requestedUrl: string;
    title: string;
    browserReady: boolean;
    sessionId: string | null;
  }> {
    const info = await browser.getPageInfo(sessionId);
    const profile = selectProfileForUrls(info.url, info.requestedUrl);
    const profileDisplay = resolveDisplayLabel(profile, info.url, info.requestedUrl);
    return { profile, profileDisplay, ...info };
  }

  async function refreshAuthState(
    sessionId?: string | null,
    opts?: { pauseOnCloudflareChallenge?: boolean },
  ): Promise<AuthState> {
    const isTargetActive = !sessionId || sessionId === browser.getActiveSessionId();
    if (!browser.isRunning(sessionId)) {
      const empty: AuthState = { required: false, kind: null, fields: [] };
      if (isTargetActive) currentAuth = empty;
      return empty;
    }
    const { profile } = await resolveActiveProfile(sessionId);
    const scanned = await browser.scanAuth(profile, sessionId, {
      pauseOnCloudflareChallenge: opts?.pauseOnCloudflareChallenge ?? true,
    });
    if (isTargetActive) {
      currentAuth = scanned;
      if (scanned.required && currentPhase !== 'auth_required') {
        emitPhase(
          'auth_required',
          scanned.kind === 'captcha' ? 'CAPTCHA required on PC' : `Login/2FA required (${scanned.kind})`,
        );
      } else if (!scanned.required && currentPhase === 'auth_required') {
        emitPhase('idle', 'Ready');
      }
    }
    return scanned;
  }

  function formatPrompt(rawText: string, modeOverride?: string): string {
    return formatPromptText(rawText, settings.get(), modeOverride);
  }

  function resolveHistorySiteUrl(
    reqUrl: URL,
    body?: { site?: string; url?: string; sessionId?: string },
  ): string | undefined {
    const explicit = body?.site ?? body?.url ?? reqUrl.searchParams.get('site') ?? reqUrl.searchParams.get('url');
    if (typeof explicit === 'string' && explicit.trim()) {
      return explicit.trim();
    }
    const sessionId =
      (typeof body?.sessionId === 'string' && body.sessionId.trim()) ||
      reqUrl.searchParams.get('sessionId')?.trim() ||
      '';
    if (sessionId) {
      const url = browser.getCurrentUrl(sessionId);
      return url || undefined;
    }
    return undefined;
  }

  function navigateAndSync(
    normalizedUrl: string,
    opts: { source: 'api' | 'startup-restore' | 'auto-restore'; sessionId?: string },
  ): Promise<NavigateResult> {
    if (!opts.sessionId && inFlightNavOp && inFlightNavOp.url === normalizedUrl) {
      return inFlightNavOp.promise;
    }
    const navId = ++latestNavId;
    const promise = (async (): Promise<NavigateResult> => {
      keepAlive.recordActivity();
      activeBrowserOps += 1;
      try {
        await waitForKeepAlive();
        emitPhase('navigating', `Opening ${normalizedUrl}...`);
        const nav = await browser.navigate(normalizedUrl, opts.sessionId);
        const auth = await refreshAuthState(nav.sessionId);
        const active = selectProfileForUrls(nav.url, normalizedUrl);
        if (navId === latestNavId && !closing) {
          if (opts.source === 'api') {
            const candidate = auth.required ? normalizedUrl : nav.url || normalizedUrl;
            const safeLastUrl = tryNormalizeRestorableUrl(candidate) || tryNormalizeRestorableUrl(normalizedUrl);
            if (safeLastUrl) {
              settings.update({ lastUrl: safeLastUrl });
            }
          }
          if (!auth.required) {
            emitPhase('idle', `Ready on ${nav.title || nav.url}`);
          }
        }
        void emitSessions();
        return {
          ok: true,
          ...nav,
          activeProfile: active.name,
          activeProfileDisplay: resolveDisplayLabel(active, nav.url, normalizedUrl),
          authRequired: auth.required,
          auth,
        };
      } finally {
        activeBrowserOps -= 1;
        keepAlive.recordActivity();
        if (inFlightNavOp?.navId === navId) {
          inFlightNavOp = null;
        }
      }
    })();
    if (!opts.sessionId) {
      inFlightNavOp = { url: normalizedUrl, navId, promise };
    }
    return promise;
  }

  async function runPromptPipeline(
    transcript: string,
    run: ActivePromptRun,
    opts: { mode?: string; profileOverride?: string; sessionId?: string },
  ) {
    const signal = run.controller.signal;
    if (signal.aborted || activePrompt?.gen !== run.gen) {
      throw new PromptCancelledError();
    }
    currentPromptTranscript = transcript;
    const progressReqId = run.progressReqId;
    let progressFinished = false;
    const presubmitTimeoutMs = config.promptPresubmitTimeoutMs;
    const presubmitDeadline = Date.now() + presubmitTimeoutMs;
    const assertCurrent = () => {
      if (signal.aborted || activePrompt?.gen !== run.gen) {
        throw new PromptCancelledError();
      }
    };
    const raceAbort = async <T>(promise: Promise<T>, timeoutMs: number, stage: string): Promise<T> => {
      assertCurrent();
      let timer: ReturnType<typeof setTimeout> | null = null;
      let rejectAbort: ((err: Error) => void) | null = null;
      const onAbort = () => rejectAbort?.(new PromptCancelledError());
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_resolve, reject) => {
            rejectAbort = reject;
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new PromptTimeoutError('presubmit', stage, presubmitTimeoutMs)),
              Math.max(10, timeoutMs),
            );
            if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
              timer.unref();
            }
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      }
    };

    try {
      const pageInfoBudget = presubmitDeadline - Date.now();
      if (pageInfoBudget <= 0) {
        throw new PromptTimeoutError('presubmit', 'checking page status', presubmitTimeoutMs);
      }
      const info = await raceAbort(browser.getPageInfo(opts.sessionId), pageInfoBudget, 'checking page status');
      assertCurrent();
      const profileName = opts.profileOverride || selectedProfileName;
      const profile = selectProfileForUrls(info.url, info.requestedUrl, profileName);
      const targetSessionId = info.sessionId ?? opts.sessionId ?? undefined;
      run.sessionId = targetSessionId ?? null;
      promptProgress.setSessionId(progressReqId, targetSessionId ?? null);
      promptProgress.setPhase(progressReqId, 'sending');

      const authBudget = presubmitDeadline - Date.now();
      if (authBudget <= 0) {
        throw new PromptTimeoutError('presubmit', 'checking authentication state', presubmitTimeoutMs);
      }
      const auth = await raceAbort(
        browser.scanAuth(profile, targetSessionId, {
          pauseOnCloudflareChallenge: false,
          timeoutMs: Math.max(100, authBudget),
        }),
        Math.max(100, authBudget),
        'checking authentication state',
      );
      assertCurrent();
      if (!targetSessionId || targetSessionId === browser.getActiveSessionId()) {
        currentAuth = auth;
      }
      if (auth.required) {
        await sessionMonitor
          .reportPromptNotReady({
            site: resolveDisplayLabel(profile, info.url, info.requestedUrl),
            profile: profile.name,
            url: info.url,
            sessionId: targetSessionId ?? null,
            reason: auth.kind === 'captcha' ? 'captcha_required' : 'login_required',
          })
          .catch(() => {});
        promptProgress.finish(progressReqId, { phase: 'auth_required', clearText: true });
        progressFinished = true;
        if (isRunCurrent(run)) {
          currentPromptTranscript = null;
          emitPhase('auth_required', auth.kind === 'captcha' ? 'CAPTCHA required on PC' : 'Auth required on phone');
        }
        return {
          authRequired: true,
          auth,
          sessionId: targetSessionId ?? null,
          transcript,
          answer: '',
          pages: paginateForHud('Auth required on phone'),
          sources: null,
          profile: profile.name,
          siteLabel: resolveDisplayLabel(profile, info.url, info.requestedUrl),
        };
      }
      if (Date.now() >= presubmitDeadline) {
        throw new PromptTimeoutError('presubmit', 'checking page status', presubmitTimeoutMs);
      }

      const finalPrompt = formatPrompt(transcript, opts.mode);
      const rawReply = await browser.sendPromptAndWait(
        finalPrompt,
        profile,
        (phase, msg) => {
          if (!isRunCurrent(run)) return;
          emitPhase(phase, msg);
          promptProgress.setPhase(progressReqId, phase);
        },
        targetSessionId,
        (partialText) => {
          if (!isRunCurrent(run)) return;
          promptProgress.updatePartial(progressReqId, partialText);
        },
        {
          presubmitDeadline,
          presubmitTimeoutMs,
          signal,
          onProgressText: (progressText) => {
            if (!isRunCurrent(run)) return;
            promptProgress.updateProgress(progressReqId, progressText);
          },
        },
      );
      assertCurrent();
      const cleaned = cleanAnswerText(rawReply);
      const pages = paginateForHud(cleaned.text, { sources: cleaned.sources });
      const pageInfo = await browser.getPageInfo(targetSessionId);
      assertCurrent();
      const siteLabel = resolveDisplayLabel(profile, pageInfo.url, pageInfo.requestedUrl);
      history.add({
        url: pageInfo.url,
        profile: profile.name,
        siteLabel,
        prompt: transcript,
        answer: cleaned.text,
        pages,
        sources: cleaned.sources,
      });
      lastSuccessfulPromptAt = sessionClockNow();
      sessionMonitor.recordPromptSuccess({
        site: siteLabel,
        profile: profile.name,
        sessionId: pageInfo.sessionId,
      });
      promptProgress.finish(progressReqId, { phase: 'done', finalText: cleaned.text });
      progressFinished = true;
      currentPromptTranscript = null;
      emitPhase('done', `Reply ready (${pages.length} page${pages.length === 1 ? '' : 's'})`);
      return {
        authRequired: false,
        sessionId: pageInfo.sessionId,
        transcript,
        answer: cleaned.text,
        pages,
        sources: cleaned.sources,
        profile: profile.name,
        siteLabel,
      };
    } catch (err) {
      if (!progressFinished) {
        promptProgress.finish(progressReqId, { phase: 'error', clearText: true });
        progressFinished = true;
      }
      throw err;
    } finally {
      if (!progressFinished && isRunCurrent(run)) {
        promptProgress.finish(progressReqId, { phase: 'error', clearText: true });
      }
      if (activePrompt?.gen === run.gen) {
        currentPromptTranscript = null;
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const clientIp = req.socket.remoteAddress || 'unknown';

    // Never log request bodies for auth/submit or remote/type (may contain passwords/OTP)
    const isSensitiveBodyRoute = pathname === '/api/auth/submit' || pathname === '/api/remote/type';
    const isQuietPollingRoute = isQuietPollingRequest(req.method, pathname);
    let quietPollingFailureLogged = false;
    const logQuietPollingFailure = (status?: number, error?: string) => {
      if (!isQuietPollingRoute || quietPollingFailureLogged) return;
      quietPollingFailureLogged = true;
      logger.debug('HTTP request', {
        method: req.method,
        path: pathname,
        ...(typeof status === 'number' ? { status } : {}),
        ...(error ? { error } : {}),
      });
    };
    if (isQuietPollingRoute) {
      res.on('finish', () => {
        const status = res.statusCode;
        const isSuccess = (status >= 200 && status < 300) || status === 304;
        if (!isSuccess) {
          logQuietPollingFailure(status);
        }
      });
    }
    if (!isSensitiveBodyRoute && pathname !== '/api/health' && !isQuietPollingRoute) {
      logger.debug('HTTP request', { method: req.method, path: pathname });
    }

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, version: config.version });
        return;
      }

      if (!pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      if (isRateLimited(clientIp)) {
        sendJson(res, 429, { error: 'Too many authentication failures. Try again later.' });
        return;
      }

      // SSE accepts ?token= because EventSource cannot set custom headers
      const headerToken = extractBearerFromHeader(req.headers.authorization);
      const queryToken = pathname === '/api/events' ? reqUrl.searchParams.get('token') : null;
      const presentedToken = headerToken || queryToken;

      if (!verifyBearerToken(token, presentedToken)) {
        recordAuthFailure(clientIp);
        logger.warn('Unauthorized API request', { path: pathname, ip: clientIp });
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const initStatus: Record<string, unknown> = {
          phase: currentPhase,
          message: currentMessage,
          activeSessionId: browser.getActiveSessionId(),
          ts: new Date().toISOString(),
        };
        if (currentVoiceStt) {
          initStatus.sttDurationMs = currentVoiceStt.durationMs;
          initStatus.sttProvider = currentVoiceStt.provider;
        }
        if (currentPromptTranscript) {
          initStatus.transcript = currentPromptTranscript;
        }
        res.write(`event: status\ndata: ${JSON.stringify(initStatus)}\n\n`);
        // Register cleanup BEFORE any await so a client that disconnects early cannot leak the timer.
        const keepAliveTimer = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAliveTimer);
            sseClients.delete(res);
          }
        }, 15_000);
        keepAliveTimer.unref();
        const cleanupSse = () => {
          clearInterval(keepAliveTimer);
          const wasPresent = sseClients.delete(res);
          if (wasPresent && sseClients.size === 0 && activePrompt && !closing) {
            const genAtDisconnect = activePrompt.gen;
            clearSseDisconnectGraceTimer();
            sseDisconnectGraceTimer = setTimeout(() => {
              sseDisconnectGraceTimer = null;
              if (sseClients.size === 0 && activePrompt?.gen === genAtDisconnect && !closing) {
                void abortActivePrompt('sse_disconnect', { gen: genAtDisconnect, waitMs: 0 });
              }
            }, sseDisconnectGraceMs);
            if (typeof sseDisconnectGraceTimer === 'object' && sseDisconnectGraceTimer !== null && 'unref' in sseDisconnectGraceTimer && typeof sseDisconnectGraceTimer.unref === 'function') {
              sseDisconnectGraceTimer.unref();
            }
          }
        };
        req.on('close', cleanupSse);
        res.on('close', cleanupSse);
        try {
          const initSessions = await buildSessionListPayload();
          res.write(`event: sessions\ndata: ${JSON.stringify({ ...initSessions, ts: new Date().toISOString() })}\n\n`);
        } catch {
          // ignore initial session list failure
        }
        if (!res.destroyed && !res.writableEnded) {
          sseClients.add(res);
          clearSseDisconnectGraceTimer();
        } else {
          cleanupSse();
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const targetSessionId = resolveSessionIdParam(req, reqUrl);
        const { profile, profileDisplay, url, title, browserReady, sessionId } = await resolveActiveProfile(targetSessionId);
        const sessionList = await buildSessionListPayload();
        const activeStt = resolveActiveStt();
        const currentSettings = settings.get();
        sendJson(res, 200, {
          ok: true,
          phase: currentPhase,
          message: currentMessage,
          browserReady,
          browserMode: config.browserMode,
          sessionId,
          activeSessionId: sessionList.activeSessionId,
          sessions: sessionList.sessions,
          maxSessions: sessionList.maxSessions,
          url,
          title,
          selectedProfile: selectedProfileName,
          activeProfile: profile.name,
          activeProfileDisplay: profileDisplay,
          authRequired: currentAuth.required,
          authKind: currentAuth.kind,
          whisper: activeStt.adapter.available ? 'available' : 'unavailable',
          whisperAdapter: activeStt.adapter.name,
          whisperDetail: activeStt.adapter.detail,
          sttProvider: activeStt.provider,
          sttModel: activeStt.model,
          sttAvailable: activeStt.adapter.available,
          sttDetail: activeStt.adapter.detail,
          showSttTime: currentSettings.showSttTime,
          quietVoiceBoost: currentSettings.quietVoiceBoost,
          lastSttDurationMs,
          lastSttProvider,
          keepSiteConnected: currentSettings.keepSiteConnected,
          lastUrl: currentSettings.lastUrl,
          navigatingUrl: inFlightNavOp?.url ?? browser.getPendingNavigationUrl(sessionId),
          keepAlive: keepAlive.getStatus(),
        });
        return;
      }

      // ---- Session Management Endpoints ----
      if (req.method === 'GET' && pathname === '/api/sessions') {
        const payload = await buildSessionListPayload();
        sendJson(res, 200, payload);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody<{ url?: string; activate?: boolean; forceNew?: boolean }>(req);
        let normalized: string;
        try {
          normalized = normalizeUrl(String(body.url || ''));
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        try {
          await waitForKeepAlive();
          const shouldActivate = body.activate !== false;
          if (shouldActivate) {
            await abortActivePrompt('session_open', { sessionId: browser.getActiveSessionId() });
            emitPhase('navigating', `Opening ${normalized}...`);
          }
          let opened: Awaited<ReturnType<typeof browser.openOrSwitchSession>>;
          try {
            opened = await browser.openOrSwitchSession(normalized, {
              activate: shouldActivate,
              forceNew: body.forceNew === true,
            });
          } catch (err) {
            // The active tab may have changed or been restored; let every client resync before the error surfaces.
            void emitSessions();
            throw err;
          }
          const auth = await refreshAuthState(opened.session.sessionId);
          const session = enrichSessionSnapshot({ ...opened.session, authState: auth });
          if (shouldActivate) {
            const candidate = auth.required ? normalized : session.url || normalized;
            const safeLastUrl = tryNormalizeRestorableUrl(candidate) || tryNormalizeRestorableUrl(normalized);
            if (safeLastUrl) {
              settings.update({ lastUrl: safeLastUrl });
            }
            if (!auth.required) {
              emitPhase('idle', `Ready on ${session.title || session.url}`);
            }
          }
          const list = await buildSessionListPayload();
          void emitSessions();
          sendJson(res, 200, {
            ok: true,
            session,
            reused: opened.reused,
            evictedSessionId: opened.evictedSessionId,
            navigationWarning: opened.navigationWarning ?? null,
            ...list,
            authRequired: auth.required,
            auth,
          });
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions/switch') {
        const body = await readJsonBody<{ sessionId?: string }>(req);
        const targetId = String(body.sessionId || '').trim();
        if (!targetId) {
          sendJson(res, 400, { error: 'sessionId is required' });
          return;
        }
        if (activePrompt && (!activePrompt.sessionId || activePrompt.sessionId !== targetId)) {
          await abortActivePrompt('session_switch');
        }
        const switched = await browser.switchSession(targetId);
        const auth = await refreshAuthState(switched.sessionId);
        const session = enrichSessionSnapshot({ ...switched, authState: auth });
        const safeLastUrl = tryNormalizeRestorableUrl(session.url);
        if (safeLastUrl) {
          settings.update({ lastUrl: safeLastUrl });
        }
        if (!auth.required) {
          emitPhase('idle', `Ready on ${session.title || session.url}`);
        }
        const list = await buildSessionListPayload();
        void emitSessions();
        sendJson(res, 200, {
          ok: true,
          session,
          ...list,
          authRequired: auth.required,
          auth,
        });
        return;
      }

      const activateMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/activate$/);
      if (req.method === 'POST' && activateMatch) {
        const targetId = decodeURIComponent(activateMatch[1]!);
        if (activePrompt && (!activePrompt.sessionId || activePrompt.sessionId !== targetId)) {
          await abortActivePrompt('session_switch');
        }
        const switched = await browser.switchSession(targetId);
        const auth = await refreshAuthState(switched.sessionId);
        const session = enrichSessionSnapshot({ ...switched, authState: auth });
        const safeLastUrl = tryNormalizeRestorableUrl(session.url);
        if (safeLastUrl) {
          settings.update({ lastUrl: safeLastUrl });
        }
        if (!auth.required) {
          emitPhase('idle', `Ready on ${session.title || session.url}`);
        }
        const list = await buildSessionListPayload();
        void emitSessions();
        sendJson(res, 200, {
          ok: true,
          session,
          ...list,
          authRequired: auth.required,
          auth,
        });
        return;
      }

      const deleteSessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'DELETE' && deleteSessionMatch) {
        const targetId = decodeURIComponent(deleteSessionMatch[1]!);
        await abortActivePrompt('session_deleted', { sessionId: targetId });
        const closed = await browser.closeSession(targetId);
        if (closed.activeSessionId) {
          await refreshAuthState(closed.activeSessionId);
        } else {
          currentAuth = { required: false, kind: null, fields: [] };
          emitPhase('idle', 'Ready');
        }
        const list = await buildSessionListPayload();
        void emitSessions();
        sendJson(res, 200, {
          ok: true,
          closedSessionId: closed.closedSessionId,
          ...list,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/navigate') {
        const body = await readJsonBody<{ url?: string; autoRestore?: boolean; sessionId?: string }>(req);
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        let normalized: string;
        try {
          normalized = normalizeUrl(String(body.url || ''));
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }

        if (body.autoRestore === true) {
          if (inFlightNavOp) {
            const joined = await inFlightNavOp.promise;
            sendJson(res, 200, joined);
            return;
          }
          if (browser.isRunning(targetSessionId) && !isBlankOrInternalUrl(browser.getCurrentUrl(targetSessionId))) {
            const info = await browser.getPageInfo(targetSessionId);
            const auth = await refreshAuthState(info.sessionId);
            const active = selectProfileForUrls(info.url, info.requestedUrl);
            sendJson(res, 200, {
              ok: true,
              sessionId: info.sessionId,
              url: info.url,
              title: info.title,
              activeProfile: active.name,
              activeProfileDisplay: resolveDisplayLabel(active, info.url, info.requestedUrl),
              authRequired: auth.required,
              auth,
              skipped: true,
            });
            return;
          }
        }

        await abortActivePrompt('navigate', { sessionId: targetSessionId ?? browser.getActiveSessionId() });
        const result = await navigateAndSync(normalized, {
          source: body.autoRestore === true ? 'auto-restore' : 'api',
          sessionId: targetSessionId,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/profiles') {
        sendJson(res, 200, {
          selected: selectedProfileName,
          profiles: profiles.map((p) => ({
            name: p.name,
            displayName: p.displayName || p.name,
            urlPatterns: p.urlPatterns,
            isCustom: Boolean(p.isCustom),
          })),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/profiles/pick-element') {
        const body = await readJsonBody<{ x?: number; y?: number; target?: string; sessionId?: string }>(req);
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
          sendJson(res, 400, { error: 'x and y must be finite non-negative numbers' });
          return;
        }
        const rawTarget = body.target === undefined ? 'response' : String(body.target).trim();
        if (rawTarget !== 'response' && rawTarget !== 'input') {
          sendJson(res, 400, { error: 'target must be "response" or "input"' });
          return;
        }
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        try {
          await waitForKeepAlive();
          const { profile } = await resolveActiveProfile(targetSessionId);
          const result = await browser.pickElementAt(x, y, rawTarget, targetSessionId, profile.ignore);
          if (!result.ok) {
            sendJson(res, 422, {
              ok: false,
              error: result.error,
              host: result.host,
              url: result.url,
            });
            return;
          }
          sendJson(res, 200, result);
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/profiles/custom') {
        sendJson(res, 200, {
          profiles: profiles.filter((p) => Boolean(p.isCustom)),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/profiles/custom') {
        const body = await readJsonBody<SaveCustomProfileInput>(req);
        let saved: ReturnType<typeof saveCustomProfile>;
        try {
          saved = saveCustomProfile(config.profilesDir, body);
        } catch (err) {
          if (err instanceof ProfileValidationError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        }
        reloadProfiles();
        if (selectedProfileName !== 'auto' && selectedProfileName !== saved.profile.name) {
          selectedProfileName = 'auto';
        }
        const { profile, profileDisplay } = await resolveActiveProfile();
        void emitSessions();
        sendJson(res, 200, {
          ok: true,
          created: saved.created,
          profile: saved.profile,
          selected: selectedProfileName,
          activeProfile: profile.name,
          activeProfileDisplay: profileDisplay,
        });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/profiles/custom/')) {
        const rawSegment = pathname.slice('/api/profiles/custom/'.length);
        let rawName: string;
        try {
          rawName = decodeURIComponent(rawSegment);
        } catch {
          sendJson(res, 400, { error: 'Invalid profile name encoding' });
          return;
        }
        let result: ReturnType<typeof deleteCustomProfile>;
        try {
          result = deleteCustomProfile(config.profilesDir, rawName);
        } catch (err) {
          if (err instanceof ProfileValidationError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        }
        if (!result.deleted) {
          sendJson(res, 404, { error: `Custom profile not found: ${result.name}` });
          return;
        }
        reloadProfiles();
        const { profile, profileDisplay } = await resolveActiveProfile();
        void emitSessions();
        sendJson(res, 200, {
          ok: true,
          deleted: result.name,
          selected: selectedProfileName,
          activeProfile: profile.name,
          activeProfileDisplay: profileDisplay,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/profile') {
        const body = await readJsonBody<{ profile?: string }>(req);
        const next = String(body.profile || 'auto').trim() || 'auto';
        if (next !== 'auto' && !profiles.some((p) => p.name === next)) {
          sendJson(res, 400, { error: `Unknown profile: ${next}` });
          return;
        }
        selectedProfileName = next;
        keepAlive.recordActivity();
        const { profile, profileDisplay } = await resolveActiveProfile();
        void emitSessions();
        sendJson(res, 200, {
          ok: true,
          selected: selectedProfileName,
          activeProfile: profile.name,
          activeProfileDisplay: profileDisplay,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bookmarks') {
        sendJson(res, 200, { bookmarks: bookmarks.list() });
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/bookmarks') {
        const body = await readJsonBody<{ bookmarks?: Bookmark[] }>(req);
        if (!Array.isArray(body.bookmarks)) {
          sendJson(res, 400, { error: 'bookmarks must be an array' });
          return;
        }
        const saved = bookmarks.replace(body.bookmarks);
        void emitSessions();
        sendJson(res, 200, { ok: true, bookmarks: saved });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/prompt/progress') {
        const targetSessionId = resolveSessionIdParam(req, reqUrl);
        if (
          activePrompt &&
          (!targetSessionId || !activePrompt.sessionId || activePrompt.sessionId === targetSessionId)
        ) {
          activePrompt.usedProgressPolling = true;
          activePrompt.lastProgressPollAt = Date.now();
        }
        sendJson(res, 200, promptProgress.getSnapshot(targetSessionId, currentPhase));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/text-prompt') {
        const body = await readJsonBody<{ text?: string; mode?: string; profile?: string; sessionId?: string }>(req);
        const text = String(body.text || '').trim();
        if (!text) {
          sendJson(res, 400, { error: 'text is required' });
          return;
        }
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        currentVoiceStt = null;
        const run = await beginPromptRun(targetSessionId ?? browser.getActiveSessionId(), 'sending');
        try {
          await waitForKeepAlive(5_000, run.controller.signal);
          const result = await runPromptPipeline(text, run, {
            mode: body.mode,
            profileOverride: body.profile,
            sessionId: targetSessionId,
          });
          sendJson(res, 200, result);
        } finally {
          endPromptRun(run);
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/client-log') {
        const raw = await readRawBody(req);
        if (raw.byteLength > 4096) {
          sendJson(res, 413, { error: 'Log payload too large' });
          return;
        }
        let body: Record<string, unknown>;
        try {
          const parsed = raw.byteLength === 0 ? {} : JSON.parse(raw.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          body = parsed as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        if (typeof body.spk === 'string') {
          const reason =
            typeof body.reason === 'string' ? sanitizeSingleLineLogValue(body.reason, 48) : undefined;
          const line = formatSpeakerLogLine(body.spk, { reason });
          if (!line) {
            sendJson(res, 400, { error: 'Invalid spk payload' });
            return;
          }
          logger.info(line);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (typeof body.timing === 'string') {
          const line = formatTimingLogLine(body.timing);
          if (!line) {
            sendJson(res, 400, { error: 'Invalid timing payload' });
            return;
          }
          logger.info(line);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (typeof body.message === 'string') {
          const rawTag =
            typeof body.tag === 'string'
              ? sanitizeSingleLineLogValue(body.tag, 32).replace(/[^A-Za-z0-9_-]/g, '')
              : '';
          if (rawTag === 'timing') {
            const line = formatTimingLogLine(body.message);
            if (!line) {
              sendJson(res, 400, { error: 'message is required' });
              return;
            }
            logger.info(line);
            sendJson(res, 200, { ok: true });
            return;
          }
          const msg = sanitizeSingleLineLogValue(body.message, 256);
          if (!msg) {
            sendJson(res, 400, { error: 'message is required' });
            return;
          }
          logger.info(`[${rawTag || 'client'}] ${msg}`);
          sendJson(res, 200, { ok: true });
          return;
        }
        sendJson(res, 400, { error: 'spk, timing, or message is required' });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/voice-prompt') {
        const earlyBoost = resolveVoiceBoost(
          reqUrl.searchParams.get('boost'),
          req.headers['x-evwt-boost'],
          settings.get().quietVoiceBoost,
        );
        const sttChoice = resolveVoiceSttOverride(earlyBoost, reqUrl.searchParams.get('boostStt'));
        if (sttChoice.kind === 'invalid') {
          sendJson(res, 400, {
            error: 'Invalid boostStt provider. Use one of: ' + VOICE_STT_PROVIDERS.join(', '),
            code: 'invalid_boost_stt',
          });
          return;
        }
        const rawSpk =
          reqUrl.searchParams.get('spk') ||
          (typeof req.headers['x-evwt-spk'] === 'string'
            ? req.headers['x-evwt-spk']
            : Array.isArray(req.headers['x-evwt-spk'])
              ? req.headers['x-evwt-spk'][0]
              : '') ||
          '';
        if (rawSpk) {
          const spkLine = formatSpeakerLogLine(rawSpk);
          if (spkLine) logger.info(spkLine);
        }
        const overrideProvider = sttChoice.kind === 'override' ? sttChoice.provider : undefined;
        const activeStt = resolveActiveStt(overrideProvider);
        logger.info('Voice prompt STT provider selected', {
          provider: activeStt.provider,
          reason: overrideProvider ? 'whisper_override' : earlyBoost ? 'no_override' : 'whisper_mode_off',
        });
        if (!activeStt.adapter.available) {
          emitPhase('error', `${activeStt.provider === 'local' ? 'Whisper' : activeStt.provider} STT unavailable`);
          sendJson(res, 503, {
            error: activeStt.adapter.detail,
            whisper: 'unavailable',
            sttProvider: activeStt.provider,
          });
          return;
        }
        const targetSessionId = resolveSessionIdParam(req, reqUrl);
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        currentVoiceStt = null;
        const run = await beginPromptRun(targetSessionId ?? browser.getActiveSessionId(), 'transcribing');
        const voiceProgressReqId = run.progressReqId;
        let handedOffToPipeline = false;
        try {
          const { buffer: rawAudio, uploadRecvMs } = await readRawBodyTimed(req);
          const contentType = String(req.headers['content-type'] || '');
          const rawReqFmt = String(
            req.headers['x-evwt-audio-format'] || reqUrl.searchParams.get('audioFormat') || '',
          )
            .trim()
            .toLowerCase();
          const requestedFormat =
            rawReqFmt === 'auto' || rawReqFmt === 'opus'
              ? 'auto'
              : rawReqFmt === 'wav'
                ? 'wav'
                : 'unspecified';
          const rawFallback = String(req.headers['x-evwt-audio-fallback'] || '').trim().toLowerCase();
          const appFallback = rawFallback === '1' || rawFallback === 'true';

          let decodedAudio: Awaited<ReturnType<typeof decodeUploadedAudioToWav>>;
          try {
            decodedAudio = await decodeUploadedAudioToWav(rawAudio, contentType);
          } catch (err) {
            if (err instanceof AudioDecodeError) {
              logger.warn('[voice-upload] decode failed', {
                requested: requestedFormat,
                fallback: appFallback,
                bytes: rawAudio.byteLength,
                uploadRecvMs,
                error: err.message,
              });
              sendJson(res, 400, { error: err.message, code: err.code });
              return;
            }
            throw err;
          }
          const wavBuf = decodedAudio.wavBuf;
          logger.info(
            `[voice-upload] fmt=${decodedAudio.format} requested=${requestedFormat} fallback=${appFallback} bytes=${decodedAudio.uploadedBytes} pcm=${decodedAudio.pcmBytes} upload_recv=${uploadRecvMs} decode=${decodedAudio.decodeMs}`,
          );
          const requestedLang =
            reqUrl.searchParams.get('lang') || String(req.headers['x-evwt-lang'] || '') || '';
          const savedLang = settings.get().whisperLang;
          const lang = resolveVoiceLang(requestedLang, savedLang);
          const mode = reqUrl.searchParams.get('mode') || String(req.headers['x-evwt-mode'] || '') || undefined;
          const profileOverride =
            reqUrl.searchParams.get('profile') || String(req.headers['x-evwt-profile'] || '') || undefined;

          const wavStats = analyzeWavPcm(wavBuf);
          logger.debug('Voice prompt audio received', {
            provider: activeStt.provider,
            model: activeStt.model,
            requestedLang: requestedLang || 'none',
            effectiveLang: lang,
            bytes: wavBuf.byteLength,
            ...(wavStats
              ? {
                  pcmBytes: wavStats.pcmBytes,
                  sampleRate: wavStats.sampleRate,
                  channels: wavStats.channels,
                  durationMs: wavStats.durationMs,
                  rms: wavStats.rms,
                  peak: wavStats.peak,
                }
              : {}),
          });

          const boostEnabled = earlyBoost;
          const boostResult = processQuietVoiceWav(wavBuf, boostEnabled);
          logger.debug('Quiet voice boost', {
            enabled: boostResult.enabled,
            applied: boostResult.applied,
            skipped: boostResult.skipped,
            reason: boostResult.reason,
            beforeRms: boostResult.beforeRms,
            beforePeak: boostResult.beforePeak,
            afterRms: boostResult.afterRms,
            afterPeak: boostResult.afterPeak,
            gainLinear: boostResult.gainLinear,
            gainDb: boostResult.gainDb,
          });

          const wavPath = path.join(tempDir, `voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
          let rawTranscript = '';
          let sttDurationMs = 0;
          try {
            fs.writeFileSync(wavPath, boostResult.buffer);
            if (isRunCurrent(run)) {
              emitPhase('transcribing', 'Transcribing...');
            }
            logger.debug('STT started', {
              provider: activeStt.provider,
              model: activeStt.model,
              lang,
              timeoutMs: config.sttTimeoutMs,
            });
            const t0 = performance.now();
            let outcome = 'ok';
            try {
              rawTranscript = (await activeStt.adapter.transcribe(wavPath, lang, run.controller.signal)).trim();
            } catch (err) {
              if (isEmptyTranscriptError(err)) {
                rawTranscript = '';
                outcome = 'empty';
              } else if (err instanceof SttAbortedError || run.controller.signal.aborted) {
                outcome = 'cancelled';
                throw new PromptCancelledError();
              } else if (err instanceof SttNoResponseError) {
                outcome = 'no_response';
                throw err;
              } else {
                outcome = 'error';
                throw err;
              }
            } finally {
              sttDurationMs = Math.round(performance.now() - t0);
              logger.debug('STT finished', {
                provider: activeStt.provider,
                model: activeStt.model,
                durationMs: sttDurationMs,
                outcome,
                transcriptLength: outcome === 'ok' ? rawTranscript.length : 0,
              });
            }
          } finally {
            fs.rmSync(wavPath, { force: true });
          }

          if (!isRunCurrent(run)) {
            throw new PromptCancelledError();
          }

          lastSttDurationMs = sttDurationMs;
          lastSttProvider = activeStt.provider;
          currentVoiceStt = { durationMs: sttDurationMs, provider: activeStt.provider };

          const sanitized = sanitizeSttTranscript(rawTranscript);
          if (sanitized.blocked || !sanitized.text) {
            promptProgress.finish(voiceProgressReqId, { phase: 'idle', clearText: true });
            handedOffToPipeline = true;
            logger.debug('Filtered empty or non-speech transcript', {
              provider: activeStt.provider,
              effectiveLang: lang,
              sttDurationMs,
              reason: sanitized.reason ?? 'empty',
            });
            emitPhase('idle', 'No speech detected', { code: 'empty_speech' });
            sendJson(res, 400, {
              error: 'No speech detected in audio',
              code: 'empty_speech',
              emptySpeech: true,
              reason: sanitized.reason ?? 'empty',
              sttDurationMs,
              sttProvider: activeStt.provider,
            });
            return;
          }

          const transcript = sanitized.text;
          if (reqUrl.searchParams.get('confirm') === '1') {
            // Confirm-before-send: transcribe only. Nothing is sent to the website.
            promptProgress.finish(voiceProgressReqId, { phase: 'idle', clearText: true });
            handedOffToPipeline = true;
            currentVoiceStt = null;
            emitPhase('idle', 'Awaiting confirmation');
            sendJson(res, 200, {
              ok: true,
              pendingConfirmation: true,
              transcript,
              sttDurationMs,
              sttProvider: activeStt.provider,
            });
            return;
          }
          currentPromptTranscript = transcript;
          promptProgress.setPhase(voiceProgressReqId, 'sending');
          emitPhase('sending', 'Sending prompt...');

          await waitForKeepAlive(5_000, run.controller.signal);
          handedOffToPipeline = true;
          const result = await runPromptPipeline(transcript, run, {
            mode,
            profileOverride,
            sessionId: targetSessionId,
          });
          sendJson(res, 200, {
            ...result,
            sttDurationMs,
            sttProvider: activeStt.provider,
          });
        } finally {
          if (!handedOffToPipeline && isRunCurrent(run)) {
            promptProgress.finish(voiceProgressReqId, { phase: 'error', clearText: true });
          }
          endPromptRun(run);
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/new-chat') {
        const body = await readJsonBody<{ sessionId?: string }>(req).catch(() => ({} as { sessionId?: string }));
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        await abortActivePrompt('new_chat', { sessionId: targetSessionId ?? browser.getActiveSessionId() });
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        try {
          await waitForKeepAlive();
          const { profile } = await resolveActiveProfile(targetSessionId);
          const out = await browser.newChat(profile, targetSessionId);
          void emitSessions();
          if (!out.verified) {
            const warning = out.warning || 'New chat failed: control not found and conversation did not reset';
            emitPhase('error', warning);
            sendJson(res, 502, {
              ok: false,
              error: warning,
              warning,
              code: 'new_chat_failed',
              profile: profile.name,
              sessionId: out.sessionId,
              verified: false,
              method: out.method,
              selectorMatched: out.selectorMatched ?? false,
            });
            return;
          }
          emitPhase('idle', 'Started new chat');
          sendJson(res, 200, {
            ok: true,
            profile: profile.name,
            sessionId: out.sessionId,
            verified: true,
            method: out.method,
            selectorMatched: out.selectorMatched ?? true,
          });
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'GET' && (pathname === '/api/screenshot' || pathname === '/api/browser/screenshot')) {
        const targetSessionId = resolveSessionIdParam(req, reqUrl);
        const png = await browser.screenshotPng(targetSessionId);
        const etag = computeScreenshotEtag(png);
        if (etagMatchesIfNoneMatch(req.headers['if-none-match'], etag)) {
          res.writeHead(304, {
            ETag: etag,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
          ETag: etag,
        });
        res.end(png);
        return;
      }

      // ---- Fullscreen Remote Control Endpoints ----
      if (req.method === 'POST' && pathname === '/api/remote/click') {
        const body = await readJsonBody<{ x?: number; y?: number; sessionId?: string }>(req);
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          sendJson(res, 400, { error: 'x and y must be finite numbers' });
          return;
        }
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        try {
          await waitForKeepAlive();
          const clickRes = await browser.remoteClick(x, y, targetSessionId);
          const auth = await refreshAuthState(clickRes.sessionId);
          void emitSessions();
          sendJson(res, 200, { ...clickRes, authRequired: auth.required });
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/remote/type') {
        // Never log typed text (may be passwords/2FA codes)
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        let body: { text?: string; sessionId?: string } | null = await readJsonBody(req);
        try {
          const text = typeof body?.text === 'string' ? body.text : '';
          const targetSessionId = resolveSessionIdParam(req, reqUrl, body?.sessionId);
          if (body) body.text = '';
          body = null;
          await waitForKeepAlive();
          const { profile } = await resolveActiveProfile(targetSessionId);
          const out = await browser.remoteType(text, targetSessionId, profile);
          sendJson(res, 200, out);
        } finally {
          if (body) {
            body.text = '';
            body = null;
          }
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/remote/key') {
        const body = await readJsonBody<{ key?: string; sessionId?: string }>(req);
        const key = String(body.key || '').trim();
        if (!ALLOWED_REMOTE_KEYS.has(key)) {
          sendJson(res, 400, { error: `Unsupported key: ${key}` });
          return;
        }
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        try {
          await waitForKeepAlive();
          const { profile } = await resolveActiveProfile(targetSessionId);
          const out = await browser.remoteKey(key, targetSessionId, profile);
          sendJson(res, 200, out);
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/remote/scroll') {
        const body = await readJsonBody<{ deltaY?: number; deltaX?: number; sessionId?: string }>(req);
        const deltaY = Number(body.deltaY ?? 0);
        const deltaX = Number(body.deltaX ?? 0);
        if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)) {
          sendJson(res, 400, { error: 'deltaY and deltaX must be finite numbers' });
          return;
        }
        const targetSessionId = resolveSessionIdParam(req, reqUrl, body.sessionId);
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        try {
          await waitForKeepAlive();
          const out = await browser.remoteScroll(deltaY, deltaX, targetSessionId);
          sendJson(res, 200, out);
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/state') {
        const targetSessionId = resolveSessionIdParam(req, reqUrl);
        const forceScan = reqUrl.searchParams.get('force') === '1';
        const auth = await refreshAuthState(targetSessionId, {
          pauseOnCloudflareChallenge: !forceScan,
        });
        let screenshot: string | null = null;
        if (auth.required && browser.isRunning(targetSessionId)) {
          try {
            const png = await browser.screenshotPng(targetSessionId);
            screenshot = `data:image/png;base64,${png.toString('base64')}`;
          } catch {
            screenshot = null;
          }
        }
        sendJson(res, 200, { ...auth, screenshot, sessionId: targetSessionId ?? browser.getActiveSessionId() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/submit') {
        // Zero-persistence relay: do not log request body, errors with values, or save to disk/history
        keepAlive.recordActivity();
        activeBrowserOps += 1;
        let body: {
          values?: Record<string, string>;
          action?: 'submit' | 'click';
          clickSelector?: string;
          sessionId?: string;
        } | null = await readJsonBody(req);
        try {
          await waitForKeepAlive();
          const targetSessionId = resolveSessionIdParam(req, reqUrl, body?.sessionId);
          const { profile } = await resolveActiveProfile(targetSessionId);
          const vals = body?.values && typeof body.values === 'object' ? body.values : {};
          const result = await browser.submitAuth(
            vals,
            body?.action ?? 'submit',
            body?.clickSelector,
            profile,
            targetSessionId,
          );
          for (const k of Object.keys(vals)) {
            vals[k] = '';
            delete vals[k];
          }
          body = null;
          const auth = await refreshAuthState(result.sessionId, {
            pauseOnCloudflareChallenge: false,
          });
          void emitSessions();
          sendJson(res, 200, {
            ok: true,
            sessionId: result.sessionId,
            filledCount: result.filledCount,
            submitted: result.submitted,
            auth,
          });
        } catch (err) {
          if (body?.values) {
            for (const k of Object.keys(body.values)) {
              body.values[k] = '';
              delete body.values[k];
            }
          }
          body = null;
          logger.error('Auth relay submission failed', {
            error: err instanceof Error ? err.message : 'unknown',
          });
          sendJson(res, 500, { error: 'Auth submission failed' });
        } finally {
          activeBrowserOps -= 1;
          keepAlive.recordActivity();
        }
        return;
      }

      // ---- History Endpoints (Per-site filter + persistent hide/deletion) ----
      if (req.method === 'GET' && pathname === '/api/history') {
        const rawLimit = reqUrl.searchParams.get('limit');
        const defaultLimit = settings.get().historyLimit;
        const limit = rawLimit !== null ? parseHistoryLimit(rawLimit, defaultLimit) : defaultLimit;
        const siteUrl = resolveHistorySiteUrl(reqUrl);
        const rawIncludeHidden = reqUrl.searchParams.get('includeHidden');
        const includeHidden =
          rawIncludeHidden === '0' || rawIncludeHidden?.toLowerCase() === 'false' ? false : true;
        sendJson(res, 200, {
          items: history.list(limit, siteUrl, { includeHidden }),
          site: normalizeSiteKey(siteUrl) || null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/history/clear') {
        const body = await readJsonBody<{ site?: string; url?: string; sessionId?: string }>(req).catch(
          () => ({} as { site?: string; url?: string; sessionId?: string }),
        );
        const siteUrl = resolveHistorySiteUrl(reqUrl, body);
        const deletedCount = history.clear(siteUrl);
        sendJson(res, 200, {
          ok: true,
          deletedCount,
          site: normalizeSiteKey(siteUrl) || null,
        });
        return;
      }

      if (req.method === 'PATCH' && (pathname === '/api/history' || pathname === '/api/history/')) {
        sendJson(res, 400, { error: 'History item id is required' });
        return;
      }

      if (req.method === 'DELETE' && pathname === '/api/history/') {
        sendJson(res, 400, { error: 'History item id is required' });
        return;
      }

      if (req.method === 'DELETE' && pathname === '/api/history') {
        const siteUrl = resolveHistorySiteUrl(reqUrl);
        const deletedCount = history.clear(siteUrl);
        sendJson(res, 200, {
          ok: true,
          deletedCount,
          site: normalizeSiteKey(siteUrl) || null,
        });
        return;
      }

      const patchHistoryMatch = pathname.match(/^\/api\/history\/([^/]+)$/);
      if (req.method === 'PATCH' && patchHistoryMatch) {
        let id: string;
        try {
          id = decodeURIComponent(patchHistoryMatch[1]!).trim();
        } catch {
          sendJson(res, 400, { error: 'Invalid history item id' });
          return;
        }
        if (!id) {
          sendJson(res, 400, { error: 'History item id is required' });
          return;
        }
        let body: { hidden?: unknown };
        try {
          body = await readJsonBody<{ hidden?: unknown }>(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.hidden !== 'boolean') {
          sendJson(res, 400, { error: 'hidden must be a boolean' });
          return;
        }
        const updated = history.setHiddenById(id, body.hidden);
        if (!updated) {
          sendJson(res, 404, { error: 'History item not found' });
          return;
        }
        sendJson(res, 200, { ok: true, item: updated });
        return;
      }

      const deleteHistoryMatch = pathname.match(/^\/api\/history\/([^/]+)$/);
      if (req.method === 'DELETE' && deleteHistoryMatch) {
        let id: string;
        try {
          id = decodeURIComponent(deleteHistoryMatch[1]!).trim();
        } catch {
          sendJson(res, 400, { error: 'Invalid history item id' });
          return;
        }
        if (!id) {
          sendJson(res, 400, { error: 'History item id is required' });
          return;
        }
        const deleted = history.deleteById(id);
        if (!deleted) {
          sendJson(res, 404, { error: 'History item not found' });
          return;
        }
        sendJson(res, 200, { ok: true, deletedId: id });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, settings.get());
        return;
      }

      if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/settings') {
        const body = await readJsonBody<BridgeSettingsPatch>(req);
        let updated: BridgeSettings;
        try {
          updated = settings.update(body);
        } catch (err) {
          if (err instanceof SettingsValidationError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        } finally {
          if (body && typeof body === 'object') {
            if ('geminiApiKey' in body) {
              body.geminiApiKey = '';
              delete body.geminiApiKey;
            }
            if ('openaiApiKey' in body) {
              body.openaiApiKey = '';
              delete body.openaiApiKey;
            }
            if ('groqApiKey' in body) {
              body.groqApiKey = '';
              delete body.groqApiKey;
            }
            if ('elevenlabsApiKey' in body) {
              body.elevenlabsApiKey = '';
              delete body.elevenlabsApiKey;
            }
            if ('clovaSpeechSecretKey' in body) {
              body.clovaSpeechSecretKey = '';
              delete body.clovaSpeechSecretKey;
            }
            if ('clovaCsrClientId' in body) {
              body.clovaCsrClientId = '';
              delete body.clovaCsrClientId;
            }
            if ('clovaCsrClientSecret' in body) {
              body.clovaCsrClientSecret = '';
              delete body.clovaCsrClientSecret;
            }
          }
        }
        keepAlive.updateSettings({
          intervalMin: updated.keepAliveIntervalMin,
          reload: updated.keepAliveReload,
          reloadHours: updated.keepAliveReloadHours,
        });
        sendJson(res, 200, { ok: true, settings: updated });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        logQuietPollingFailure(404, err.message);
        if (!res.headersSent) {
          sendJson(res, 404, { error: err.message });
        }
        return;
      }
      if (err instanceof PromptCancelledError || err instanceof SttAbortedError) {
        logQuietPollingFailure(409, 'Prompt cancelled');
        logger.debug('Prompt cancelled', { path: pathname });
        if (!activePrompt) {
          emitPhase('error', 'Prompt cancelled', { code: 'prompt_cancelled' });
        }
        if (!res.headersSent) {
          sendJson(res, 409, { error: 'Prompt cancelled', code: 'prompt_cancelled', cancelled: true });
        }
        return;
      }
      if (err instanceof SttNoResponseError) {
        logQuietPollingFailure(err.httpStatus, err.message);
        const sttProvider = settings.get().sttProvider;
        logger.error('STT provider did not respond', {
          path: pathname,
          code: err.code,
          provider: sttProvider,
          timeoutMs: err.timeoutMs,
        });
        emitPhase('error', err.message, { code: err.code, sttProvider });
        if (!res.headersSent) {
          sendJson(res, err.httpStatus, { error: err.message, code: err.code, sttProvider });
        }
        return;
      }
      if (err instanceof PromptTimeoutError) {
        logQuietPollingFailure(err.httpStatus, err.message);
        if (err.stage === 'presubmit') {
          const info = await resolveActiveProfile().catch(() => null);
          await sessionMonitor
            .reportPromptNotReady({
              site: info?.profileDisplay || info?.profile.name || 'unknown',
              profile: info?.profile.name || 'unknown',
              url: info?.url || '',
              sessionId: info?.sessionId ?? null,
              reason: err.message,
            })
            .catch(() => {});
        }
        logger.error('API request timed out', { path: pathname, stage: err.stage, code: err.code, error: err.message });
        emitPhase('error', err.message);
        if (!res.headersSent) {
          sendJson(res, err.httpStatus, { error: err.message, code: err.code, stage: err.stage });
        }
        return;
      }
      if (err instanceof PromptPageNotReadyError) {
        logQuietPollingFailure(err.httpStatus, err.message);
        const info = await resolveActiveProfile().catch(() => null);
        await sessionMonitor
          .reportPromptNotReady({
            site: info?.profileDisplay || info?.profile.name || 'unknown',
            profile: info?.profile.name || 'unknown',
            url: info?.url || '',
            sessionId: info?.sessionId ?? null,
            reason: err.message,
          })
          .catch(() => {});
        logger.error('API request failed: page not ready', { path: pathname, code: err.code, error: err.message });
        emitPhase('error', err.message);
        if (!res.headersSent) {
          sendJson(res, err.httpStatus, { error: err.message, code: err.code });
        }
        return;
      }
      if (err instanceof PromptSubmitFailedError) {
        logQuietPollingFailure(err.httpStatus, err.message);
        logger.error('API request failed: prompt submit failed', {
          path: pathname,
          code: err.code,
          error: err.message,
        });
        emitPhase('error', err.message, { code: err.code });
        if (!res.headersSent) {
          sendJson(res, err.httpStatus, { error: err.message, code: err.code });
        }
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      logQuietPollingFailure(500, isSensitiveBodyRoute ? 'request failed' : msg);
      if (!isSensitiveBodyRoute) {
        logger.error('API request failed', { path: pathname, error: msg });
      } else {
        logger.error('API request failed', { path: pathname, error: 'request failed' });
      }
      const suppressSseError =
        isSensitiveBodyRoute ||
        pathname === '/api/screenshot' ||
        pathname === '/api/browser/screenshot' ||
        pathname === '/api/profiles/pick-element' ||
        pathname.startsWith('/api/remote/');
      if (!suppressSseError) {
        emitPhase('error', msg);
      }
      if (!res.headersSent) {
        sendJson(res, 500, { error: msg });
      }
    }
  });

  if (config.browserAutostart) {
    try {
      await browser.ensureStarted();
    } catch (err) {
      logger.warn('Browser autostart failed; server will still run', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const authTimer = setInterval(() => {
    if (!promptBusy && activeBrowserOps === 0 && !keepAliveInFlight && browser.isRunning()) {
      refreshAuthState(undefined, { pauseOnCloudflareChallenge: true }).catch(() => {});
    }
  }, config.authScanIntervalMs);
  authTimer.unref();

  keepAlive.start();
  sessionMonitor.start();
  chromeMemoryMonitor.start();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;

  const initialKeepSettings = settings.get();
  if (
    !closing &&
    config.browserAutostart &&
    browser.isRunning() &&
    initialKeepSettings.keepSiteConnected &&
    initialKeepSettings.lastUrl &&
    isBlankOrInternalUrl(browser.getCurrentUrl())
  ) {
    logger.info('Restoring last connected site in background', {
      keepSiteConnected: true,
    });
    const restoreTarget = initialKeepSettings.lastUrl;
    const navPromise = navigateAndSync(restoreTarget, { source: 'startup-restore' });
    startupRestorePromise = navPromise
      .then(() => undefined)
      .catch((err) => {
        if (!closing) {
          logger.warn('Background startup restore failed', {
            error: err instanceof Error ? err.message : String(err),
          });
          if (currentPhase === 'navigating' && !inFlightNavOp) {
            emitPhase('idle', 'Ready');
          }
        }
      })
      .finally(() => {
        startupRestorePromise = null;
      });
  }

  return {
    server,
    port: actualPort,
    token,
    tokenSource,
    browser,
    stt: localStt,
    keepAlive,
    sessionMonitor,
    chromeMemoryMonitor,
    settings,
    reloadProfiles,
    getProfiles: () => profiles,
    waitForStartupRestore: () => startupRestorePromise ?? Promise.resolve(),
    async close() {
      closing = true;
      clearSseDisconnectGraceTimer();
      await abortActivePrompt('server_close', { waitMs: 500 });
      keepAlive.stop();
      sessionMonitor.stop();
      chromeMemoryMonitor.stop();
      clearInterval(authTimer);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await browser.close();
      await startupRestorePromise?.catch(() => {});
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
