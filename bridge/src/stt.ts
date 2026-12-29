import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CLOVA_SPEECH_INVOKE_URL,
  validateClovaSpeechInvokeUrl,
  type BridgeConfig,
} from './config.js';

export const CLOUD_STT_TIMEOUT_MS = 20_000;

export class SttNoResponseError extends Error {
  readonly httpStatus = 504;
  readonly code = 'stt_no_response';
  readonly provider: string;
  readonly timeoutMs: number;

  constructor(providerLabel: string, timeoutMs: number, message?: string) {
    super(
      message ??
        `${providerLabel} STT no response after ${Math.round(timeoutMs / 1000)}s — check your API key`,
    );
    this.name = 'SttNoResponseError';
    this.provider = providerLabel;
    this.timeoutMs = timeoutMs;
  }
}

export class SttAbortedError extends Error {
  readonly httpStatus = 409;
  readonly code = 'prompt_cancelled';

  constructor() {
    super('Prompt cancelled');
    this.name = 'SttAbortedError';
  }
}

export interface SttAdapter {
  readonly name: string;
  readonly available: boolean;
  readonly detail: string;
  transcribe(wavPath: string, lang: string, signal?: AbortSignal): Promise<string>;
}

export type NonSpeechReason = 'empty' | 'non_speech_tag' | 'punctuation_only';

export interface SanitizedTranscript {
  text: string;
  blocked: boolean;
  reason?: NonSpeechReason;
}

const ONLY_NON_SPEECH_TAGS_RE =
  /^[\s.,!?;:\-–—~`'"]*?(?:(?:\[[^\]]+\]|\([^)]+\)|【[^】]+】|♪[^♪]*♪)[\s.,!?;:\-–—~`'"]*)+$/;

const KNOWN_NON_SPEECH_MARKER_RE =
  /\[(?:blank[\s_-]*audio|silence|no[\s_-]*speech|inaudible|music|applause|laughter|noise|static|cough|sigh|breathing|sound|beep|bell)\]|\((?:blank[\s_-]*audio|silence|no[\s_-]*speech|inaudible|music|applause|laughter|noise|static|cough|sigh|breathing|sound|beep|bell)\)/gi;

const HAS_SPEECH_CHAR_RE = /[\p{L}\p{N}]/u;

export function sanitizeSttTranscript(raw: string): SanitizedTranscript {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { text: '', blocked: true, reason: 'empty' };
  }
  if (ONLY_NON_SPEECH_TAGS_RE.test(trimmed)) {
    return { text: '', blocked: true, reason: 'non_speech_tag' };
  }
  const stripped = trimmed.replace(KNOWN_NON_SPEECH_MARKER_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!stripped) {
    return { text: '', blocked: true, reason: 'non_speech_tag' };
  }
  if (!HAS_SPEECH_CHAR_RE.test(stripped)) {
    return { text: '', blocked: true, reason: 'punctuation_only' };
  }
  return { text: stripped === trimmed ? trimmed : stripped, blocked: false };
}

export function isEmptyTranscriptError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /Whisper HTTP STT returned an empty transcript|STT completed but produced empty transcript/i.test(
    err.message,
  );
}

export function resolveVoiceLang(
  requestLang: string | null | undefined,
  savedLang: string | null | undefined,
): string {
  const req = (requestLang ?? '').trim();
  if (req && req.toLowerCase() !== 'auto') {
    return req;
  }
  const saved = (savedLang ?? '').trim();
  if (saved && saved.toLowerCase() !== 'auto') {
    return saved;
  }
  return 'auto';
}

function commandExists(cmd: string): boolean {
  const checkCmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checkCmd, [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return res.status === 0 && Boolean(res.stdout?.trim());
}

function isWhisperCppMainBinary(): boolean {
  if (!commandExists('main')) return false;
  const res = spawnSync('main', ['--help'], { encoding: 'utf8', timeout: 3000 });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.toLowerCase();
  return combined.includes('whisper') || combined.includes('--model');
}

function splitCommandArgs(template: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

function readTranscriptFromOutdir(outdir: string): string | null {
  if (!fs.existsSync(outdir)) return null;
  const files = fs.readdirSync(outdir);
  const txt = files.find((f) => f.endsWith('.txt'));
  if (txt) {
    return fs.readFileSync(path.join(outdir, txt), 'utf8').trim();
  }
  const jsonFile = files.find((f) => f.endsWith('.json'));
  if (jsonFile) {
    const parsed = JSON.parse(fs.readFileSync(path.join(outdir, jsonFile), 'utf8')) as {
      text?: string;
      transcription?: Array<{ text?: string }>;
    };
    if (typeof parsed.text === 'string') return parsed.text.trim();
    if (Array.isArray(parsed.transcription)) {
      return parsed.transcription
        .map((t) => t.text ?? '')
        .join(' ')
        .trim();
    }
  }
  return null;
}

function runProcess(bin: string, args: string[], timeoutMs = 120000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`STT command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`STT command exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

class MockSttAdapter implements SttAdapter {
  readonly name = 'mock';
  readonly available = true;
  readonly detail: string;

  constructor(private readonly mockText: string) {
    this.detail = 'Mock STT adapter active (testing only)';
  }

  async transcribe(_wavPath: string, lang: string): Promise<string> {
    if (this.mockText) return this.mockText;
    return lang === 'ko' ? '테스트 질문입니다' : 'Hello from mock STT';
  }
}

const DEFAULT_UNAVAILABLE_DETAIL =
  'No local Whisper engine found. Install whisper.cpp (whisper-cli), faster-whisper, or openai-whisper, or set WHISPER_CMD in .env.';

const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'EPIPE',
]);

export function normalizeWhisperUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('WHISPER_URL is empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid WHISPER_URL: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported WHISPER_URL protocol: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1') {
    throw new Error(
      `Refusing non-loopback WHISPER_URL host "${hostname}". Whisper HTTP server must bind only to 127.0.0.1, localhost, or ::1.`,
    );
  }
  if (parsed.pathname === '' || parsed.pathname === '/') {
    parsed.pathname = '/inference';
  }
  return parsed.toString();
}

