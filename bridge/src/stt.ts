import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BridgeConfig } from './config.js';

export interface SttAdapter {
  readonly name: string;
  readonly available: boolean;
  readonly detail: string;
  transcribe(wavPath: string, lang: string): Promise<string>;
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

export const CLOUD_STT_TIMEOUT_MS = 15_000;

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

function scrubSecretText(text: string, secret: string): string {
  if (!text) return '';
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

function extractApiErrorMessage(bodyText: string, secret: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } | string; message?: unknown };
    const msg =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : '';
    if (msg) return scrubSecretText(msg.trim(), secret).slice(0, 240);
  } catch {
    // not JSON
  }
  return scrubSecretText(trimmed, secret).slice(0, 240);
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

  async transcribe(wavPath: string, lang: string): Promise<string> {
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

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'x-goog-api-key': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new Error(`Gemini STT timed out after ${Math.round(this.timeoutMs / 1000)}s`);
      }
      const msg = err instanceof Error ? scrubSecretText(err.message, this.apiKey) : 'Network error';
      throw new Error(`Gemini STT request failed: ${msg}`);
    }

    const bodyText = await res.text();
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

  async transcribe(wavPath: string, lang: string): Promise<string> {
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

    let res: Response;
    try {
      res = await this.fetchImpl('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new Error(`OpenAI STT timed out after ${Math.round(this.timeoutMs / 1000)}s`);
      }
      const msg = err instanceof Error ? scrubSecretText(err.message, this.apiKey) : 'Network error';
      throw new Error(`OpenAI STT request failed: ${msg}`);
    }

    const bodyText = await res.text();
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

  async transcribe(wavPath: string, lang: string): Promise<string> {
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

    let res: Response;
    try {
      res = await this.fetchImpl(GROQ_STT_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new Error(`Groq STT timed out after ${Math.round(this.timeoutMs / 1000)}s`);
      }
      const msg = err instanceof Error ? scrubSecretText(err.message, this.apiKey) : 'Network error';
      throw new Error(`Groq STT request failed: ${msg}`);
    }

    const bodyText = await res.text();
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