export function parseWhisperHttpResponse(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    throw new Error('Whisper HTTP STT returned an empty response');
  }
  let isJson = false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
    isJson = true;
  } catch {
    return trimmed;
  }
  if (isJson) {
    if (typeof parsed === 'object' && parsed !== null) {
      const text = (parsed as { text?: unknown }).text;
      if (typeof text === 'string') {
        const cleaned = text.trim();
        if (!cleaned) {
          throw new Error('Whisper HTTP STT returned an empty transcript');
        }
        return cleaned;
      }
      throw new Error('Whisper HTTP STT returned JSON without text');
    }
    if (typeof parsed === 'string') {
      const cleaned = parsed.trim();
      if (!cleaned) {
        throw new Error('Whisper HTTP STT returned an empty transcript');
      }
      return cleaned;
    }
    throw new Error('Whisper HTTP STT returned unsupported JSON payload');
  }
  return trimmed;
}

export function isHttpUnreachableError(err: unknown): boolean {
  const visited = new Set<unknown>();
  const inspect = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== 'object' || depth > 5 || visited.has(node)) {
      return false;
    }
    visited.add(node);
    const code = (node as { code?: unknown }).code;
    if (typeof code === 'string' && UNREACHABLE_ERROR_CODES.has(code)) {
      return true;
    }
    if (node instanceof Error && /fetch failed|econnrefused/i.test(node.message)) {
      return true;
    }
    const cause = (node as { cause?: unknown }).cause;
    if (cause !== undefined && inspect(cause, depth + 1)) {
      return true;
    }
    const errors = (node as { errors?: unknown }).errors;
    if (Array.isArray(errors)) {
      for (const sub of errors) {
        if (inspect(sub, depth + 1)) {
          return true;
        }
      }
    }
    return false;
  };
  return inspect(err, 0);
}

class UnavailableSttAdapter implements SttAdapter {
  readonly name = 'unavailable';
  readonly available = false;
  readonly detail: string;

  constructor(detail?: string) {
    this.detail = detail ?? DEFAULT_UNAVAILABLE_DETAIL;
  }

  async transcribe(): Promise<string> {
    throw new Error(this.detail);
  }
}

export class HttpSttAdapter implements SttAdapter {
  readonly name = 'http';
  readonly available = true;
  readonly endpointUrl: string;
  readonly detail: string;

  constructor(
    rawUrl: string,
    private readonly timeoutMs = 120_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.endpointUrl = normalizeWhisperUrl(rawUrl);
    this.detail = `Whisper HTTP server (${this.endpointUrl})`;
  }

  async transcribe(wavPath: string, lang: string): Promise<string> {
    const wavBytes = await fs.promises.readFile(wavPath);
    const form = new FormData();
    form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), path.basename(wavPath) || 'audio.wav');
    form.append('response_format', 'json');
    form.append('language', lang && lang.trim() ? lang.trim() : 'auto');

    const res = await this.fetchImpl(this.endpointUrl, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw new Error(
        `Whisper HTTP STT failed (${res.status} ${res.statusText}): ${bodyText.trim().slice(0, 300) || 'empty response'}`,
      );
    }
    return parseWhisperHttpResponse(bodyText);
  }
}

export class FallbackSttAdapter implements SttAdapter {
  readonly name: string;
  readonly available: boolean;
  readonly detail: string;

  constructor(
    private readonly primary: SttAdapter,
    private readonly fallback: SttAdapter,
  ) {
    this.name = primary.name;
    this.available = primary.available || fallback.available;
    this.detail = `${primary.detail} (fallback: ${fallback.detail})`;
  }

  async transcribe(wavPath: string, lang: string): Promise<string> {
    try {
      return await this.primary.transcribe(wavPath, lang);
    } catch (err) {
      if (isHttpUnreachableError(err)) {
        return await this.fallback.transcribe(wavPath, lang);
      }
      throw err;
    }
  }
}

class CmdSttAdapter implements SttAdapter {
  readonly available = true;

  constructor(
    readonly name: string,
    readonly detail: string,
    private readonly cmdParts: string[],
    private readonly model: string,
    private readonly tempRoot: string,
  ) {}

  async transcribe(wavPath: string, lang: string): Promise<string> {
    const outdir = fs.mkdtempSync(path.join(this.tempRoot, 'stt-out-'));
    try {
      const effectiveLang = lang && lang !== 'auto' ? lang : 'auto';
      const resolvedParts = this.cmdParts.map((part) =>
        part
          .replaceAll('{input}', wavPath)
          .replaceAll('{model}', this.model)
          .replaceAll('{lang}', effectiveLang)
          .replaceAll('{outdir}', outdir),
      );
      const [bin, ...args] = resolvedParts;
      if (!bin) throw new Error('WHISPER_CMD is empty');
      const { stdout } = await runProcess(bin, args);
      const fromFile = readTranscriptFromOutdir(outdir);
      if (fromFile !== null && fromFile.length > 0) {
        return fromFile;
      }
      // Strip whisper.cpp timestamp prefixes like [00:00:00.000 --> 00:00:02.000]
      const cleaned = stdout
        .split(/\r?\n/)
        .map((line) => line.replace(/^\[\d{2}:\d{2}:\d{2}\.\d+\s*-->\s*\d{2}:\d{2}:\d{2}\.\d+\]\s*/, '').trim())
        .filter(Boolean)
        .join(' ')
        .trim();
      if (!cleaned) {
        throw new Error('STT completed but produced empty transcript');
      }
      return cleaned;
    } finally {
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }
}

export function createSttAdapter(config: BridgeConfig): SttAdapter {
  const tempRoot = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(tempRoot, { recursive: true });

  if (config.sttAdapter === 'mock') {
    return new MockSttAdapter(config.mockSttText);
  }

  if (config.sttAdapter === 'http' || (config.sttAdapter === 'auto' && config.whisperUrl)) {
    if (!config.whisperUrl) {
      return new UnavailableSttAdapter('STT_ADAPTER=http requires WHISPER_URL to be set in .env.');
    }
    const httpAdapter = new HttpSttAdapter(config.whisperUrl);
    if (config.whisperCmd) {
      const parts = splitCommandArgs(config.whisperCmd);
      const cmdAdapter = new CmdSttAdapter(
        'cmd',
        `Custom WHISPER_CMD (${parts[0] ?? 'unknown'})`,
        parts,
        config.whisperModel,
        tempRoot,
      );
      return new FallbackSttAdapter(httpAdapter, cmdAdapter);
    }
    return httpAdapter;
  }

  if (config.whisperCmd) {
    const parts = splitCommandArgs(config.whisperCmd);
    return new CmdSttAdapter('cmd', `Custom WHISPER_CMD (${parts[0] ?? 'unknown'})`, parts, config.whisperModel, tempRoot);
  }

  if (config.sttAdapter === 'cmd') {
    return new UnavailableSttAdapter();
  }

  // Auto-detection order: whisper-cli -> main (whisper.cpp) -> faster-whisper -> whisper
  if (commandExists('whisper-cli')) {
    return new CmdSttAdapter(
      'whisper-cli',
      'Detected whisper-cli on PATH',
      ['whisper-cli', '-m', '{model}', '-l', '{lang}', '-nt', '-f', '{input}'],
      config.whisperModel,
      tempRoot,
    );
  }
  if (isWhisperCppMainBinary()) {
    return new CmdSttAdapter(
      'whisper-cpp-main',
      'Detected whisper.cpp main binary on PATH',
      ['main', '-m', '{model}', '-l', '{lang}', '-nt', '-f', '{input}'],
      config.whisperModel,
      tempRoot,
    );
  }
  if (commandExists('faster-whisper')) {
    return new CmdSttAdapter(
      'faster-whisper',
      'Detected faster-whisper on PATH',
      ['faster-whisper', '{input}', '--model', '{model}', '--language', '{lang}', '--output_dir', '{outdir}', '--output_format', 'txt'],
      config.whisperModel,
      tempRoot,
    );
  }
  if (commandExists('whisper')) {
    return new CmdSttAdapter(
      'whisper',
      'Detected openai-whisper on PATH',
      ['whisper', '{input}', '--model', '{model}', '--output_dir', '{outdir}', '--output_format', 'txt', '--fp16', 'False'],
      config.whisperModel,
      tempRoot,
    );
  }

  return new UnavailableSttAdapter();
}

const BCP47_MAP: Record<string, string> = {
  ko: 'ko-KR',
  en: 'en-US',
  ja: 'ja-JP',
  de: 'de-DE',
  zh: 'zh-CN',
  fr: 'fr-FR',
  es: 'es-ES',
  it: 'it-IT',
  pt: 'pt-BR',
  ru: 'ru-RU',
};

export function mapToBcp47(lang: string): string {
  const trimmed = (lang ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return '';
  const lower = trimmed.toLowerCase();
  if (BCP47_MAP[lower]) return BCP47_MAP[lower];
  const parts = trimmed.split(/[-_]/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0].toLowerCase()}-${parts[1].toUpperCase()}`;
  }
  return lower;
}

export function isDedicatedGeminiTranscribeModel(model: string): boolean {
  return model === 'gemini-transcribe-1' || model === 'gemini-3.5-transcribe';
}

function scrubSecretsText(text: string, secrets: readonly string[]): string {
  if (!text) return '';
  const unique = [...new Set(secrets.map((s) => s.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const s of unique) {
    out = out.split(s).join('[REDACTED]');
  }
  return out;
}

function scrubSecretText(text: string, secret: string): string {
  return scrubSecretsText(text, secret ? [secret] : []);
}

function extractApiErrorMessage(bodyText: string, secret: string | readonly string[]): string {
  const secrets = typeof secret === 'string' ? (secret ? [secret] : []) : secret;
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown; errorMessage?: unknown } | string;
      detail?: { message?: unknown } | string;
      message?: unknown;
      errorMessage?: unknown;
    };
    const msg =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.error?.errorMessage === 'string'
            ? parsed.error.errorMessage
            : typeof parsed.detail === 'string'
              ? parsed.detail
              : typeof parsed.detail?.message === 'string'
                ? parsed.detail.message
                : typeof parsed.errorMessage === 'string'
                  ? parsed.errorMessage
                  : typeof parsed.message === 'string'
                    ? parsed.message
                    : '';
    if (msg) return scrubSecretsText(msg.trim(), secrets).slice(0, 240);
  } catch {
    // not JSON
  }
  return scrubSecretsText(trimmed, secrets).slice(0, 240);
}

function formatCloudHttpError(
  providerLabel: string,
  status: number,
  statusText: string,
  bodyText: string,
  secret: string,
): string {
  const detail = extractApiErrorMessage(bodyText, secret);
  const suffix = detail ? `: ${detail}` : '';
  if (status === 400) {
    return `${providerLabel} STT rejected the request (400 Bad Request)${suffix}`;
  }
  if (status === 401) {
    return `${providerLabel} STT authentication failed (401 Unauthorized) — check your API key${suffix}`;
  }
  if (status === 403) {
    return `${providerLabel} STT access denied (403 Forbidden) — check API key permissions or model access${suffix}`;
  }
  if (status === 429) {
    return `${providerLabel} STT rate limit or quota exceeded (429 Too Many Requests)${suffix}`;
  }
  return `${providerLabel} STT failed (${status}${statusText ? ` ${statusText}` : ''})${suffix}`;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

async function fetchCloudSttText(opts: {
  fetchImpl: typeof fetch;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  providerLabel: string;
  secret?: string;
  secrets?: readonly string[];
  signal?: AbortSignal;
}): Promise<{ res: Response; bodyText: string }> {
  const { fetchImpl, url, init, timeoutMs, providerLabel, secret, secrets, signal } = opts;
  const allSecrets = secrets ?? (secret ? [secret] : []);
  if (signal?.aborted) {
    throw new SttAbortedError();
  }

  const internalCtrl = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rejectRace: ((err: Error) => void) | null = null;

  const racePromise = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });

  const onCallerAbort = () => {
    if (abortedByCaller || timedOut) return;
    abortedByCaller = true;
    internalCtrl.abort('cancelled');
    rejectRace?.(new SttAbortedError());
  };

  if (signal) {
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  timer = setTimeout(() => {
    if (timedOut || abortedByCaller) return;
    timedOut = true;
    internalCtrl.abort('timeout');
    rejectRace?.(new SttNoResponseError(providerLabel, timeoutMs));
  }, Math.max(10, timeoutMs));
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    const workPromise = (async () => {
      const res = await fetchImpl(url, { ...init, signal: internalCtrl.signal });
      const bodyText = await res.text();
      return { res, bodyText };
    })();
    return await Promise.race([workPromise, racePromise]);
  } catch (err) {
    if (err instanceof SttAbortedError || abortedByCaller || signal?.aborted) {
      throw new SttAbortedError();
    }
    if (err instanceof SttNoResponseError || timedOut || isAbortOrTimeoutError(err)) {
      throw new SttNoResponseError(providerLabel, timeoutMs);
    }
    const msg = err instanceof Error ? scrubSecretsText(err.message, allSecrets) : 'Network error';
    throw new SttNoResponseError(
      providerLabel,
      timeoutMs,
      `${providerLabel} STT no response (${msg}) — check your API key`,
    );
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

const GEMINI_TRANSCRIBE_PROMPT =
  'Transcribe the speech in this audio verbatim in the original language. Do not translate, answer, or add commentary. Output only the transcript. If there is no speech, output nothing.';

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        thought?: boolean;
        text?: string;
        audioTranscription?: { text?: string };
      }>;
    };
  }>;
}

export class GeminiSttAdapter implements SttAdapter {
  readonly name = 'gemini';
  readonly available: boolean;
  readonly detail: string;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(
    model: string,
    apiKey: string,
    private readonly timeoutMs = CLOUD_STT_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.model = model.trim() || 'gemini-transcribe-1';
    this.apiKey = apiKey.trim();
    this.available = Boolean(this.apiKey);
    this.detail = this.available
      ? `Gemini STT (${this.model})`
      : `Gemini STT (${this.model}) — API key not set`;
  }

  async transcribe(wavPath: string, lang: string, signal?: AbortSignal): Promise<string> {
    if (!this.apiKey) {
      throw new Error('Gemini API key is not configured. Set it in STT Engine Settings or GEMINI_API_KEY.');
    }
    const wavBytes = await fs.promises.readFile(wavPath);
    const wavBase64 = wavBytes.toString('base64');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;

    let requestBody: Record<string, unknown>;
    if (isDedicatedGeminiTranscribeModel(this.model)) {
      const bcp47 = mapToBcp47(lang);
      requestBody = {
        contents: [
          {
            parts: [{ inlineData: { mimeType: 'audio/wav', data: wavBase64 } }],
          },
        ],
        generationConfig: {
          audioTranscriptionConfig: {
            languageCodes: bcp47 ? [bcp47] : [],
            mode: 'VERBATIM',
          },
        },
      };
    } else {
      const cleanLang = (lang ?? '').trim();
      const langHint =
        cleanLang && cleanLang.toLowerCase() !== 'auto' ? ` Primary language: ${cleanLang}.` : '';
      requestBody = {
        contents: [
          {
            parts: [
              { text: `${GEMINI_TRANSCRIBE_PROMPT}${langHint}` },
              { inline_data: { mime_type: 'audio/wav', data: wavBase64 } },
            ],
          },
        ],
        generationConfig: {
          thinkingConfig: {
            thinkingLevel: this.model === 'gemini-3.8-flash' ? 'low' : 'minimal',
            includeThoughts: false,
          },
        },
      };
    }

    const { res, bodyText } = await fetchCloudSttText({
      fetchImpl: this.fetchImpl,
      url,
      init: {
        method: 'POST',
        headers: {
          'x-goog-api-key': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
      timeoutMs: this.timeoutMs,
      providerLabel: 'Gemini',
      secret: this.apiKey,
      signal,
    });
    if (!res.ok) {
      throw new Error(formatCloudHttpError('Gemini', res.status, res.statusText, bodyText, this.apiKey));
    }

    let data: GeminiGenerateContentResponse;
    try {
      data = JSON.parse(bodyText) as GeminiGenerateContentResponse;
    } catch {
      throw new Error('Gemini STT returned invalid JSON response');
    }
    const parts = data.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
      .filter((p) => p && !p.thought)
      .map((p) => p.audioTranscription?.text ?? p.text ?? '')
      .join('')
      .trim();
  }
}

export class OpenAiSttAdapter implements SttAdapter {
  readonly name = 'openai';
  readonly available: boolean;
  readonly detail: string;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(
    model: string,
    apiKey: string,
    private readonly timeoutMs = CLOUD_STT_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.model = model.trim() || 'gpt-transcribe';
    this.apiKey = apiKey.trim();
    this.available = Boolean(this.apiKey);
    this.detail = this.available
      ? `OpenAI STT (${this.model})`
      : `OpenAI STT (${this.model}) — API key not set`;
  }

  async transcribe(wavPath: string, lang: string, signal?: AbortSignal): Promise<string> {
    if (!this.apiKey) {
      throw new Error('OpenAI API key is not configured. Set it in STT Engine Settings or OPENAI_API_KEY.');
    }
    const wavBytes = await fs.promises.readFile(wavPath);
    const form = new FormData();
    form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', this.model);
    form.append('response_format', 'json');

    const cleanLang = (lang ?? '').trim();
    if (cleanLang && cleanLang.toLowerCase() !== 'auto') {
      const isoLang = cleanLang.split(/[-_]/)[0].toLowerCase();
      if (isoLang) {
        if (this.model === 'gpt-transcribe') {
          form.append('languages[]', isoLang);
        } else {
          form.append('language', isoLang);
        }
      }
    }

    const { res, bodyText } = await fetchCloudSttText({
      fetchImpl: this.fetchImpl,
      url: 'https://api.openai.com/v1/audio/transcriptions',
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
      },
      timeoutMs: this.timeoutMs,
      providerLabel: 'OpenAI',
      secret: this.apiKey,
      signal,
    });
    if (!res.ok) {
      throw new Error(formatCloudHttpError('OpenAI', res.status, res.statusText, bodyText, this.apiKey));
    }

    let data: { text?: unknown };
    try {
      data = JSON.parse(bodyText) as { text?: unknown };
    } catch {
      throw new Error('OpenAI STT returned invalid JSON response');
    }
    return typeof data.text === 'string' ? data.text.trim() : '';
  }
}

export const GROQ_STT_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';

export class GroqSttAdapter implements SttAdapter {
  readonly name = 'groq';
  readonly available: boolean;
  readonly detail: string;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(
    model: string,
    apiKey: string,
    private readonly timeoutMs = CLOUD_STT_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.model = model.trim() || 'whisper-large-v3-turbo';
    this.apiKey = apiKey.trim();
    this.available = Boolean(this.apiKey);
    this.detail = this.available
      ? `Groq STT (${this.model})`
      : `Groq STT (${this.model}) — API key not set`;
  }

  async transcribe(wavPath: string, lang: string, signal?: AbortSignal): Promise<string> {
    if (!this.apiKey) {
      throw new Error('Groq API key is not configured. Set it in STT Engine Settings or GROQ_API_KEY.');
    }
    const wavBytes = await fs.promises.readFile(wavPath);
    const form = new FormData();
    form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', this.model);
    form.append('response_format', 'json');

    const cleanLang = (lang ?? '').trim();
    if (cleanLang && cleanLang.toLowerCase() !== 'auto') {
      const isoLang = cleanLang.split(/[-_]/)[0].toLowerCase();
      if (isoLang) {
        form.append('language', isoLang);
      }
    }

    const { res, bodyText } = await fetchCloudSttText({
      fetchImpl: this.fetchImpl,
      url: GROQ_STT_ENDPOINT,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
      },
      timeoutMs: this.timeoutMs,
      providerLabel: 'Groq',
      secret: this.apiKey,
      signal,
    });
    if (!res.ok) {
      throw new Error(formatCloudHttpError('Groq', res.status, res.statusText, bodyText, this.apiKey));
    }

    let data: { text?: unknown };
    try {
      data = JSON.parse(bodyText) as { text?: unknown };
    } catch {
      throw new Error('Groq STT returned invalid JSON response');
    }
    return typeof data.text === 'string' ? data.text.trim() : '';
  }
}

export const ELEVENLABS_STT_ENDPOINT = 'https://api.elevenlabs.io/v1/speech-to-text';

export class ElevenLabsSttAdapter implements SttAdapter {
  readonly name = 'elevenlabs';
  readonly available: boolean;
  readonly detail: string;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(
    model: string,
    apiKey: string,
    private readonly timeoutMs = CLOUD_STT_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.model = model.trim() || 'scribe_v3';
    this.apiKey = apiKey.trim();
    this.available = Boolean(this.apiKey);
    this.detail = this.available
      ? `ElevenLabs STT (${this.model})`
      : `ElevenLabs STT (${this.model}) - API key not set`;
  }

  async transcribe(wavPath: string, lang: string, signal?: AbortSignal): Promise<string> {
    if (!this.apiKey) {
      throw new Error('ElevenLabs API key is not configured. Set it in STT Engine Settings or ELEVENLABS_API_KEY.');
    }
    const wavBytes = await fs.promises.readFile(wavPath);
    const form = new FormData();
    form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'audio.wav');
    form.append('model_id', this.model);
    form.append('tag_audio_events', 'false');

    const cleanLang = (lang ?? '').trim();
    if (cleanLang && cleanLang.toLowerCase() !== 'auto') {
      const isoLang = cleanLang.split(/[-_]/)[0].toLowerCase();
      if (isoLang) {
        form.append('language_code', isoLang);
      }
    }

    const { res, bodyText } = await fetchCloudSttText({
      fetchImpl: this.fetchImpl,
      url: ELEVENLABS_STT_ENDPOINT,
      init: {
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
        },
        body: form,
      },
      timeoutMs: this.timeoutMs,
      providerLabel: 'ElevenLabs',
      secret: this.apiKey,
      signal,
    });
    if (!res.ok) {
      throw new Error(formatCloudHttpError('ElevenLabs', res.status, res.statusText, bodyText, this.apiKey));
    }

    let data: unknown;
    try {
      data = JSON.parse(bodyText);
    } catch {
      throw new Error('ElevenLabs STT returned invalid JSON response');
    }
    if (!data || typeof data !== 'object') {
      return '';
    }
    const { text, words } = data as { text?: unknown; words?: unknown };
    const hasAudioEvent =
      Array.isArray(words) &&
      words.some(
        (entry) =>
          entry !== null &&
          typeof entry === 'object' &&
          (entry as { type?: unknown }).type === 'audio_event',
      );
    if (hasAudioEvent && Array.isArray(words)) {
      return words
        .filter(
          (entry): entry is { type?: unknown; text: string } =>
            entry !== null &&
            typeof entry === 'object' &&
            (entry as { type?: unknown }).type !== 'audio_event' &&
            typeof (entry as { text?: unknown }).text === 'string',
        )
        .map((entry) => entry.text)
        .join('')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
    }
    return typeof text === 'string' ? text.trim() : '';
  }
}

export const CLOVA_STT_ENDPOINT = 'https://naveropenapi.apigw.ntruss.com/recog/v1/stt';
export const CLOVA_SPEECH_DEFAULT_INVOKE_URL = DEFAULT_CLOVA_SPEECH_INVOKE_URL;
export const CLOVA_BOOSTINGS_MAX_LENGTH = 512;
export const CLOVA_BOOSTINGS_MIN_KEYWORD_LENGTH = 3;

export type ClovaLang = 'Kor' | 'Eng' | 'Jpn' | 'Chn';
export type ClovaSttMode = 'speech' | 'csr' | 'unconfigured';

export interface ClovaSttAdapterOptions {
  speechSecretKey?: string;
  speechInvokeUrl?: string;
  boostings?: string;
  csrClientId?: string;
  csrClientSecret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function mapToClovaLang(lang: string): ClovaLang {
  const trimmed = (lang ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') {
    return 'Kor';
  }
  const primary = trimmed.split(/[-_]/)[0]?.toLowerCase() ?? '';
  if (primary === 'ko') return 'Kor';
  if (primary === 'en') return 'Eng';
  if (primary === 'ja') return 'Jpn';
  if (primary === 'zh') return 'Chn';
  return 'Kor';
}

export function buildClovaSpeechEndpoint(invokeUrl?: string | null): string {
  const validated = validateClovaSpeechInvokeUrl(invokeUrl ?? '');
  const base = validated || DEFAULT_CLOVA_SPEECH_INVOKE_URL;
  const parsed = new URL(base);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  let finalPath: string;
  if (cleanPath.endsWith('/recog/v1/stt')) {
    finalPath = cleanPath;
  } else if (cleanPath.endsWith('/recog/v1')) {
    finalPath = `${cleanPath}/stt`;
  } else {
    finalPath = `${cleanPath}/recog/v1/stt`;
  }
  return `${parsed.origin}${finalPath}`;
}

export function formatClovaBoostings(raw?: string | null): string {
  if (!raw) return '';
  const keywords = raw
    .split(',')
    .map((s) => s.trim())
    .filter((w) => w.length >= CLOVA_BOOSTINGS_MIN_KEYWORD_LENGTH);
  const selected: string[] = [];
  let totalLen = 0;
  for (const kw of keywords) {
    const addedLen = selected.length === 0 ? kw.length : 1 + kw.length;
    if (totalLen + addedLen > CLOVA_BOOSTINGS_MAX_LENGTH) {
      break;
    }
    selected.push(kw);
    totalLen += addedLen;
  }
  return selected.join('\t');
}

const CLOVA_ERROR_CODE_RE = /\b(STT00[0-7]|STT99[89])\b/i;

function formatClovaHttpError(
  status: number,
  statusText: string,
  bodyText: string,
  secrets: readonly string[],
  mode: 'speech' | 'csr',
): string {
  const detail = extractApiErrorMessage(bodyText, secrets);
  const suffix = detail ? `: ${detail}` : '';
  const codeMatch = bodyText.match(CLOVA_ERROR_CODE_RE);
  const code = codeMatch ? codeMatch[1].toUpperCase() : null;
  let msg: string;
  switch (code) {
    case 'STT000':
      msg = `Naver CLOVA STT audio too large (${status} STT000: max 3 MB)${suffix}`;
      break;
    case 'STT001':
      msg = `Naver CLOVA STT audio length exceeded (${status} STT001: max 60 seconds)${suffix}`;
      break;
    case 'STT002':
      msg = `Naver CLOVA STT invalid content type (${status} STT002: expected application/octet-stream)${suffix}`;
      break;
    case 'STT003':
      msg = `Naver CLOVA STT empty audio data (${status} STT003)${suffix}`;
      break;
    case 'STT004':
      msg = `Naver CLOVA STT empty language parameter (${status} STT004)${suffix}`;
      break;
    case 'STT005':
      msg = `Naver CLOVA STT invalid language parameter (${status} STT005)${suffix}`;
      break;
    case 'STT006':
      msg = `Naver CLOVA STT audio pre-processing failed (${status} STT006: check wav/mp3/flac format)${suffix}`;
      break;
    case 'STT007':
      msg = `Naver CLOVA STT audio too short (${status} STT007: must be longer than 400 ms)${suffix}`;
      break;
    case 'STT998':
      msg = `Naver CLOVA STT recognition failed (${status} STT998)${suffix}`;
      break;
    case 'STT999':
      msg = `Naver CLOVA STT internal server error (${status} STT999)${suffix}`;
      break;
    default:
      if (mode === 'speech') {
        if (status === 401) {
          msg = `Naver CLOVA Speech STT authentication failed (401 Unauthorized) — check the Secret Key and Invoke URL (CLOVA Speech domain)${suffix}`;
        } else if (status === 403) {
          msg = `Naver CLOVA Speech STT access denied (403 Forbidden) — check the Secret Key and Invoke URL (CLOVA Speech domain)${suffix}`;
        } else if (status === 400) {
          msg = `Naver CLOVA Speech STT rejected the request (400 Bad Request)${suffix}`;
        } else if (status === 429) {
          msg = `Naver CLOVA Speech STT quota exceeded (429 Too Many Requests)${suffix}`;
        } else {
          msg = `Naver CLOVA Speech STT failed (${status}${statusText ? ` ${statusText}` : ''})${suffix}`;
        }
      } else if (status === 401) {
        msg = `Naver CLOVA STT authentication failed (401 Unauthorized) — check your Client ID and Client Secret${suffix}`;
      } else if (status === 403) {
        msg = `Naver CLOVA STT access denied (403 Forbidden) — check your credentials and permissions${suffix}`;
      } else if (status === 429) {
        msg = `Naver CLOVA STT quota exceeded (429 Too Many Requests) — check quota and ensure CSR is enabled for the Application in the NAVER Cloud console${suffix}`;
      } else {
        msg = `Naver CLOVA STT failed (${status}${statusText ? ` ${statusText}` : ''})${suffix}`;
      }
      break;
  }
  return scrubSecretsText(msg, secrets);
}

export class ClovaSttAdapter implements SttAdapter {
  readonly name = 'clova';
  readonly mode: ClovaSttMode;
  readonly available: boolean;
  readonly detail: string;
  private readonly speechSecretKey: string;
  private readonly speechInvokeUrl: string;
  private readonly speechEndpoint: string | null = null;
  private readonly invokeUrlError: string | null = null;
  private readonly boostings: string;
  private readonly csrClientId: string;
  private readonly csrClientSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClovaSttAdapterOptions = {}) {
    this.speechSecretKey = (options.speechSecretKey ?? '').trim();
    this.speechInvokeUrl = (options.speechInvokeUrl ?? '').trim();
    this.boostings = (options.boostings ?? '').trim();
    this.csrClientId = (options.csrClientId ?? '').trim();
    this.csrClientSecret = (options.csrClientSecret ?? '').trim();
    this.timeoutMs = options.timeoutMs ?? CLOUD_STT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;

    if (this.speechSecretKey) {
      this.mode = 'speech';
      try {
        this.speechEndpoint = buildClovaSpeechEndpoint(this.speechInvokeUrl);
        this.available = true;
        this.detail = 'Naver CLOVA Speech';
      } catch (err) {
        this.invokeUrlError = err instanceof Error ? err.message : String(err);
        this.available = false;
        this.detail = `Naver CLOVA Speech - ${this.invokeUrlError}`;
      }
    } else if (this.csrClientId && this.csrClientSecret) {
      this.mode = 'csr';
      this.available = true;
      this.detail = 'Naver CLOVA Speech (legacy CSR)';
    } else {
      this.mode = 'unconfigured';
      this.available = false;
      this.detail = 'Naver CLOVA Speech - credentials not set';
    }
  }

  async transcribe(wavPath: string, lang: string, signal?: AbortSignal): Promise<string> {
    const allSecrets = [this.speechSecretKey, this.csrClientId, this.csrClientSecret].filter(Boolean);
    if (this.mode === 'unconfigured') {
      throw new Error(
        'Naver CLOVA Speech credentials are not configured. Set CLOVA_SPEECH_SECRET_KEY in .env or configure it in STT Engine Settings (or set legacy CLOVA_CSR_CLIENT_ID / CLOVA_CSR_CLIENT_SECRET).',
      );
    }

    let res: Response;
    let bodyText: string;

    if (this.mode === 'speech') {
      if (this.invokeUrlError || !this.speechEndpoint) {
        throw new Error(this.invokeUrlError || 'Invalid CLOVA Speech Invoke URL');
      }
      const wavBytes = await fs.promises.readFile(wavPath);
      const clovaLang = mapToClovaLang(lang);
      const boostings = clovaLang === 'Kor' ? formatClovaBoostings(this.boostings) : '';
      const url = boostings
        ? `${this.speechEndpoint}?lang=${clovaLang}&boostings=${encodeURIComponent(boostings)}`
        : `${this.speechEndpoint}?lang=${clovaLang}`;

      ({ res, bodyText } = await fetchCloudSttText({
        fetchImpl: this.fetchImpl,
        url,
        init: {
          method: 'POST',
          headers: {
            'X-CLOVASPEECH-API-KEY': this.speechSecretKey,
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(wavBytes),
        },
        timeoutMs: this.timeoutMs,
        providerLabel: 'CLOVA',
        secrets: allSecrets,
        signal,
      }));
      if (!res.ok) {
        throw new Error(formatClovaHttpError(res.status, res.statusText, bodyText, allSecrets, 'speech'));
      }
    } else {
      const wavBytes = await fs.promises.readFile(wavPath);
      const clovaLang = mapToClovaLang(lang);
      const url = `${CLOVA_STT_ENDPOINT}?lang=${clovaLang}`;

      ({ res, bodyText } = await fetchCloudSttText({
        fetchImpl: this.fetchImpl,
        url,
        init: {
          method: 'POST',
          headers: {
            'x-ncp-apigw-api-key-id': this.csrClientId,
            'x-ncp-apigw-api-key': this.csrClientSecret,
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(wavBytes),
        },
        timeoutMs: this.timeoutMs,
        providerLabel: 'CLOVA',
        secrets: allSecrets,
        signal,
      }));
      if (!res.ok) {
        throw new Error(formatClovaHttpError(res.status, res.statusText, bodyText, allSecrets, 'csr'));
      }
    }

    let data: unknown;
    try {
      data = JSON.parse(bodyText);
    } catch {
      throw new Error('Naver CLOVA STT returned invalid JSON response');
    }
    if (!data || typeof data !== 'object') {
      return '';
    }
    const { text } = data as { text?: unknown };
    return typeof text === 'string' ? text.trim() : '';
  }
}
