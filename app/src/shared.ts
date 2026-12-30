import { getLocale, t, type Locale } from './i18n/index.js';

export interface CleanedAnswer {
  text: string;
  sources: number | null;
}

const UI_NOISE_LINES = new Set([
  'copy',
  'copy code',
  'copied',
  'copied!',
  'regenerate',
  'regenerate response',
  'good response',
  'bad response',
  'share',
  'edit',
  'retry',
  'read aloud',
]);

export function detectAndStripSources(input: string): CleanedAnswer {
  let sources: number | null = null;
  let text = input;
  const patterns: RegExp[] = [
    /(?:^|\n)\s*Internal Sources?\s*[:\-]?\s*(\d+)\s*(?=\n|$)/gi,
    /(?:^|\n)\s*Sources?\s*[:\-]\s*(\d+)\s*(?=\n|$)/gi,
    /\bInternal Sources?\s+(\d+)\b/gi,
  ];
  for (const re of patterns) {
    text = text.replace(re, (_match, numStr: string) => {
      const n = Number.parseInt(numStr, 10);
      if (Number.isFinite(n) && n >= 0) {
        sources = sources === null ? n : Math.max(sources, n);
      }
      return '\n';
    });
  }
  return { text, sources };
}

export function cleanAnswerText(raw: string): CleanedAnswer {
  if (!raw) return { text: '', sources: null };
  const srcResult = detectAndStripSources(raw.replace(/\r\n/g, '\n'));
  let text = srcResult.text;

  text = text.replace(/```[a-zA-Z0-9_+-]*\n?/g, '');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
  text = text.replace(/\[\d+(?:\s*,\s*\d+)*\]/g, '');
  text = text.replace(/【\d+(?:\s*,\s*\d+)*】/g, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, '$1$2');
  text = text.replace(/\*\*/g, '').replace(/__/g, '');
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/^\s*[*\u2022\u25cf\u25aa]\s+/gm, '- ');
  text = text.replace(/^\s*-\s+/gm, '- ');

  const cleanedLines: string[] = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.replace(/[ \t]+/g, ' ').trim();
    if (!trimmed) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== '') {
        cleanedLines.push('');
      }
      continue;
    }
    if (UI_NOISE_LINES.has(trimmed.toLowerCase())) continue;
    cleanedLines.push(trimmed);
  }
  while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === '') {
    cleanedLines.pop();
  }
  return { text: cleanedLines.join('\n').trim(), sources: srcResult.sources };
}

export function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3040 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function stringDisplayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charDisplayWidth(ch);
  return w;
}

export function wrapTextForHud(text: string, maxCols = 42): string[] {
  const out: string[] = [];
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }
    let line = '';
    let lineWidth = 0;
    const tokens = trimmed.split(/(\s+)/);
    for (const token of tokens) {
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        if (lineWidth > 0 && lineWidth + 1 <= maxCols) {
          line += ' ';
          lineWidth += 1;
        }
        continue;
      }
      const tokenWidth = stringDisplayWidth(token);
      if (lineWidth > 0 && lineWidth + tokenWidth <= maxCols) {
        line += token;
        lineWidth += tokenWidth;
      } else if (tokenWidth <= maxCols) {
        if (line) out.push(line.trimEnd());
        line = token;
        lineWidth = tokenWidth;
      } else {
        if (line) {
          out.push(line.trimEnd());
          line = '';
          lineWidth = 0;
        }
        for (const ch of token) {
          const cw = charDisplayWidth(ch);
          if (lineWidth > 0 && lineWidth + cw > maxCols) {
            out.push(line.trimEnd());
            line = ch;
            lineWidth = cw;
          } else {
            line += ch;
            lineWidth += cw;
          }
        }
      }
    }
    if (line) out.push(line.trimEnd());
  }
  return out;
}

export interface PaginateOptions {
  maxCols?: number;
  linesPerPage?: number;
  sources?: number | null;
}

export function paginateForHud(text: string, opts: PaginateOptions = {}): string[] {
  const maxCols = opts.maxCols ?? 42;
  const linesPerPage = Math.max(2, opts.linesPerPage ?? 9);
  const bodyLinesPerPage = Math.max(1, linesPerPage - 1);
  const sources = opts.sources ?? null;

  const trimmed = text.trim();
  const noReplyText = t('hud.reply.noText');
  const lines = trimmed ? wrapTextForHud(trimmed, maxCols) : [noReplyText];
  while (lines.length > 1 && lines[0] === '') lines.shift();
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();

  const chunks: string[][] = [];
  for (let i = 0; i < lines.length; i += bodyLinesPerPage) {
    chunks.push(lines.slice(i, i + bodyLinesPerPage));
  }
  if (chunks.length === 0) chunks.push([noReplyText]);

  const total = chunks.length;
  return chunks.map((chunk, idx) => {
    const footer =
      sources !== null && sources > 0
        ? t('hud.page.footerWithSources', { current: idx + 1, total, count: sources })
        : `${idx + 1}/${total}`;
    return `${chunk.join('\n')}\n${footer}`;
  });
}

// Protobuf omits CLICK_EVENT = 0 on the wire; normalize undefined -> 0.
export function normalizeEventType(eventType: number | undefined | null): number {
  return eventType === undefined || eventType === null ? 0 : eventType;
}

export interface HudGestureEventLike {
  textEvent?: { eventType?: number | null };
  listEvent?: { eventType?: number | null };
  sysEvent?: {
    eventType?: number | null;
    imuData?: unknown;
    systemExitReasonCode?: number | null;
  };
}

export function extractHudGestureEventType(event: HudGestureEventLike): number | null {
  const candidates = [event.textEvent, event.listEvent, event.sysEvent];
  for (const obj of candidates) {
    if (obj && obj.eventType === 9) return 9;
  }
  for (const obj of candidates) {
    if (obj && obj.eventType === 10) return 10;
  }
  for (const obj of candidates) {
    if (obj && obj.eventType !== undefined && obj.eventType !== null) {
      return normalizeEventType(obj.eventType);
    }
  }
  const inputObj = event.textEvent ?? event.listEvent ?? event.sysEvent;
  if (!inputObj) return null;
  if (
    !event.textEvent &&
    !event.listEvent &&
    event.sysEvent &&
    event.sysEvent.eventType == null &&
    (event.sysEvent.imuData !== undefined || event.sysEvent.systemExitReasonCode !== undefined)
  ) {
    return null;
  }
  return normalizeEventType(inputObj.eventType);
}

export interface ParsedPairing {
  url: string;
  token: string | null;
}

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(t('error.urlEmpty'));
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(t('error.unsupportedUrlProtocol', { protocol: parsed.protocol }));
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function parsePairingInput(raw: string): ParsedPairing {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(t('error.pairingEmpty'));
  }
  if (/^evwt:\/\/pair\b/i.test(trimmed)) {
    const parsed = new URL(trimmed);
    const bridgeUrl = parsed.searchParams.get('url');
    if (!bridgeUrl) {
      throw new Error(t('error.pairingMissingUrl'));
    }
    const token = parsed.searchParams.get('token');
    return {
      url: normalizeUrl(bridgeUrl),
      token: token && token.trim() ? token.trim() : null,
    };
  }
  return {
    url: normalizeUrl(trimmed),
    token: null,
  };
}

export function concatPcmChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function normalizePcmChunk(raw: unknown): Uint8Array | null {
  if (raw == null) return null;
  if (raw instanceof Uint8Array) {
    return raw.byteLength > 0 ? new Uint8Array(raw) : null;
  }
  if (raw instanceof ArrayBuffer) {
    return raw.byteLength > 0 ? new Uint8Array(raw.slice(0)) : null;
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength <= 0) return null;
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return new Uint8Array(view);
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = Number(raw[i]) & 0xff;
    }
    return out;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const bin = atob(trimmed);
      if (bin.length === 0) return null;
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i) & 0xff;
      }
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

export function encodePcm16ToWav(pcm: Uint8Array, sampleRate = 16000, channels = 1): ArrayBuffer {
  const bytesPerSample = 2;
  const blockAlign = Math.max(1, channels * bytesPerSample);
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcm.byteLength - (pcm.byteLength % blockAlign);
  const alignedPcm = dataSize === pcm.byteLength ? pcm : pcm.subarray(0, dataSize);
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);

  const writeAscii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  new Uint8Array(buf, 44).set(alignedPcm);
  return buf;
}

export function computeRmsEnergy(pcm: Uint8Array): number {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export function truncateForHud(text: string, maxChars = 980): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3)}...`;
}

export const HUD_MENU_IDS = {
  NEW_CHAT: 1,
  RECENT_HISTORY: 2,
  SWITCH_SITE: 3,
  TOGGLE_WHISPER: 4,
} as const;

export type HistoryScope = 'all' | 'site';
export const DEFAULT_HISTORY_SCOPE: HistoryScope = 'all';
export const HUD_MENU_ITEM_MAX_CHARS = 64;
export const HUD_OS_MENU_ITEM_MAX_UTF8_BYTES = 32;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLengthSafe(text: string): number {
  if (utf8Encoder) {
    return utf8Encoder.encode(text).byteLength;
  }
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

export function truncateUtf8BytesSafe(text: string, maxBytes: number): string {
  const limit = Math.max(0, Math.trunc(maxBytes));
  if (limit <= 0) return '';
  if (utf8ByteLengthSafe(text) <= limit) return text;
  const ellipsis = limit >= 3 ? '...' : '.'.repeat(limit);
  const ellipsisBytes = utf8ByteLengthSafe(ellipsis);
  const budget = Math.max(0, limit - ellipsisBytes);
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const chBytes = utf8ByteLengthSafe(ch);
    if (bytes + chBytes > budget) break;
    out += ch;
    bytes += chBytes;
  }
  const trimmed = out.trimEnd();
  if (!trimmed) return ellipsis;
  return `${trimmed}${ellipsis}`;
}

export function normalizeHistoryScope(value: unknown): HistoryScope {
  return value === 'site' ? 'site' : 'all';
}

export function truncateCodePointsSafe(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.trunc(maxChars));
  if (limit === 0) return '';
  if (text.length <= limit) return text;
  const ellipsis = limit >= 3 ? '...' : '.'.repeat(limit);
  const budget = Math.max(0, limit - ellipsis.length);
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > budget) break;
    out += ch;
  }
  const trimmed = out.trimEnd();
  if (!trimmed) return ellipsis;
  return `${trimmed}${ellipsis}`;
}

export function resolveActiveHistorySiteName(opts: {
  siteLabel?: string | null;
  url?: string | null;
  bookmarks?: readonly HudBookmarkLike[];
}): string {
  return resolveHistoryBookmarkName(
    {
      siteLabel: opts.siteLabel ?? undefined,
      url: opts.url ?? undefined,
    },
    opts.bookmarks ?? [],
  );
}

export function formatHistoryScopeTitle(opts: {
  scope: HistoryScope;
  siteLabel?: string | null;
  url?: string | null;
  bookmarks?: readonly HudBookmarkLike[];
  locale?: Locale;
  maxChars?: number;
  maxUtf8Bytes?: number;
}): string {
  const scope = normalizeHistoryScope(opts.scope);
  const maxChars = typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars) ? Math.trunc(opts.maxChars) : undefined;
  const maxUtf8Bytes =
    typeof opts.maxUtf8Bytes === 'number' && Number.isFinite(opts.maxUtf8Bytes) ? Math.trunc(opts.maxUtf8Bytes) : undefined;
  if (scope === 'all') {
    const label = t('history.scopeTitleAll', undefined, opts.locale);
    const charLimited = maxChars !== undefined ? truncateCodePointsSafe(label, maxChars) : label;
    return maxUtf8Bytes !== undefined ? truncateUtf8BytesSafe(charLimited, maxUtf8Bytes) : charLimited;
  }
  const siteName = resolveActiveHistorySiteName(opts);
  if (!siteName) {
    const fallback = t('hud.menu.recentHistory', undefined, opts.locale);
    const charLimited = maxChars !== undefined ? truncateCodePointsSafe(fallback, maxChars) : fallback;
    return maxUtf8Bytes !== undefined ? truncateUtf8BytesSafe(charLimited, maxUtf8Bytes) : charLimited;
  }
  const full = t('history.scopeTitleSite', { site: siteName }, opts.locale);
  const fitsChars = maxChars === undefined || full.length <= maxChars;
  const fitsBytes = maxUtf8Bytes === undefined || utf8ByteLengthSafe(full) <= maxUtf8Bytes;
  if (fitsChars && fitsBytes) {
    return full;
  }
  if (maxUtf8Bytes !== undefined) {
    const overhead = utf8ByteLengthSafe(t('history.scopeTitleSite', { site: '' }, opts.locale));
    const remaining = maxUtf8Bytes - overhead;
    if (remaining >= 6) {
      const truncatedSite = truncateUtf8BytesSafe(siteName, remaining);
      const fitted = t('history.scopeTitleSite', { site: truncatedSite }, opts.locale);
      const charCapped = maxChars !== undefined && fitted.length > maxChars ? truncateCodePointsSafe(fitted, maxChars) : fitted;
      return truncateUtf8BytesSafe(charCapped, maxUtf8Bytes);
    }
    const base = t('hud.menu.recentHistory', undefined, opts.locale);
    const compactOverhead = utf8ByteLengthSafe(`${base} ()`);
    const compactRemaining = maxUtf8Bytes - compactOverhead;
    if (compactRemaining >= 4) {
      const truncatedSite = truncateUtf8BytesSafe(siteName, compactRemaining);
      const compact = `${base} (${truncatedSite})`;
      const charCapped = maxChars !== undefined && compact.length > maxChars ? truncateCodePointsSafe(compact, maxChars) : compact;
      return truncateUtf8BytesSafe(charCapped, maxUtf8Bytes);
    }
    const charCapped = maxChars !== undefined ? truncateCodePointsSafe(base, maxChars) : base;
    return truncateUtf8BytesSafe(charCapped, maxUtf8Bytes);
  }
  const overhead = t('history.scopeTitleSite', { site: '' }, opts.locale).length;
  const siteBudget = Math.max(4, maxChars! - overhead);
  const truncatedSite = truncateCodePointsSafe(siteName, siteBudget);
  const fitted = t('history.scopeTitleSite', { site: truncatedSite }, opts.locale);
  return fitted.length <= maxChars! ? fitted : truncateCodePointsSafe(fitted, maxChars!);
}

export function resolveHistoryRequestOpts(
  scope: HistoryScope,
  activeUrl?: string | null,
  sessionId?: string | null,
): { site?: string; sessionId?: string } | undefined {
  if (normalizeHistoryScope(scope) === 'all') return undefined;
  const site = (activeUrl ?? '').trim() || undefined;
  const sid = (sessionId ?? '').trim() || undefined;
  return {
    ...(site ? { site } : {}),
    ...(sid ? { sessionId: sid } : {}),
  };
}

export function applyHistoryScopeFilter<T extends { url?: string | null }>(
  items: readonly T[],
  scope: HistoryScope,
  activeUrl?: string | null,
): T[] {
  if (normalizeHistoryScope(scope) === 'all') return [...items];
  return activeUrl ? filterHistoryBySite(items, activeUrl) : [...items];
}

export function resolveClearHistoryConfirmMessage(opts: {
  scope: HistoryScope;
  siteLabel?: string | null;
  url?: string | null;
  bookmarks?: readonly HudBookmarkLike[];
  locale?: Locale;
}): string {
  if (normalizeHistoryScope(opts.scope) === 'all') {
    return t('history.clearConfirmAllPrompt', undefined, opts.locale);
  }
  const siteKey = normalizeSiteKey(opts.url);
  if (!siteKey) {
    return t('history.clearConfirmAllPrompt', undefined, opts.locale);
  }
  const displaySite = resolveActiveHistorySiteName(opts) || siteKey;
  return t('history.clearConfirmPrompt', { site: displaySite }, opts.locale);
}

export interface HudMenuOptions {
  historyScope?: HistoryScope;
  siteLabel?: string | null;
  siteUrl?: string | null;
  bookmarks?: readonly HudBookmarkLike[];
  quietVoiceBoost?: boolean;
  maxUtf8Bytes?: number;
}

export function getHudMenuItems(
  locale?: Locale,
  opts?: HudMenuOptions,
): ReadonlyArray<{ itemID: number; itemName: string }> {
  const maxUtf8Bytes =
    typeof opts?.maxUtf8Bytes === 'number' && Number.isFinite(opts.maxUtf8Bytes) ? Math.trunc(opts.maxUtf8Bytes) : undefined;
  const recentHistoryName = formatHistoryScopeTitle({
    scope: normalizeHistoryScope(opts?.historyScope),
    siteLabel: opts?.siteLabel,
    url: opts?.siteUrl,
    bookmarks: opts?.bookmarks,
    locale,
    maxChars: HUD_MENU_ITEM_MAX_CHARS,
    ...(maxUtf8Bytes !== undefined ? { maxUtf8Bytes } : {}),
  });
  const newChatLabel = t('hud.menu.newChat', undefined, locale);
  const switchSiteLabel = t('hud.menu.switchSite', undefined, locale);
  const whisperLabel = t(
    opts?.quietVoiceBoost ? 'hud.menu.whisperOn' : 'hud.menu.whisperOff',
    undefined,
    locale,
  );
  return [
    {
      itemID: HUD_MENU_IDS.NEW_CHAT,
      itemName: maxUtf8Bytes !== undefined ? truncateUtf8BytesSafe(newChatLabel, maxUtf8Bytes) : newChatLabel,
    },
    { itemID: HUD_MENU_IDS.RECENT_HISTORY, itemName: recentHistoryName },
    {
      itemID: HUD_MENU_IDS.SWITCH_SITE,
      itemName: maxUtf8Bytes !== undefined ? truncateUtf8BytesSafe(switchSiteLabel, maxUtf8Bytes) : switchSiteLabel,
    },
    {
      itemID: HUD_MENU_IDS.TOGGLE_WHISPER,
      itemName: maxUtf8Bytes !== undefined ? truncateUtf8BytesSafe(whisperLabel, maxUtf8Bytes) : whisperLabel,
    },
  ];
}

export function getHudOsMenuItems(
  locale?: Locale,
  opts?: Omit<HudMenuOptions, 'maxUtf8Bytes'>,
): ReadonlyArray<{ itemID: number; itemName: string }> {
  return getHudMenuItems(locale, { ...opts, maxUtf8Bytes: HUD_OS_MENU_ITEM_MAX_UTF8_BYTES });
}

export const HUD_MENU_ITEMS = getHudMenuItems();

export interface HudMenuViewState {
  selectedIndex: number;
}

export function createHudMenuState(selectedIndex = 0): HudMenuViewState {
  const count = getHudMenuItems().length;
  const clamped = Math.max(0, Math.min(Math.max(0, count - 1), Math.trunc(selectedIndex)));
  return { selectedIndex: clamped };
}

export function moveHudMenuSelection(state: HudMenuViewState, delta: number): HudMenuViewState {
  const count = getHudMenuItems().length;
  if (count === 0) return state;
  const next = Math.max(0, Math.min(count - 1, state.selectedIndex + delta));
  if (next === state.selectedIndex) return state;
  return { selectedIndex: next };
}

export function renderHudMenu(
  state: HudMenuViewState,
  opts?: { maxCols?: number; locale?: Locale } & HudMenuOptions,
): string {
  const locale = opts?.locale;
  const maxCols = opts?.maxCols ?? 42;
  const items = getHudMenuItems(locale, opts);
  const total = items.length;
  const idx = Math.max(0, Math.min(Math.max(0, total - 1), state.selectedIndex));
  const header = t('hud.menu.header', undefined, locale);
  const rows = items.map((item, i) => {
    const prefix = i === idx ? `> ${i + 1}. ` : `  ${i + 1}. `;
    const budget = Math.max(4, maxCols - stringDisplayWidth(prefix));
    return `${prefix}${truncateByDisplayWidth(item.itemName, budget)}`;
  });
  const footer = t('hud.menu.footer', { index: idx + 1, total }, locale);
  return [header, ...rows, footer].join('\n');
}

export interface HudConfirmViewState {
  transcript: string;
  selectedIndex: 0 | 1;
  countdownSec?: number | null;
  sttDurationMs?: number | null;
  sttProvider?: string | null;
}

export function createHudConfirmState(
  transcript: string,
  meta?: { countdownSec?: number | null; sttDurationMs?: number | null; sttProvider?: string | null },
): HudConfirmViewState {
  const countdownSec =
    typeof meta?.countdownSec === 'number' && Number.isFinite(meta.countdownSec) && meta.countdownSec > 0
      ? Math.round(meta.countdownSec)
      : null;
  return {
    transcript,
    selectedIndex: 0,
    ...(countdownSec !== null ? { countdownSec } : {}),
    ...(meta?.sttDurationMs !== undefined ? { sttDurationMs: meta.sttDurationMs } : {}),
    ...(meta?.sttProvider !== undefined ? { sttProvider: meta.sttProvider } : {}),
  };
}

export function moveHudConfirmSelection(
  state: HudConfirmViewState,
  delta: number,
): HudConfirmViewState {
  const next = Math.max(0, Math.min(1, state.selectedIndex + delta)) as 0 | 1;
  if (next === state.selectedIndex) return state;
  return { ...state, selectedIndex: next };
}

export function renderHudConfirmPrompt(
  state: HudConfirmViewState,
  opts?: { maxCols?: number; maxLines?: number; locale?: Locale },
): string {
  const locale = opts?.locale;
  const maxCols = opts?.maxCols ?? 42;
  const maxLines = Math.max(4, opts?.maxLines ?? 6);
  const header = truncateByDisplayWidth(t('hud.confirm.header', undefined, locale), maxCols);
  const yesBase = t('hud.confirm.yes', undefined, locale);
  const yesLabel =
    typeof state.countdownSec === 'number' && state.countdownSec > 0
      ? `${yesBase} (${state.countdownSec}s)`
      : yesBase;
  const labels = [
    yesLabel,
    t('hud.confirm.no', undefined, locale),
  ];
  const choiceRows = labels.map((label, i) => {
    const prefix = i === state.selectedIndex ? `> ${i + 1}. ` : `  ${i + 1}. `;
    const budget = Math.max(4, maxCols - stringDisplayWidth(prefix));
    return `${prefix}${truncateByDisplayWidth(label, budget)}`;
  });
  const maxTranscriptLines = Math.max(1, maxLines - 1 - choiceRows.length);
  const collapsed = state.transcript.replace(/\s+/g, ' ').trim();
  const questionText = t('hud.qa.questionLine', { text: collapsed }, locale);
  const wrapped = wrapTextForHud(questionText, maxCols).filter((line) => line.length > 0);
  const lines = wrapped.length > 0 ? wrapped : [truncateByDisplayWidth(questionText, maxCols)];
  let transcriptLines: string[];
  if (lines.length > maxTranscriptLines) {
    transcriptLines = lines.slice(0, maxTranscriptLines);
    const lastIdx = transcriptLines.length - 1;
    const lastLine = transcriptLines[lastIdx]!;
    const ellipsis = '...';
    const target = Math.max(0, maxCols - ellipsis.length);
    let out = '';
    let width = 0;
    for (const ch of lastLine) {
      const cw = charDisplayWidth(ch);
      if (width + cw > target) break;
      out += ch;
      width += cw;
    }
    const trimmed = out.trimEnd();
    transcriptLines[lastIdx] = trimmed ? `${trimmed}${ellipsis}` : ellipsis.slice(0, maxCols);
  } else {
    transcriptLines = lines;
  }
  return [header, ...transcriptLines, ...choiceRows].join('\n');
}

export interface HudSiteSessionLike {
  sessionId: string;
  url: string;
  title?: string;
  profileDisplay?: string;
  profile?: string;
  active?: boolean;
}

export interface HudBookmarkLike {
  id: string;
  name: string;
  url: string;
  profile?: string;
}

export interface HudSiteItem {
  key: string;
  label: string;
  url: string;
  sessionId?: string;
  isLive: boolean;
  isActive: boolean;
}

// Header + rows + footer must fit the 288px G2 HUD (6 lines total).
export const HUD_SITE_VISIBLE_ROWS = 4;

export interface HudSiteViewState {
  items: HudSiteItem[];
  selectedIndex: number;
  windowStart: number;
}

export function normalizeSiteKey(url?: string | null): string {
  const raw = (url ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

export function filterHistoryBySite<T extends { url?: string | null }>(
  items: readonly T[],
  activeUrl?: string | null,
): T[] {
  const targetKey = normalizeSiteKey(activeUrl);
  if (!targetKey) return [...items];
  return items.filter((item) => {
    const itemKey = normalizeSiteKey(item.url);
    return itemKey === targetKey || itemKey === '';
  });
}

interface ParsedComparableUrl {
  host: string;
  port: string;
  path: string;
}

const RAW_GENERIC_PROFILE_DISPLAY = 'generic (auto-hook)';

export function isRawGenericProfileDisplay(label?: string | null): boolean {
  const lower = (label ?? '').trim().toLowerCase();
  return lower === RAW_GENERIC_PROFILE_DISPLAY || lower === 'generic';
}

function parseComparableHttpUrl(raw?: string | null): ParsedComparableUrl | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (/^(?:about|chrome|file|javascript|data):/i.test(trimmed)) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const rawHost = parsed.hostname.toLowerCase();
  const stripped = rawHost.replace(/^www\./i, '');
  const host = stripped || rawHost;
  if (!host) return null;
  const port = parsed.port || '';
  const cleanedPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  const path = cleanedPath || '/';
  return { host, port, path };
}

function comparableHostPortKey(url?: string | null): string {
  const parsed = parseComparableHttpUrl(url);
  if (!parsed) return '';
  return parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host;
}

function shortHostFromUrl(url: string): string {
  const parsed = parseComparableHttpUrl(url);
  if (parsed) return parsed.host;
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

export function findMatchingBookmarkName(
  url: string | null | undefined,
  bookmarks: readonly HudBookmarkLike[] = [],
): string | null {
  const target = parseComparableHttpUrl(url);
  if (!target || bookmarks.length === 0) return null;

  let bestName: string | null = null;
  let bestTier = -1;
  let bestPathLen = -1;

  for (const bm of bookmarks) {
    if (!bm || typeof bm.name !== 'string' || typeof bm.url !== 'string') continue;
    const name = bm.name.trim();
    const rawUrl = bm.url.trim();
    if (!name || !rawUrl) continue;
    const cand = parseComparableHttpUrl(rawUrl);
    if (!cand) continue;
    if (cand.host !== target.host || cand.port !== target.port) continue;

    let tier: number;
    let pathLen = 0;
    if (cand.path !== '/') {
      if (target.path === cand.path || target.path.startsWith(`${cand.path}/`)) {
        tier = 2;
        pathLen = cand.path.length;
      } else {
        tier = 0;
        pathLen = cand.path.length;
      }
    } else {
      tier = 1;
      pathLen = 0;
    }

    if (tier > bestTier || (tier === bestTier && pathLen > bestPathLen)) {
      bestName = name;
      bestTier = tier;
      bestPathLen = pathLen;
    }
  }

  return bestName;
}

export function resolveDisplaySiteLabel(opts: {
  siteLabel?: string | null;
  url?: string | null;
  bookmarks?: readonly HudBookmarkLike[];
}): string {
  const url = (opts.url ?? '').trim();
  const rawLabel = (opts.siteLabel ?? '').trim();
  const bmName = opts.bookmarks?.length ? findMatchingBookmarkName(url, opts.bookmarks) : null;
  if (bmName) return bmName;
  if (rawLabel && !isRawGenericProfileDisplay(rawLabel)) return rawLabel;
  if (url && !isBlankBrowserUrl(url)) {
    const host = shortHostFromUrl(url);
    if (host) return host;
  }
  return rawLabel;
}

function cleanHostnameFromHistoryUrl(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || isBlankBrowserUrl(trimmed)) return '';
  if (/^(?:about|chrome|file|javascript|data):/i.test(trimmed)) return '';
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  let parsed: URL;
  try {
    if (hasScheme) {
      parsed = new URL(trimmed);
    } else {
      if (/\s/.test(trimmed)) return '';
      if (!trimmed.includes('.') && !/^localhost(?::\d+)?(?:\/|$)/i.test(trimmed)) return '';
      parsed = new URL(`https://${trimmed}`);
    }
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  const host = parsed.hostname.toLowerCase().replace(/^www\./i, '');
  return host;
}

export function resolveHistoryBookmarkName(
  item: Pick<ReplyHistoryLike, 'siteLabel' | 'url'>,
  bookmarks: readonly HudBookmarkLike[] = [],
): string {
  const url = (item.url ?? '').trim();
  if (bookmarks.length > 0 && url) {
    const bmName = findMatchingBookmarkName(url, bookmarks);
    if (bmName) return bmName.replace(/\s+/g, ' ').trim();
  }
  const rawLabel = (item.siteLabel ?? '').replace(/\s+/g, ' ').trim();
  if (rawLabel && !isRawGenericProfileDisplay(rawLabel)) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawLabel)) {
      return cleanHostnameFromHistoryUrl(rawLabel);
    }
    return rawLabel;
  }
  if (url) {
    const host = cleanHostnameFromHistoryUrl(url);
    if (host) return host;
  }
  return '';
}

export interface WebViewHistoryRowParts {
  indexLabel: string;
  siteName: string;
  promptText: string;
  rowText: string;
  hidden: boolean;
  hiddenBadge: string;
}

export function formatWebViewHistoryRow(
  item: Pick<ReplyHistoryLike, 'prompt' | 'siteLabel' | 'url' | 'hidden'>,
  indexOneBased: number,
  bookmarks?: readonly HudBookmarkLike[],
  emptyQuestionText?: string,
  locale?: Locale,
): WebViewHistoryRowParts {
  const num = Number.isFinite(indexOneBased) && indexOneBased >= 1 ? Math.floor(indexOneBased) : 1;
  const indexLabel = `${num}.`;
  const siteName = resolveHistoryBookmarkName(item, bookmarks);
  const fallback = emptyQuestionText ?? t('history.emptyQuestion', undefined, locale);
  const promptText = (item.prompt ?? '').replace(/\s+/g, ' ').trim() || fallback;
  const rowText = siteName ? `${indexLabel} ${siteName}  ${promptText}` : `${indexLabel} ${promptText}`;
  const hidden = item.hidden === true;
  const hiddenBadge = hidden ? t('history.hiddenBadge', undefined, locale) : '';
  return { indexLabel, siteName, promptText, rowText, hidden, hiddenBadge };
}

export function resolveSessionDisplayLabel(
  session: Pick<HudSiteSessionLike, 'url' | 'profile' | 'profileDisplay'>,
  bookmarks: readonly HudBookmarkLike[] = [],
): string {
  const url = (session.url ?? '').trim();
  const bmName = bookmarks.length > 0 ? findMatchingBookmarkName(url, bookmarks) : null;
  if (bmName) return bmName;

  const display = (session.profileDisplay ?? '').trim();
  if (display && !isRawGenericProfileDisplay(display)) {
    return display;
  }

  const profile = (session.profile ?? '').trim();
  if (profile && profile !== 'generic') {
    return profile;
  }

  if (url && !isBlankBrowserUrl(url)) {
    const host = shortHostFromUrl(url);
    if (host) return host;
  }

  return display || profile;
}

export function buildHudSiteItems(
  sessions: readonly HudSiteSessionLike[],
  bookmarks: readonly HudBookmarkLike[],
): HudSiteItem[] {
  const out: HudSiteItem[] = [];
  const seenSessionHostKeys = new Set<string>();
  const seenExactUrls = new Set<string>();

  for (const s of sessions) {
    const url = (s.url ?? '').trim();
    if (!url || isBlankBrowserUrl(url)) continue;
    const label =
      resolveSessionDisplayLabel(s, bookmarks) ||
      (s.title ?? '').trim() ||
      shortHostFromUrl(url) ||
      url;
    const hostKey = comparableHostPortKey(url);
    if (hostKey) seenSessionHostKeys.add(hostKey);
    seenExactUrls.add(url.replace(/#.*$/, ''));
    out.push({
      key: `live:${s.sessionId}`,
      label,
      url,
      sessionId: s.sessionId,
      isLive: true,
      isActive: Boolean(s.active),
    });
  }

  for (const bm of bookmarks) {
    const url = (bm.url ?? '').trim();
    if (!url || isBlankBrowserUrl(url)) continue;
    const cleanUrl = url.replace(/#.*$/, '');
    const hostKey = comparableHostPortKey(url);
    if (seenExactUrls.has(cleanUrl)) continue;
    // Skip duplicate non-loopback bookmarks whose normalized host+port is already an open tab
    const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
    if (!isLoopback && hostKey && seenSessionHostKeys.has(hostKey)) continue;
    out.push({
      key: `bm:${bm.id || cleanUrl}`,
      label: bm.name.trim() || shortHostFromUrl(url) || url,
      url,
      isLive: false,
      isActive: false,
    });
  }
  return out;
}

export function createHudSiteState(items: readonly HudSiteItem[]): HudSiteViewState {
  const activeIdx = items.findIndex((it) => it.isActive);
  const selectedIndex = activeIdx >= 0 ? activeIdx : 0;
  const maxStart = Math.max(0, items.length - HUD_SITE_VISIBLE_ROWS);
  const windowStart = Math.max(0, Math.min(maxStart, selectedIndex));
  return {
    items: [...items],
    selectedIndex,
    windowStart,
  };
}

export function moveHudSiteSelection(
  state: HudSiteViewState,
  delta: number,
  visibleRows = HUD_SITE_VISIBLE_ROWS,
): HudSiteViewState {
  if (state.items.length === 0) return state;
  const rows = Math.max(1, visibleRows);
  const maxIndex = state.items.length - 1;
  const nextIndex = Math.max(0, Math.min(maxIndex, state.selectedIndex + delta));
  let nextWindowStart = state.windowStart;
  if (nextIndex < nextWindowStart) {
    nextWindowStart = nextIndex;
  } else if (nextIndex >= nextWindowStart + rows) {
    nextWindowStart = nextIndex - rows + 1;
  }
  const maxWindowStart = Math.max(0, state.items.length - rows);
  nextWindowStart = Math.max(0, Math.min(maxWindowStart, nextWindowStart));
  if (nextIndex === state.selectedIndex && nextWindowStart === state.windowStart) {
    return state;
  }
  return {
    ...state,
    selectedIndex: nextIndex,
    windowStart: nextWindowStart,
  };
}

export function renderHudSiteList(
  state: HudSiteViewState,
  opts?: { maxCols?: number; visibleRows?: number; locale?: Locale },
): string {
  const locale = opts?.locale;
  const total = state.items.length;
  if (total === 0) return t('hud.sites.empty', undefined, locale);
  const maxCols = opts?.maxCols ?? 42;
  const visibleRows = Math.max(1, opts?.visibleRows ?? HUD_SITE_VISIBLE_ROWS);
  const header = t('hud.sites.header', { index: state.selectedIndex + 1, total }, locale);
  const windowEnd = Math.min(total, state.windowStart + visibleRows);
  const rows: string[] = [];
  for (let idx = state.windowStart; idx < windowEnd; idx += 1) {
    const item = state.items[idx]!;
    const marker = item.isActive ? '*' : item.isLive ? '+' : '-';
    const prefix = idx === state.selectedIndex ? `> [${marker}] ` : `  [${marker}] `;
    const budget = Math.max(4, maxCols - stringDisplayWidth(prefix));
    rows.push(`${prefix}${truncateByDisplayWidth(item.label, budget)}`);
  }
  const footer = t('hud.sites.footer', { start: state.windowStart + 1, end: windowEnd, total }, locale);
  return [header, ...rows, footer].join('\n');
}

export interface TapCoordinateInput {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  naturalWidth: number;
  naturalHeight: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface MappedTapResult {
  x: number;
  y: number;
  markerX: number;
  markerY: number;
}

export function mapTapToViewportCoords(input: TapCoordinateInput): MappedTapResult | null {
  const {
    clientX,
    clientY,
    rectLeft,
    rectTop,
    rectWidth,
    rectHeight,
    naturalWidth,
    naturalHeight,
  } = input;
  if (rectWidth <= 0 || rectHeight <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
    return null;
  }
  const vpW = input.viewportWidth ?? naturalWidth;
  const vpH = input.viewportHeight ?? naturalHeight;
  const imgAspect = naturalWidth / naturalHeight;
  const boxAspect = rectWidth / rectHeight;

  let renderWidth: number;
  let renderHeight: number;
  let offsetX: number;
  let offsetY: number;

  if (boxAspect > imgAspect) {
    // Pillarboxed (black bars on left/right)
    renderHeight = rectHeight;
    renderWidth = rectHeight * imgAspect;
    offsetX = (rectWidth - renderWidth) / 2;
    offsetY = 0;
  } else {
    // Letterboxed (black bars on top/bottom)
    renderWidth = rectWidth;
    renderHeight = rectWidth / imgAspect;
    offsetX = 0;
    offsetY = (rectHeight - renderHeight) / 2;
  }

  const localX = clientX - rectLeft;
  const localY = clientY - rectTop;
  const imgLocalX = localX - offsetX;
  const imgLocalY = localY - offsetY;

  if (imgLocalX < 0 || imgLocalX > renderWidth || imgLocalY < 0 || imgLocalY > renderHeight) {
    return null;
  }

  const normX = Math.max(0, Math.min(1, imgLocalX / renderWidth));
  const normY = Math.max(0, Math.min(1, imgLocalY / renderHeight));
  const x = Math.max(0, Math.min(vpW - 1, Math.round(normX * vpW)));
  const y = Math.max(0, Math.min(vpH - 1, Math.round(normY * vpH)));

  return {
    x,
    y,
    markerX: localX,
    markerY: localY,
  };
}

export const MIRROR_ZOOM_MIN = 1;
export const MIRROR_ZOOM_MAX = 4;
export const MIRROR_ZOOM_STEP = 0.5;
export const MIRROR_TAP_SLOP_PX = 8;

/** CSS transform applied to the mirror image: translate(panX, panY) scale(scale), origin 0 0. */
export interface MirrorZoomView {
  scale: number;
  panX: number;
  panY: number;
}

/** Untransformed layout box of the mirror image plus the screenshot's natural size. */
export interface MirrorZoomLayout {
  boxWidth: number;
  boxHeight: number;
  naturalWidth: number;
  naturalHeight: number;
}

export const DEFAULT_MIRROR_ZOOM_VIEW: Readonly<MirrorZoomView> = Object.freeze({ scale: 1, panX: 0, panY: 0 });

function roundZoomValue(value: number): number {
  return Math.round(value * 1000) / 1000 + 0;
}

export function clampMirrorZoomScale(scale: number): number {
  if (!Number.isFinite(scale)) return MIRROR_ZOOM_MIN;
  return Math.max(MIRROR_ZOOM_MIN, Math.min(MIRROR_ZOOM_MAX, roundZoomValue(scale)));
}

export function stepMirrorZoomScale(scale: number, direction: 1 | -1): number {
  const current = clampMirrorZoomScale(scale);
  const steps = (current - MIRROR_ZOOM_MIN) / MIRROR_ZOOM_STEP;
  const eps = 1e-6;
  const nextSteps = direction > 0 ? Math.floor(steps + eps) + 1 : Math.ceil(steps - eps) - 1;
  return clampMirrorZoomScale(MIRROR_ZOOM_MIN + nextSteps * MIRROR_ZOOM_STEP);
}

export function canZoomMirrorIn(scale: number): boolean {
  return clampMirrorZoomScale(scale) < MIRROR_ZOOM_MAX;
}

export function canZoomMirrorOut(scale: number): boolean {
  return clampMirrorZoomScale(scale) > MIRROR_ZOOM_MIN;
}

export function formatMirrorZoomPercent(scale: number): string {
  return `${Math.round(clampMirrorZoomScale(scale) * 100)}%`;
}

function containedContentRect(
  layout: MirrorZoomLayout,
): { left: number; top: number; width: number; height: number } | null {
  const { boxWidth, boxHeight, naturalWidth, naturalHeight } = layout;
  if (!(boxWidth > 0) || !(boxHeight > 0)) return null;
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) {
    return { left: 0, top: 0, width: boxWidth, height: boxHeight };
  }
  const imgAspect = naturalWidth / naturalHeight;
  if (boxWidth / boxHeight > imgAspect) {
    const width = boxHeight * imgAspect;
    return { left: (boxWidth - width) / 2, top: 0, width, height: boxHeight };
  }
  const height = boxWidth / imgAspect;
  return { left: 0, top: (boxHeight - height) / 2, width: boxWidth, height };
}

/**
 * Clamps pan so the visible (object-fit: contain) image content always covers the
 * box when it is larger than the box, and stays centered when it is smaller.
 */
export function clampMirrorPan(view: MirrorZoomView, layout: MirrorZoomLayout | null): MirrorZoomView {
  const scale = clampMirrorZoomScale(view.scale);
  const content = layout ? containedContentRect(layout) : null;
  if (!layout || !content) return { scale, panX: 0, panY: 0 };
  const clampAxis = (pan: number, box: number, start: number, size: number): number => {
    const scaledStart = start * scale;
    const scaledSize = size * scale;
    if (scaledSize <= box + 1e-6) return roundZoomValue(box / 2 - (scaledStart + scaledSize / 2));
    const max = -scaledStart;
    const min = box - (scaledStart + scaledSize);
    return roundZoomValue(Math.max(min, Math.min(max, Number.isFinite(pan) ? pan : 0)));
  };
  return {
    scale,
    panX: clampAxis(view.panX, layout.boxWidth, content.left, content.width),
    panY: clampAxis(view.panY, layout.boxHeight, content.top, content.height),
  };
}

/** Zooms to `nextScale` keeping the box-local focal point fixed on screen. */
export function zoomMirrorViewAt(
  view: MirrorZoomView,
  layout: MirrorZoomLayout | null,
  nextScale: number,
  focalX: number,
  focalY: number,
): MirrorZoomView {
  const current = clampMirrorZoomScale(view.scale);
  const scale = clampMirrorZoomScale(nextScale);
  const contentX = (focalX - view.panX) / current;
  const contentY = (focalY - view.panY) / current;
  return clampMirrorPan(
    { scale, panX: focalX - contentX * scale, panY: focalY - contentY * scale },
    layout,
  );
}

export interface ZoomedTapCoordinateInput extends TapCoordinateInput {
  view: MirrorZoomView;
}

/**
 * Maps a tap through the zoom/pan transform and the letterbox to remote viewport
 * coordinates. rect* must describe the untransformed layout box of the image.
 * markerX/markerY are the on-screen tap position relative to that box.
 */
export function mapZoomedTapToViewportCoords(input: ZoomedTapCoordinateInput): MappedTapResult | null {
  const scale = clampMirrorZoomScale(input.view.scale);
  const localX = input.clientX - input.rectLeft;
  const localY = input.clientY - input.rectTop;
  const mapped = mapTapToViewportCoords({
    ...input,
    clientX: input.rectLeft + (localX - input.view.panX) / scale,
    clientY: input.rectTop + (localY - input.view.panY) / scale,
  });
  if (!mapped) return null;
  return { x: mapped.x, y: mapped.y, markerX: localX, markerY: localY };
}

export type MirrorGestureResult =
  | { kind: 'none' }
  | { kind: 'view'; view: MirrorZoomView }
  | { kind: 'tap'; x: number; y: number };

const GESTURE_NONE: MirrorGestureResult = { kind: 'none' };

/**
 * Pointer gesture state machine for the fullscreen mirror. All coordinates are
 * local to the untransformed image box. A tap is reported only for a single
 * pointer that never moved beyond the slop and was never part of a pinch,
 * pan, or cancellation.
 */
export class MirrorZoomGesture {
  private view: MirrorZoomView = { ...DEFAULT_MIRROR_ZOOM_VIEW };
  private layout: MirrorZoomLayout | null = null;
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private mode: 'idle' | 'press' | 'drag' | 'pinch' = 'idle';
  private suppressTap = false;
  private tapPointerId: number | null = null;
  private pressX = 0;
  private pressY = 0;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartPanX = 0;
  private dragStartPanY = 0;
  private pinchStartDist = 1;
  private pinchStartScale = 1;
  private pinchContentX = 0;
  private pinchContentY = 0;
  private readonly slopPx: number;

  constructor(opts?: { slopPx?: number }) {
    this.slopPx = opts?.slopPx ?? MIRROR_TAP_SLOP_PX;
  }

  getView(): MirrorZoomView {
    return { ...this.view };
  }

  getLayout(): MirrorZoomLayout | null {
    return this.layout ? { ...this.layout } : null;
  }

  isGestureActive(): boolean {
    return this.pointers.size > 0;
  }

  canZoomIn(): boolean {
    return canZoomMirrorIn(this.view.scale);
  }

  canZoomOut(): boolean {
    return canZoomMirrorOut(this.view.scale);
  }

  setLayout(layout: MirrorZoomLayout): MirrorZoomView {
    const prev = this.layout;
    if (
      !prev ||
      prev.boxWidth !== layout.boxWidth ||
      prev.boxHeight !== layout.boxHeight ||
      prev.naturalWidth !== layout.naturalWidth ||
      prev.naturalHeight !== layout.naturalHeight
    ) {
      this.layout = { ...layout };
      this.view = clampMirrorPan(this.view, this.layout);
    }
    return this.getView();
  }

  reset(): MirrorZoomView {
    this.view = { ...DEFAULT_MIRROR_ZOOM_VIEW };
    this.pointers.clear();
    this.mode = 'idle';
    this.suppressTap = false;
    this.tapPointerId = null;
    return this.getView();
  }

  zoomTo(scale: number, focalX?: number, focalY?: number): MirrorZoomView {
    const fx = focalX ?? (this.layout ? this.layout.boxWidth / 2 : 0);
    const fy = focalY ?? (this.layout ? this.layout.boxHeight / 2 : 0);
    this.view = zoomMirrorViewAt(this.view, this.layout, scale, fx, fy);
    return this.getView();
  }

  zoomIn(focalX?: number, focalY?: number): MirrorZoomView {
    return this.zoomTo(stepMirrorZoomScale(this.view.scale, 1), focalX, focalY);
  }

  zoomOut(focalX?: number, focalY?: number): MirrorZoomView {
    return this.zoomTo(stepMirrorZoomScale(this.view.scale, -1), focalX, focalY);
  }

  wheel(deltaY: number, focalX: number, focalY: number): MirrorZoomView {
    if (!Number.isFinite(deltaY) || deltaY === 0) return this.getView();
    const limited = Math.max(-300, Math.min(300, deltaY));
    return this.zoomTo(this.view.scale * Math.exp(-limited * 0.002), focalX, focalY);
  }

  pointerDown(id: number, x: number, y: number): MirrorGestureResult {
    this.pointers.set(id, { x, y });
    if (this.pointers.size === 1) {
      this.mode = 'press';
      this.suppressTap = false;
      this.tapPointerId = id;
      this.pressX = x;
      this.pressY = y;
      this.beginDrag(x, y);
    } else {
      this.suppressTap = true;
      this.beginPinch();
    }
    return GESTURE_NONE;
  }

  pointerMove(id: number, x: number, y: number): MirrorGestureResult {
    const p = this.pointers.get(id);
    if (!p) return GESTURE_NONE;
    p.x = x;
    p.y = y;
    if (this.mode === 'pinch') {
      return this.updatePinch();
    }
    if (this.mode === 'press') {
      if (Math.hypot(x - this.pressX, y - this.pressY) < this.slopPx) return GESTURE_NONE;
      this.mode = 'drag';
      this.suppressTap = true;
      this.beginDrag(x, y);
      return GESTURE_NONE;
    }
    if (this.mode === 'drag') {
      if (this.view.scale <= MIRROR_ZOOM_MIN) return GESTURE_NONE;
      this.view = clampMirrorPan(
        {
          scale: this.view.scale,
          panX: this.dragStartPanX + (x - this.dragStartX),
          panY: this.dragStartPanY + (y - this.dragStartY),
        },
        this.layout,
      );
      return { kind: 'view', view: this.getView() };
    }
    return GESTURE_NONE;
  }

  pointerUp(id: number, x: number, y: number): MirrorGestureResult {
    if (!this.pointers.has(id)) return GESTURE_NONE;
    this.pointers.delete(id);
    const isTap =
      this.mode === 'press' &&
      !this.suppressTap &&
      id === this.tapPointerId &&
      this.pointers.size === 0 &&
      Math.hypot(x - this.pressX, y - this.pressY) < this.slopPx;
    this.afterPointerRemoved();
    return isTap ? { kind: 'tap', x, y } : GESTURE_NONE;
  }

  pointerCancel(id: number): MirrorGestureResult {
    if (!this.pointers.has(id)) return GESTURE_NONE;
    this.pointers.delete(id);
    this.suppressTap = true;
    this.afterPointerRemoved();
    return GESTURE_NONE;
  }

  private afterPointerRemoved(): void {
    if (this.pointers.size === 0) {
      this.mode = 'idle';
      this.tapPointerId = null;
      return;
    }
    if (this.pointers.size === 1) {
      const [remaining] = this.pointers.values();
      this.mode = 'drag';
      this.suppressTap = true;
      this.beginDrag(remaining!.x, remaining!.y);
      return;
    }
    this.beginPinch();
  }

  private beginDrag(x: number, y: number): void {
    this.dragStartX = x;
    this.dragStartY = y;
    this.dragStartPanX = this.view.panX;
    this.dragStartPanY = this.view.panY;
  }

  private pinchPoints(): { midX: number; midY: number; dist: number } {
    const [a, b] = this.pointers.values();
    return {
      midX: (a!.x + b!.x) / 2,
      midY: (a!.y + b!.y) / 2,
      dist: Math.hypot(a!.x - b!.x, a!.y - b!.y),
    };
  }

  private beginPinch(): void {
    this.mode = 'pinch';
    const { midX, midY, dist } = this.pinchPoints();
    this.pinchStartDist = Math.max(dist, 1);
    this.pinchStartScale = this.view.scale;
    this.pinchContentX = (midX - this.view.panX) / this.view.scale;
    this.pinchContentY = (midY - this.view.panY) / this.view.scale;
  }

  private updatePinch(): MirrorGestureResult {
    const { midX, midY, dist } = this.pinchPoints();
    const scale = clampMirrorZoomScale(this.pinchStartScale * (Math.max(dist, 1) / this.pinchStartDist));
    this.view = clampMirrorPan(
      { scale, panX: midX - this.pinchContentX * scale, panY: midY - this.pinchContentY * scale },
      this.layout,
    );
    return { kind: 'view', view: this.getView() };
  }
}

export interface ClipboardFallbackEnv {
  clipboardWriteText?: ((text: string) => Promise<void>) | null;
  execCommandCopy?: ((text: string) => boolean) | null;
}

export async function copyTextWithFallback(
  text: string,
  env: ClipboardFallbackEnv,
): Promise<{ ok: boolean; method: 'clipboard' | 'execCommand' | 'none' }> {
  if (!text) {
    return { ok: false, method: 'none' };
  }
  if (typeof env.clipboardWriteText === 'function') {
    try {
      await env.clipboardWriteText(text);
      return { ok: true, method: 'clipboard' };
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof env.execCommandCopy === 'function') {
    try {
      const ok = env.execCommandCopy(text);
      return ok ? { ok: true, method: 'execCommand' } : { ok: false, method: 'none' };
    } catch {
      return { ok: false, method: 'none' };
    }
  }
  return { ok: false, method: 'none' };
}

export const DEFAULT_HISTORY_LIMIT = 20;
export const MIN_HISTORY_LIMIT = 1;
export const MAX_HISTORY_LIMIT = 50;
export const HISTORY_LIMIT_OPTIONS = [10, 20, 50] as const;

export function normalizeHistoryLimit(val: unknown, fallback = DEFAULT_HISTORY_LIMIT): number {
  return clampIntSetting(val, MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT, fallback);
}

export function getVisibleHistoryItems<T>(items: readonly T[], limit = DEFAULT_HISTORY_LIMIT): T[] {
  return items.slice(0, normalizeHistoryLimit(limit));
}

export function filterVisibleHudHistoryItems<T extends { hidden?: boolean }>(
  items: readonly T[],
  limit = DEFAULT_HISTORY_LIMIT,
): T[] {
  const nonHidden = items.filter((item) => item.hidden !== true);
  return getVisibleHistoryItems(nonHidden, limit);
}

export function getWebViewHistoryItems<T extends { hidden?: boolean }>(
  items: readonly T[],
  limit = DEFAULT_HISTORY_LIMIT,
): T[] {
  const maxVisible = normalizeHistoryLimit(limit);
  let visibleCount = 0;
  const out: T[] = [];
  for (const item of items) {
    if (item.hidden === true) {
      out.push(item);
    } else if (visibleCount < maxVisible) {
      visibleCount += 1;
      out.push(item);
    }
  }
  return out;
}

export function toggleExpandedHistoryId(expandedIds: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(expandedIds);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

export function pruneExpandedHistoryIds(
  expandedIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> {
  const allowed = new Set(visibleIds);
  const next = new Set<string>();
  for (const id of expandedIds) {
    if (allowed.has(id)) next.add(id);
  }
  return next;
}

export const DEFAULT_QUIET_VOICE_BOOST = false;

export function normalizeQuietVoiceBoost(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === '1' || lower === 'true' || lower === 'yes') return true;
    if (lower === '0' || lower === 'false' || lower === 'no') return false;
  }
  return DEFAULT_QUIET_VOICE_BOOST;
}

export const DEFAULT_CONFIRM_BEFORE_SEND = false;
export const DEFAULT_CONFIRM_AUTO_SECONDS = 3;
export const MIN_CONFIRM_AUTO_SECONDS = 0;
export const MAX_CONFIRM_AUTO_SECONDS = 30;

export function normalizeConfirmBeforeSend(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === '1' || lower === 'true' || lower === 'yes') return true;
    if (lower === '0' || lower === 'false' || lower === 'no') return false;
  }
  return DEFAULT_CONFIRM_BEFORE_SEND;
}

export function normalizeConfirmAutoSeconds(value: unknown): number {
  if (value === null || value === undefined || value === '') {
    return DEFAULT_CONFIRM_AUTO_SECONDS;
  }
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(num)) {
    return DEFAULT_CONFIRM_AUTO_SECONDS;
  }
  return Math.max(MIN_CONFIRM_AUTO_SECONDS, Math.min(MAX_CONFIRM_AUTO_SECONDS, Math.round(num)));
}

export type QuietVoiceStt = 'default' | 'local' | 'gemini' | 'openai' | 'groq' | 'elevenlabs' | 'clova';
export const QUIET_VOICE_STT_VALUES: readonly QuietVoiceStt[] = [
  'elevenlabs',
  'clova',
  'gemini',
  'openai',
  'groq',
  'local',
  'default',
];
export const DEFAULT_QUIET_VOICE_STT: QuietVoiceStt = 'elevenlabs';

export function normalizeQuietVoiceStt(value: unknown): QuietVoiceStt {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    const found = QUIET_VOICE_STT_VALUES.find((v) => v === lower);
    if (found) return found;
  }
  return DEFAULT_QUIET_VOICE_STT;
}

/** Provider to send as boostStt, or null when the normal engine should be used. */
export function quietVoiceSttParam(value: unknown): string | null {
  const v = normalizeQuietVoiceStt(value);
  return v === 'default' ? null : v;
}

export type AudioUploadFormat = 'auto' | 'wav';
export const DEFAULT_AUDIO_UPLOAD_FORMAT: AudioUploadFormat = 'auto';

export function normalizeAudioUploadFormat(value: unknown): AudioUploadFormat {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'wav') return 'wav';
    if (lower === 'auto' || lower === 'opus') return 'auto';
  }
  return DEFAULT_AUDIO_UPLOAD_FORMAT;
}

export interface StoredConfig {
  bridgeUrl: string;
  token: string;
  rememberToken: boolean;
  promptMode: 'concise' | 'detailed';
  whisperLang: string;
  audioUploadFormat: AudioUploadFormat;
  quietVoiceBoost: boolean;
  quietVoiceStt: QuietVoiceStt;
  confirmBeforeSend: boolean;
  confirmAutoSeconds: number;
  historyLimit: number;
  historyScope: HistoryScope;
}

export interface RawStoredConfig {
  bridgeUrl?: string;
  token?: string;
  rememberToken?: string;
  micSource?: string;
  promptMode?: string;
  whisperLang?: string;
  audioUploadFormat?: string;
  quietVoiceBoost?: string | boolean;
  quietVoiceStt?: string;
  confirmBeforeSend?: string | boolean;
  confirmAutoSeconds?: string | number;
  historyLimit?: string | number;
  historyScope?: string;
}

export function parseStoredConfig(raw: RawStoredConfig): StoredConfig {
  const rememberToken = raw.rememberToken !== '0';
  return {
    bridgeUrl: raw.bridgeUrl ?? '',
    token: rememberToken ? (raw.token ?? '') : '',
    rememberToken,
    promptMode: raw.promptMode === 'detailed' ? 'detailed' : 'concise',
    whisperLang: raw.whisperLang || 'auto',
    audioUploadFormat: normalizeAudioUploadFormat(raw.audioUploadFormat),
    quietVoiceBoost: normalizeQuietVoiceBoost(raw.quietVoiceBoost),
    quietVoiceStt: normalizeQuietVoiceStt(raw.quietVoiceStt),
    confirmBeforeSend: normalizeConfirmBeforeSend(raw.confirmBeforeSend),
    confirmAutoSeconds: normalizeConfirmAutoSeconds(raw.confirmAutoSeconds),
    historyLimit: normalizeHistoryLimit(raw.historyLimit, DEFAULT_HISTORY_LIMIT),
    historyScope: normalizeHistoryScope(raw.historyScope),
  };
}

export function authFieldsSignature(fields: ReadonlyArray<{ id: string; type: string; label: string }>): string {
  return fields.map((f) => `${f.id}|${f.type}|${f.label}`).join('\n');
}

export type ReplyViewStatus = 'empty' | 'sending' | 'progress' | 'done' | 'auth_required' | 'error';

export type ReplyOrigin = 'none' | 'typed' | 'sse' | 'history' | 'initial';

export interface ReplyHistoryLike {
  id: string;
  ts: string;
  url?: string;
  profile: string;
  siteLabel?: string;
  prompt: string;
  answer: string;
  pages?: string[];
  sources?: number | null;
  hidden?: boolean;
}

export interface ReplyPromptResultLike {
  authRequired: boolean;
  transcript: string;
  answer: string;
  pages?: string[];
  sources?: number | null;
  profile: string;
  siteLabel?: string;
}

export interface ReplyStatusEventLike {
  phase: string;
  message: string;
  ts: string;
  code?: string | null;
  transcript?: string | null;
}

export function isEmptySpeechMessage(message?: string | null, code?: string | null): boolean {
  if (code === 'empty_speech') return true;
  const trimmed = (message ?? '').trim();
  if (!trimmed) return false;
  return /no speech|filtered empty|empty or non-speech|empty transcript/i.test(trimmed);
}

export function resolveBridgeErrorMessage(
  code?: string | null,
  fallbackMessage?: string | null,
  locale?: Locale,
): string {
  if (code === 'stt_no_response') {
    return t('error.sttNoResponse', undefined, locale);
  }
  const trimmed = (fallbackMessage ?? '').trim();
  return trimmed || t('reply.detail.genericError', undefined, locale);
}

export interface SseReplyEventLike {
  id?: string;
  ts?: string;
  profile?: string;
  siteLabel?: string;
  prompt?: string;
  transcript?: string;
  answer?: string;
  pages?: string[];
  sources?: number | null;
}

export interface HudPageDisplay {
  text: string;
  index: number;
  total: number;
  label: string;
  canPrev: boolean;
  canNext: boolean;
}

export interface ReplyViewState {
  status: ReplyViewStatus;
  statusLabel: string;
  statusDetail: string;
  prompt: string;
  answer: string;
  pages: string[];
  pageIndex: number;
  sources: number | null;
  profile: string;
  siteLabel?: string;
  ts: string;
  historyId: string | null;
  origin: ReplyOrigin;
  activeRequestSeq: number | null;
  lastCompletedSeq: number;
  knownHistoryIdsBeforeRequest: string[];
  awaitingSseDone: boolean;
  pendingSseDoneHistory: boolean;
  sseSeenSending: boolean;
  completedAtMs: number | null;
  lastSseKey: string;
  clearedAfterNewChat: boolean;
  suppressedHistoryIds: string[];
  pinnedHistoryId: string | null;
}

export function clampPageIndex(index: number, pageCount: number): number {
  if (pageCount <= 0 || !Number.isFinite(index)) return 0;
  const truncated = Math.trunc(index);
  if (truncated < 0) return 0;
  if (truncated >= pageCount) return pageCount - 1;
  return truncated;
}

export function stepPageIndex(currentIndex: number, delta: number, pageCount: number): number {
  return clampPageIndex(currentIndex + delta, pageCount);
}

export function formatPageIndicator(pageIndex: number, pageCount: number): string {
  if (pageCount <= 0) return t('reply.hudPreview.pageIndicator', { current: 0, total: 0 });
  return t('reply.hudPreview.pageIndicator', {
    current: clampPageIndex(pageIndex, pageCount) + 1,
    total: pageCount,
  });
}

export function resolveHudPages(
  answer: string,
  providedPages?: readonly string[] | null,
  sources?: number | null,
): string[] {
  if (Array.isArray(providedPages)) {
    const nonEmpty = providedPages.filter((p) => typeof p === 'string' && p.length > 0);
    if (nonEmpty.length > 0) return [...nonEmpty];
  }
  const trimmed = answer.trim();
  if (!trimmed) return [];
  const cleaned = cleanAnswerText(answer);
  return paginateForHud(cleaned.text || trimmed, { sources: sources ?? cleaned.sources });
}

export function getHudPageDisplay(pages: readonly string[], pageIndex: number): HudPageDisplay {
  const total = pages.length;
  if (total <= 0) {
    return {
      text: '',
      index: 0,
      total: 0,
      label: t('reply.hudPreview.pageIndicator', { current: 0, total: 0 }),
      canPrev: false,
      canNext: false,
    };
  }
  const index = clampPageIndex(pageIndex, total);
  return {
    text: pages[index] ?? '',
    index,
    total,
    label: t('reply.hudPreview.pageIndicator', { current: index + 1, total }),
    canPrev: index > 0,
    canNext: index < total - 1,
  };
}

export function formatHistoryTime(ts: string): string {
  if (!ts) return '';
  return ts.length >= 19 ? ts.slice(11, 19) : ts;
}

function formatReplyReadyDetail(pageCount: number): string {
  if (pageCount <= 0) return t('reply.detail.replyReady');
  return pageCount === 1
    ? t('reply.detail.replyReadyOne', { count: pageCount })
    : t('reply.detail.replyReadyOther', { count: pageCount });
}

export function formatReplyMeta(
  state: Pick<ReplyViewState, 'origin' | 'profile' | 'siteLabel' | 'ts' | 'sources'>,
): string {
  const parts: string[] = [];
  if (state.origin === 'history') parts.push(t('reply.meta.historyTag'));
  const displaySite = (state.siteLabel ?? '').trim() || state.profile;
  if (displaySite) parts.push(displaySite);
  const time = formatHistoryTime(state.ts);
  if (time) parts.push(time);
  if (state.sources !== null && state.sources > 0) parts.push(t('reply.meta.sources', { count: state.sources }));
  return parts.join(' · ');
}

export function createInitialReplyState(): ReplyViewState {
  return {
    status: 'empty',
    statusLabel: t('reply.status.ready'),
    statusDetail: t('reply.detail.initialEmpty'),
    prompt: '',
    answer: '',
    pages: [],
    pageIndex: 0,
    sources: null,
    profile: '',
    siteLabel: '',
    ts: '',
    historyId: null,
    origin: 'none',
    activeRequestSeq: null,
    lastCompletedSeq: 0,
    knownHistoryIdsBeforeRequest: [],
    awaitingSseDone: false,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
    completedAtMs: null,
    lastSseKey: '',
    clearedAfterNewChat: false,
    suppressedHistoryIds: [],
    pinnedHistoryId: null,
  };
}

export function setReplyPageIndex(state: ReplyViewState, nextIndex: number): ReplyViewState {
  const clamped = clampPageIndex(nextIndex, state.pages.length);
  if (clamped === state.pageIndex) return state;
  return { ...state, pageIndex: clamped };
}

export function stepReplyPage(state: ReplyViewState, delta: number): ReplyViewState {
  return setReplyPageIndex(state, stepPageIndex(state.pageIndex, delta, state.pages.length));
}

export function beginTypedPrompt(
  state: ReplyViewState,
  prompt: string,
  requestSeq: number,
  knownHistoryIds: readonly string[] = [],
): ReplyViewState {
  return {
    ...state,
    status: 'sending',
    statusLabel: t('reply.status.sending'),
    statusDetail: t('reply.detail.sendingPrompt'),
    prompt: prompt.trim(),
    answer: '',
    pages: [],
    pageIndex: 0,
    sources: null,
    profile: '',
    siteLabel: '',
    ts: '',
    historyId: null,
    origin: 'typed',
    activeRequestSeq: requestSeq,
    knownHistoryIdsBeforeRequest: [...knownHistoryIds],
    awaitingSseDone: true,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
    completedAtMs: null,
    clearedAfterNewChat: false,
    suppressedHistoryIds: [],
    pinnedHistoryId: null,
  };
}

export function completeTypedPrompt(
  state: ReplyViewState,
  requestSeq: number,
  res: ReplyPromptResultLike,
  nowMs = Date.now(),
): ReplyViewState {
  if (requestSeq !== state.activeRequestSeq || requestSeq <= state.lastCompletedSeq) {
    return state;
  }
  const answer = res.answer || '';
  const sources = res.sources ?? null;
  const pages = resolveHudPages(answer, res.pages, sources);
  const pageIndex =
    (state.status === 'progress' && state.pages.length > 0) ||
    (state.status === 'done' && state.answer === answer && state.pages.length === pages.length)
      ? clampPageIndex(state.pageIndex, pages.length)
      : 0;
  const statusDetail = formatReplyReadyDetail(pages.length);
  return {
    ...state,
    status: 'done',
    statusLabel: t('reply.status.done'),
    statusDetail,
    prompt: res.transcript?.trim() || state.prompt,
    answer,
    pages,
    pageIndex,
    sources,
    profile: res.profile || state.profile,
    siteLabel: res.siteLabel || state.siteLabel || '',
    origin: 'typed',
    activeRequestSeq: null,
    lastCompletedSeq: requestSeq,
    knownHistoryIdsBeforeRequest: [],
    completedAtMs: nowMs,
    pendingSseDoneHistory: false,
    pinnedHistoryId: null,
    clearedAfterNewChat: false,
    suppressedHistoryIds: [],
  };
}

export function applyStreamingProgress(
  state: ReplyViewState,
  partialText: string,
): ReplyViewState {
  const text = partialText.trim();
  if (!text) return state;
  if (state.status !== 'sending' && state.status !== 'progress') {
    return state;
  }
  if (state.pinnedHistoryId !== null && state.activeRequestSeq === null) {
    return state;
  }
  if (state.status === 'progress' && state.answer === text) {
    return state;
  }
  const pages = resolveHudPages(text, null, null);
  return {
    ...state,
    status: 'progress',
    statusLabel: t('reply.status.receivingReply'),
    statusDetail: t('reply.detail.receivingReply'),
    answer: text,
    pages,
    pageIndex: clampPageIndex(state.pageIndex, pages.length),
  };
}

export function markTypedPromptAuthRequired(
  state: ReplyViewState,
  requestSeq: number,
  authKind?: string | null,
): ReplyViewState {
  if (requestSeq !== state.activeRequestSeq || requestSeq <= state.lastCompletedSeq) {
    return state;
  }
  return {
    ...state,
    status: 'auth_required',
    statusLabel: t('reply.status.authRequired'),
    statusDetail:
      authKind === 'captcha'
        ? t('reply.detail.captchaRequired')
        : t('reply.detail.authRequired'),
    answer: '',
    pages: [],
    pageIndex: 0,
    activeRequestSeq: null,
    lastCompletedSeq: requestSeq,
    knownHistoryIdsBeforeRequest: [],
    awaitingSseDone: false,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
  };
}

export function failTypedPrompt(
  state: ReplyViewState,
  requestSeq: number,
  errorMessage: string,
): ReplyViewState {
  if (requestSeq !== state.activeRequestSeq || requestSeq <= state.lastCompletedSeq) {
    return state;
  }
  return {
    ...state,
    status: 'error',
    statusLabel: t('reply.status.error'),
    statusDetail: errorMessage || t('reply.detail.requestFailed'),
    answer: '',
    pages: [],
    pageIndex: 0,
    activeRequestSeq: null,
    lastCompletedSeq: requestSeq,
    knownHistoryIdsBeforeRequest: [],
    awaitingSseDone: false,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
  };
}

export function clearReplyForNewChat(
  state: ReplyViewState,
  knownHistoryIds: readonly string[] = [],
): ReplyViewState {
  const lastCompletedSeq = Math.max(state.lastCompletedSeq, state.activeRequestSeq ?? 0);
  const suppressedHistoryIds = Array.from(new Set([...state.suppressedHistoryIds, ...knownHistoryIds]));
  return {
    ...state,
    status: 'empty',
    statusLabel: t('reply.status.newChat'),
    statusDetail: t('reply.detail.newChatStarted'),
    prompt: '',
    answer: '',
    pages: [],
    pageIndex: 0,
    sources: null,
    profile: '',
    siteLabel: '',
    ts: '',
    historyId: null,
    origin: 'none',
    activeRequestSeq: null,
    lastCompletedSeq,
    knownHistoryIdsBeforeRequest: [],
    awaitingSseDone: false,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
    completedAtMs: null,
    clearedAfterNewChat: true,
    suppressedHistoryIds,
    pinnedHistoryId: null,
  };
}

export function selectHistoryReply(state: ReplyViewState, item: ReplyHistoryLike): ReplyViewState {
  const sources = item.sources ?? null;
  const pages = resolveHudPages(item.answer, item.pages, sources);
  return {
    ...state,
    status: 'done',
    statusLabel: t('reply.status.done'),
    statusDetail: t('reply.detail.showingHistoryItem'),
    prompt: item.prompt,
    answer: item.answer,
    pages,
    pageIndex: 0,
    sources,
    profile: item.profile,
    siteLabel: item.siteLabel || '',
    ts: item.ts,
    historyId: item.id,
    pinnedHistoryId: item.id,
    origin: 'history',
    clearedAfterNewChat: false,
    awaitingSseDone: false,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
  };
}

export function applyStatusEvent(
  state: ReplyViewState,
  ev: ReplyStatusEventLike,
  nowMs = Date.now(),
): { state: ReplyViewState; shouldFetchHistory: boolean; shouldClearForNewChat: boolean } {
  const key = `${ev.phase}|${ev.message}|${ev.ts}`;
  if (key === state.lastSseKey) {
    return { state, shouldFetchHistory: false, shouldClearForNewChat: false };
  }

  const base: ReplyViewState = { ...state, lastSseKey: key };

  if (ev.phase === 'recording' || ev.phase === 'transcribing') {
    const isRec = ev.phase === 'recording';
    return {
      state: {
        ...base,
        status: 'progress',
        statusLabel: isRec ? t('reply.status.recording') : t('reply.status.transcribing'),
        statusDetail: ev.message || (isRec ? t('reply.detail.recording') : t('reply.detail.transcribing')),
        prompt: '',
        answer: '',
        pages: [],
        pageIndex: 0,
        sources: null,
        profile: '',
        siteLabel: '',
        ts: '',
        historyId: null,
        pinnedHistoryId: null,
        clearedAfterNewChat: false,
        suppressedHistoryIds: [],
        awaitingSseDone: false,
        pendingSseDoneHistory: false,
        sseSeenSending: false,
        origin: 'sse',
      },
      shouldFetchHistory: false,
      shouldClearForNewChat: false,
    };
  }

  if (ev.phase === 'sending') {
    const incomingPrompt = (ev.transcript ?? '').trim();
    if (state.activeRequestSeq !== null) {
      return {
        state: {
          ...base,
          status: 'sending',
          statusLabel: t('reply.status.sending'),
          statusDetail: ev.message || t('reply.detail.sending'),
          prompt: incomingPrompt || state.prompt,
          answer: '',
          pages: [],
          pageIndex: 0,
          pendingSseDoneHistory: false,
          sseSeenSending: true,
        },
        shouldFetchHistory: false,
        shouldClearForNewChat: false,
      };
    }
    if (
      state.status === 'done' &&
      state.awaitingSseDone &&
      !state.sseSeenSending &&
      state.completedAtMs !== null &&
      nowMs - state.completedAtMs < 5000
    ) {
      return {
        state: { ...base, pendingSseDoneHistory: false, sseSeenSending: true },
        shouldFetchHistory: false,
        shouldClearForNewChat: false,
      };
    }
    return {
      state: {
        ...base,
        status: 'sending',
        statusLabel: t('reply.status.sending'),
        statusDetail: ev.message || t('reply.detail.sending'),
        prompt: incomingPrompt,
        answer: '',
        pages: [],
        pageIndex: 0,
        sources: null,
        profile: '',
        siteLabel: '',
        ts: '',
        historyId: null,
        pinnedHistoryId: null,
        clearedAfterNewChat: false,
        suppressedHistoryIds: [],
        awaitingSseDone: false,
        pendingSseDoneHistory: false,
        sseSeenSending: false,
        origin: 'sse',
      },
      shouldFetchHistory: false,
      shouldClearForNewChat: false,
    };
  }

  if (ev.phase === 'waiting' || ev.phase === 'streaming') {
    if (state.status === 'done' && state.awaitingSseDone) {
      return { state: { ...base, pendingSseDoneHistory: false }, shouldFetchHistory: false, shouldClearForNewChat: false };
    }
    if (state.pinnedHistoryId !== null && state.activeRequestSeq === null) {
      return { state: base, shouldFetchHistory: false, shouldClearForNewChat: false };
    }
    const incomingPrompt = (ev.transcript ?? '').trim();
    const keepPrompt =
      state.activeRequestSeq !== null || state.status === 'sending' || state.status === 'progress';
    return {
      state: {
        ...base,
        status: 'progress',
        statusLabel: ev.phase === 'streaming' ? t('reply.status.receivingReply') : t('reply.status.waiting'),
        statusDetail:
          ev.message || (ev.phase === 'streaming' ? t('reply.detail.receivingReply') : t('reply.detail.waitingForReply')),
        prompt: incomingPrompt || (keepPrompt ? state.prompt : ''),
        answer: keepPrompt ? state.answer : '',
        pages: keepPrompt ? state.pages : [],
        pageIndex: keepPrompt ? state.pageIndex : 0,
        sources: keepPrompt ? state.sources : null,
        historyId: keepPrompt ? state.historyId : null,
        origin: keepPrompt ? state.origin : 'sse',
        pendingSseDoneHistory: false,
      },
      shouldFetchHistory: false,
      shouldClearForNewChat: false,
    };
  }

  if (ev.phase === 'done') {
    const nextState: ReplyViewState = {
      ...base,
      awaitingSseDone: false,
      pendingSseDoneHistory: true,
      sseSeenSending: false,
      statusDetail:
        state.status === 'sending' || state.status === 'progress'
          ? ev.message || t('reply.detail.loadingReply')
          : state.statusDetail,
    };
    return { state: nextState, shouldFetchHistory: true, shouldClearForNewChat: false };
  }

  if (ev.phase === 'auth_required') {
    const clearedFlags = { awaitingSseDone: false, pendingSseDoneHistory: false, sseSeenSending: false };
    if (state.pinnedHistoryId !== null) {
      return {
        state: { ...base, ...clearedFlags },
        shouldFetchHistory: false,
        shouldClearForNewChat: false,
      };
    }
    return {
      state: {
        ...base,
        ...clearedFlags,
        status: 'auth_required',
        statusLabel: t('reply.status.authRequired'),
        statusDetail: ev.message || t('reply.detail.authRequiredShort'),
      },
      shouldFetchHistory: false,
      shouldClearForNewChat: false,
    };
  }

  if (ev.phase === 'error') {
    const clearedFlags = { awaitingSseDone: false, pendingSseDoneHistory: false, sseSeenSending: false };
    const resolvedMessage = resolveBridgeErrorMessage(ev.code, ev.message);
    if (
      state.activeRequestSeq !== null ||
      state.status === 'sending' ||
      state.status === 'progress' ||
      state.status === 'empty'
    ) {
      return {
        state: {
          ...base,
          ...clearedFlags,
          status: 'error',
          statusLabel: t('reply.status.error'),
          statusDetail: resolvedMessage,
        },
        shouldFetchHistory: false,
        shouldClearForNewChat: false,
      };
    }
    return {
      state: { ...base, ...clearedFlags },
      shouldFetchHistory: false,
      shouldClearForNewChat: false,
    };
  }

  if (ev.phase === 'idle') {
    const clearedFlags = { awaitingSseDone: false, sseSeenSending: false };
    if (
      ev.message === 'Started new chat' &&
      state.pinnedHistoryId === null &&
      state.activeRequestSeq === null
    ) {
      return {
        state: { ...base, ...clearedFlags },
        shouldFetchHistory: false,
        shouldClearForNewChat: true,
      };
    }
    if (
      isEmptySpeechMessage(ev.message, ev.code) &&
      (state.status === 'progress' || state.status === 'sending') &&
      state.origin === 'sse'
    ) {
      return {
        state: {
          ...base,
          ...clearedFlags,
          pendingSseDoneHistory: false,
          status: 'empty',
          statusLabel: t('reply.status.ready'),
          statusDetail: t('reply.detail.noSpeechDetected'),
        },
        shouldFetchHistory: false,
        shouldClearForNewChat: false,
      };
    }
    return {
      state: { ...base, ...clearedFlags },
      shouldFetchHistory: false,
      shouldClearForNewChat: false,
    };
  }

  return { state: base, shouldFetchHistory: false, shouldClearForNewChat: false };
}

export function applyHistoryResult(
  state: ReplyViewState,
  items: readonly ReplyHistoryLike[],
  source: 'initial' | 'sse_done' | 'after_typed' | 'manual',
): ReplyViewState {
  const effectiveSource = state.pendingSseDoneHistory ? 'sse_done' : source;
  const latest = items[0];
  if (!latest) {
    if (state.pendingSseDoneHistory && (state.status === 'sending' || state.status === 'progress')) {
      return {
        ...state,
        status: 'empty',
        statusLabel: t('reply.status.ready'),
        statusDetail: t('reply.detail.noSavedReply'),
        pendingSseDoneHistory: false,
      };
    }
    return state;
  }

  if (effectiveSource === 'manual') {
    if (
      state.status !== 'empty' ||
      state.clearedAfterNewChat ||
      state.suppressedHistoryIds.includes(latest.id)
    ) {
      return state;
    }
    const sources = latest.sources ?? null;
    const pages = resolveHudPages(latest.answer, latest.pages, sources);
    return {
      ...state,
      status: 'done',
      statusLabel: t('reply.status.done'),
      statusDetail: t('reply.detail.latestSavedReply'),
      prompt: latest.prompt,
      answer: latest.answer,
      pages,
      pageIndex: 0,
      sources,
      profile: latest.profile,
      siteLabel: latest.siteLabel || '',
      ts: latest.ts,
      historyId: latest.id,
      origin: 'initial',
    };
  }

  if (effectiveSource === 'initial') {
    if (
      state.clearedAfterNewChat ||
      state.suppressedHistoryIds.includes(latest.id) ||
      state.activeRequestSeq !== null ||
      state.pinnedHistoryId !== null ||
      state.status !== 'empty'
    ) {
      return state;
    }
    const sources = latest.sources ?? null;
    const pages = resolveHudPages(latest.answer, latest.pages, sources);
    return {
      ...state,
      status: 'done',
      statusLabel: t('reply.status.done'),
      statusDetail: t('reply.detail.latestSavedReply'),
      prompt: latest.prompt,
      answer: latest.answer,
      pages,
      pageIndex: 0,
      sources,
      profile: latest.profile,
      siteLabel: latest.siteLabel || '',
      ts: latest.ts,
      historyId: latest.id,
      origin: 'initial',
    };
  }

  if (effectiveSource === 'after_typed') {
    if (
      state.status === 'done' &&
      state.origin === 'typed' &&
      state.historyId === null &&
      latest.answer === state.answer &&
      (!state.prompt || latest.prompt === state.prompt)
    ) {
      return {
        ...state,
        historyId: latest.id,
        ts: latest.ts,
        profile: latest.profile || state.profile,
        siteLabel: latest.siteLabel || state.siteLabel || '',
      };
    }
    return state;
  }

  // source === 'sse_done'
  if (state.suppressedHistoryIds.includes(latest.id)) {
    return state;
  }
  if (state.activeRequestSeq !== null && state.knownHistoryIdsBeforeRequest.includes(latest.id)) {
    return state;
  }
  if (state.historyId === latest.id) {
    if (state.status !== 'done' || state.pendingSseDoneHistory) {
      return {
        ...state,
        status: 'done',
        statusLabel: t('reply.status.done'),
        pageIndex: clampPageIndex(state.pageIndex, state.pages.length),
        pendingSseDoneHistory: false,
      };
    }
    return state;
  }
  if (
    state.status === 'done' &&
    state.origin === 'typed' &&
    state.historyId === null &&
    latest.answer === state.answer &&
    (!state.prompt || latest.prompt === state.prompt)
  ) {
    return {
      ...state,
      historyId: latest.id,
      ts: latest.ts,
      profile: latest.profile || state.profile,
      siteLabel: latest.siteLabel || state.siteLabel || '',
      pendingSseDoneHistory: false,
    };
  }

  const sources = latest.sources ?? null;
  const pages = resolveHudPages(latest.answer, latest.pages, sources);
  return {
    ...state,
    status: 'done',
    statusLabel: t('reply.status.done'),
    statusDetail: formatReplyReadyDetail(pages.length),
    prompt: latest.prompt,
    answer: latest.answer,
    pages,
    pageIndex:
      state.status === 'progress' && state.pages.length > 0
        ? clampPageIndex(state.pageIndex, pages.length)
        : 0,
    sources,
    profile: latest.profile,
    siteLabel: latest.siteLabel || '',
    ts: latest.ts,
    historyId: latest.id,
    pinnedHistoryId: null,
    origin: 'sse',
    clearedAfterNewChat: false,
    suppressedHistoryIds: [],
    pendingSseDoneHistory: false,
  };
}

export function applySseReplyEvent(state: ReplyViewState, ev: SseReplyEventLike): ReplyViewState {
  const answer = (ev.answer ?? '').trim();
  if (!answer) return state;
  const prompt = (ev.prompt ?? ev.transcript ?? '').trim();
  const sources = ev.sources ?? null;
  const pages = resolveHudPages(answer, ev.pages, sources);
  const pageIndex =
    (state.status === 'progress' && state.pages.length > 0) ||
    (ev.id && ev.id === state.historyId && state.answer === answer)
      ? clampPageIndex(state.pageIndex, pages.length)
      : 0;
  return {
    ...state,
    status: 'done',
    statusLabel: t('reply.status.done'),
    statusDetail: formatReplyReadyDetail(pages.length),
    prompt: prompt || state.prompt,
    answer,
    pages,
    pageIndex,
    sources,
    profile: ev.profile || state.profile,
    siteLabel: ev.siteLabel || state.siteLabel || '',
    ts: ev.ts || state.ts,
    historyId: ev.id ?? state.historyId,
    origin: 'sse',
    pinnedHistoryId: null,
    clearedAfterNewChat: false,
    suppressedHistoryIds: [],
    awaitingSseDone: false,
    pendingSseDoneHistory: false,
    sseSeenSending: false,
  };
}

export interface NormalizedKeepAliveSettings {
  keepAliveIntervalMin: number;
  keepAliveReload: boolean;
  keepAliveReloadHours: number;
}

export const DEFAULT_KEEP_ALIVE_INTERVAL_MIN = 60;
export const DEFAULT_KEEP_ALIVE_RELOAD = false;
export const DEFAULT_KEEP_ALIVE_RELOAD_HOURS = 1;

function clampIntSetting(val: unknown, min: number, max: number, fallback: number): number {
  if (val === undefined || val === null || typeof val === 'boolean') return fallback;
  const n =
    typeof val === 'string'
      ? val.trim()
        ? Number(val.trim())
        : Number.NaN
      : typeof val === 'number'
        ? val
        : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function parseBoolSetting(val: unknown, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return fallback;
}

export function normalizeKeepAliveSettings(raw?: {
  keepAliveIntervalMin?: unknown;
  keepAliveReload?: unknown;
  keepAliveReloadHours?: unknown;
}): NormalizedKeepAliveSettings {
  return {
    keepAliveIntervalMin: clampIntSetting(raw?.keepAliveIntervalMin, 0, 720, DEFAULT_KEEP_ALIVE_INTERVAL_MIN),
    keepAliveReload: parseBoolSetting(raw?.keepAliveReload, DEFAULT_KEEP_ALIVE_RELOAD),
    keepAliveReloadHours: clampIntSetting(raw?.keepAliveReloadHours, 1, 24, DEFAULT_KEEP_ALIVE_RELOAD_HOURS),
  };
}

export const DEFAULT_KEEP_SITE_CONNECTED = true;

export function normalizeKeepSiteConnected(val: unknown): boolean {
  return parseBoolSetting(val, DEFAULT_KEEP_SITE_CONNECTED);
}

export function isBlankBrowserUrl(url?: string | null): boolean {
  const trimmed = (url ?? '').trim().toLowerCase();
  return !trimmed || trimmed === 'about:blank' || trimmed.startsWith('about:');
}

export function resolveAutoRestoreUrl(opts: {
  currentUrl?: string | null;
  phase?: string | null;
  navigatingUrl?: string | null;
  keepSiteConnected?: boolean;
  lastUrl?: string | null;
}): string | null {
  if (opts.keepSiteConnected === false) return null;
  if (!isBlankBrowserUrl(opts.currentUrl)) return null;
  if (opts.phase === 'navigating' || (opts.navigatingUrl && !isBlankBrowserUrl(opts.navigatingUrl))) {
    return null;
  }
  const candidate = (opts.lastUrl ?? '').trim();
  if (!candidate || isBlankBrowserUrl(candidate)) return null;
  return candidate;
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

export function normalizeClovaInvokeUrlForInput(savedUrl?: string | null): string {
  const trimmed = (savedUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === DEFAULT_CLOVA_SPEECH_INVOKE_URL) return '';
  return trimmed;
}

export interface ClovaSettingsPatchInput {
  speechSecretKeyInput: string;
  invokeUrlInput: string;
  invokeUrlLoaded: string;
  invokeUrlDirty: boolean;
  boostingsInput: string;
  boostingsLoaded: string;
  boostingsDirty: boolean;
  csrClientIdInput: string;
  csrClientSecretInput: string;
}

export interface ClovaSettingsPatchFields {
  clovaSpeechSecretKey?: string;
  clovaSpeechInvokeUrl?: string;
  clovaBoostings?: string;
  clovaCsrClientId?: string;
  clovaCsrClientSecret?: string;
}

export function buildClovaSettingsPatch(input: ClovaSettingsPatchInput): ClovaSettingsPatchFields {
  const patch: ClovaSettingsPatchFields = {};
  const secretKey = input.speechSecretKeyInput.trim();
  if (secretKey) patch.clovaSpeechSecretKey = secretKey;
  const invokeUrl = input.invokeUrlInput.trim();
  if (input.invokeUrlDirty || invokeUrl !== input.invokeUrlLoaded) {
    patch.clovaSpeechInvokeUrl = invokeUrl;
  }
  const boostings = input.boostingsInput.trim();
  if (input.boostingsDirty || boostings !== input.boostingsLoaded) {
    patch.clovaBoostings = boostings;
  }
  const csrId = input.csrClientIdInput.trim();
  if (csrId) patch.clovaCsrClientId = csrId;
  const csrSecret = input.csrClientSecretInput.trim();
  if (csrSecret) patch.clovaCsrClientSecret = csrSecret;
  return patch;
}

export function formatSttDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  return `${(safeMs / 1000).toFixed(1)}s`;
}

export function formatSttProviderLabel(provider?: string | null): string {
  const lower = (provider ?? '').trim().toLowerCase();
  if (lower === 'gemini') return 'Gemini';
  if (lower === 'openai') return 'OpenAI';
  if (lower === 'groq') return 'Groq';
  if (lower === 'elevenlabs') return 'ElevenLabs';
  if (lower === 'clova') return 'CLOVA';
  return 'Whisper';
}

export const LEGACY_DEFAULT_CONCISE_SUFFIX = 'Answer concisely in 3 short sentences, plain text.';
export const DEFAULT_CONCISE_SUFFIX_KO =
  '표나 마크다운 쓰지 말고, 핵심만 한국어 평문 3문장 이내로 아주 짧게 답해줘.';
export const DEFAULT_CONCISE_SUFFIX_EN =
  'No tables or markdown. Answer concisely in 3 short plain-text sentences.';

export interface ConciseSuffixUiState {
  usingDefault: boolean;
  value: string;
}

export function isDefaultConciseSuffix(savedSuffix?: string | null): boolean {
  const trimmed = (savedSuffix ?? '').trim();
  return trimmed.length === 0 || trimmed === LEGACY_DEFAULT_CONCISE_SUFFIX;
}

export function getDefaultConciseSuffix(whisperLang?: string | null, locale?: Locale): string {
  const lang = (whisperLang ?? '').trim().toLowerCase();
  if (lang && lang !== 'auto') {
    return lang === 'ko' || lang.startsWith('ko-') || lang.startsWith('ko_')
      ? DEFAULT_CONCISE_SUFFIX_KO
      : DEFAULT_CONCISE_SUFFIX_EN;
  }
  const effectiveLocale = locale ?? getLocale();
  return effectiveLocale === 'ko' ? DEFAULT_CONCISE_SUFFIX_KO : DEFAULT_CONCISE_SUFFIX_EN;
}

export function resolveConciseSuffixUiState(
  savedSuffix: string | null | undefined,
  whisperLang?: string | null,
  locale?: Locale,
): ConciseSuffixUiState {
  if (isDefaultConciseSuffix(savedSuffix)) {
    return {
      usingDefault: true,
      value: getDefaultConciseSuffix(whisperLang, locale),
    };
  }
  return {
    usingDefault: false,
    value: (savedSuffix ?? '').trim(),
  };
}

export function updateConciseSuffixForLanguage(
  state: ConciseSuffixUiState,
  whisperLang?: string | null,
  locale?: Locale,
): ConciseSuffixUiState {
  if (!state.usingDefault) return state;
  return {
    usingDefault: true,
    value: getDefaultConciseSuffix(whisperLang, locale),
  };
}

export function updateConciseSuffixFromInput(
  state: ConciseSuffixUiState,
  inputValue: string,
  whisperLang?: string | null,
  locale?: Locale,
): ConciseSuffixUiState {
  if (state.usingDefault && inputValue.trim() === getDefaultConciseSuffix(whisperLang, locale)) {
    return {
      usingDefault: true,
      value: inputValue,
    };
  }
  return {
    usingDefault: false,
    value: inputValue,
  };
}

export function resolveConciseSuffixForSave(
  state: ConciseSuffixUiState,
  inputValue: string,
  whisperLang?: string | null,
  locale?: Locale,
): string {
  const trimmed = inputValue.trim();
  if (!trimmed || trimmed === LEGACY_DEFAULT_CONCISE_SUFFIX) {
    return '';
  }
  if (state.usingDefault && trimmed === getDefaultConciseSuffix(whisperLang, locale)) {
    return '';
  }
  return trimmed;
}

export function shouldSyncBridgeSetting(opts: {
  dirty: boolean;
  focused: boolean;
  incoming: string | null | undefined;
  current: string;
}): boolean {
  if (opts.dirty || opts.focused) return false;
  if (typeof opts.incoming !== 'string') return false;
  const trimmed = opts.incoming.trim();
  if (!trimmed) return false;
  return trimmed !== opts.current;
}

export function formatHudSttTiming(
  showSttTime: boolean,
  durationMs?: number | null,
): string {
  if (!showSttTime || durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  return `STT: ${formatSttDuration(durationMs)}`;
}

export function formatWebViewSttTiming(
  showSttTime: boolean,
  durationMs?: number | null,
  provider?: string | null,
): string {
  if (!showSttTime || durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  return t('status.sttTiming', {
    duration: formatSttDuration(durationMs),
    provider: formatSttProviderLabel(provider),
  });
}

export type HudHeaderState = 'idle' | 'recording' | 'transcribing' | 'thinking';

function truncateByDisplayWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return '';
  if (stringDisplayWidth(text) <= maxCols) return text;
  const ellipsis = '...';
  const target = Math.max(0, maxCols - ellipsis.length);
  let out = '';
  let width = 0;
  for (const ch of text) {
    const cw = charDisplayWidth(ch);
    if (width + cw > target) break;
    out += ch;
    width += cw;
  }
  const trimmed = out.trimEnd();
  return trimmed ? `${trimmed}${ellipsis}` : ellipsis.slice(0, maxCols);
}

function compactHudHeaderState(stateLabel: string): string {
  if (/\bSTT:/.test(stateLabel)) {
    return stateLabel.replace(/\.\.\.\s*\(STT:/, ' (STT:');
  }
  const noParen = stateLabel.replace(/\s*[(\uFF08][^)\uFF09]*[)\uFF09]\s*$/, '').trim();
  if (noParen && noParen !== stateLabel) return noParen;
  const noColon = stateLabel.replace(/\s*:\s*.+$/, '').trim();
  if (noColon && noColon !== stateLabel) return noColon;
  const noEllipsis = stateLabel.replace(/\s*(?:\.{2,}|\u2026)\s*$/, '').trim();
  if (noEllipsis && noEllipsis !== stateLabel) return noEllipsis;
  return stateLabel;
}

function bareHudHeaderState(stateLabel: string): string {
  const bare = compactHudHeaderState(stateLabel)
    .replace(/\s*[(\uFF08][^)\uFF09]*[)\uFF09]\s*$/, '')
    .replace(/\s*·\s*STT:.*$/, '')
    .trim();
  return bare || stateLabel;
}

function fitSiteWithTail(
  site: string,
  tail: string,
  budget: number,
  minTruncatedSiteCols: number,
): string | null {
  const tailWidth = stringDisplayWidth(tail);
  const siteWidth = stringDisplayWidth(site);
  if (siteWidth + tailWidth <= budget) {
    return `${site}${tail}`;
  }
  const siteBudget = budget - tailWidth;
  if (siteBudget >= minTruncatedSiteCols && siteWidth > siteBudget) {
    const truncated = truncateByDisplayWidth(site, siteBudget);
    const truncWidth = stringDisplayWidth(truncated);
    if (truncated && truncated !== '...' && truncWidth >= 5 && truncWidth + tailWidth <= budget) {
      return `${truncated}${tail}`;
    }
  }
  return null;
}

export function formatHudHeader(opts: {
  site: string;
  connected: boolean;
  mode: 'concise' | 'detailed';
  state?: HudHeaderState;
  maxCols?: number;
  showSttTime?: boolean;
  lastSttDurationMs?: number | null;
  quietVoiceBoost?: boolean;
  locale?: Locale;
}): string {
  const locale = opts.locale;
  const maxCols = opts.maxCols ?? 48;
  const cleanSite = opts.site.replace(/\s+/g, ' ').trim() || t('hud.header.defaultSite', undefined, locale);
  const modeLabel =
    opts.mode === 'concise'
      ? t('hud.header.mode.concise', undefined, locale)
      : t('hud.header.mode.full', undefined, locale);
  const state = opts.state ?? 'idle';
  const hasTiming = formatHudSttTiming(opts.showSttTime === true, opts.lastSttDurationMs).length > 0;
  const timingStr = hasTiming ? formatSttDuration(opts.lastSttDurationMs!) : '';
  const stateLabel =
    state === 'recording'
      ? t('hud.header.state.recording', undefined, locale)
      : state === 'transcribing'
        ? t('hud.header.state.transcribing', undefined, locale)
        : state === 'thinking'
          ? hasTiming
            ? t('hud.header.state.thinkingTimed', { duration: timingStr }, locale)
            : t('hud.header.state.thinking', undefined, locale)
          : opts.connected
            ? hasTiming
              ? t('hud.header.state.readyTimed', { duration: timingStr }, locale)
              : t('hud.header.state.ready', undefined, locale)
            : t('hud.header.state.notPaired', undefined, locale);

  if (typeof opts.quietVoiceBoost === 'boolean') {
    const whisperLabel = t(
      opts.quietVoiceBoost ? 'hud.header.whisper.on' : 'hud.header.whisper.off',
      undefined,
      locale,
    );
    if (maxCols <= 0) return '';
    if (stringDisplayWidth(whisperLabel) >= maxCols) {
      return truncateByDisplayWidth(whisperLabel, maxCols);
    }
    const sep = ' | ';
    const whisperSuffix = `${sep}${whisperLabel}`;
    const prefixBudget = maxCols - stringDisplayWidth(whisperSuffix);
    if (prefixBudget <= 0) return whisperLabel;

    const compactState = compactHudHeaderState(stateLabel);
    const bareState = bareHudHeaderState(stateLabel);
    const candidates: Array<[string, number]> = [
      [`${sep}${modeLabel}${sep}${stateLabel}`, 8],
      [`${sep}${modeLabel}${sep}${compactState}`, 8],
      [`${sep}${modeLabel}${sep}${bareState}`, 8],
      [`${sep}${stateLabel}`, 8],
      [`${sep}${compactState}`, 8],
      [`${sep}${bareState}`, 8],
      [`${sep}${bareState}`, 5],
    ];
    for (const [tail, minCols] of candidates) {
      const prefix = fitSiteWithTail(cleanSite, tail, prefixBudget, minCols);
      if (prefix !== null) return `${prefix}${whisperSuffix}`;
    }
    for (const st of [stateLabel, compactState, bareState]) {
      if (stringDisplayWidth(st) <= prefixBudget) {
        return `${st}${whisperSuffix}`;
      }
    }
    if (prefixBudget >= 6) {
      const cutState = truncateByDisplayWidth(bareState, prefixBudget);
      if (cutState && cutState !== '...' && stringDisplayWidth(cutState) <= prefixBudget) {
        return `${cutState}${whisperSuffix}`;
      }
    }
    return whisperLabel;
  }

  const tail = ` | ${modeLabel} | ${stateLabel}`;
  if (stringDisplayWidth(cleanSite) + stringDisplayWidth(tail) <= maxCols) {
    return `${cleanSite}${tail}`;
  }
  const siteBudget = Math.max(0, maxCols - stringDisplayWidth(tail));
  return siteBudget === 0
    ? truncateByDisplayWidth(`${cleanSite}${tail}`, maxCols)
    : `${truncateByDisplayWidth(cleanSite, siteBudget)}${tail}`;
}

export function formatHudWaitingLine(elapsedSec: number, locale?: Locale): string {
  const sec = Number.isFinite(elapsedSec) ? Math.max(0, Math.floor(elapsedSec)) : 0;
  const dotCount = sec === 0 ? 1 : ((sec - 1) % 3) + 1;
  const dots = '.'.repeat(dotCount);
  return t('hud.qa.answerLine', { text: `waiting${dots} ${sec}s` }, locale);
}

export function buildHudThinkingScreen(
  header: string,
  question?: string,
  maxCols = 42,
  elapsedSec?: number,
  locale?: Locale,
): string {
  const cleanHeader = header.replace(/\s*\r?\n\s*/g, ' ').trim();
  const q = (question ?? '').replace(/\s+/g, ' ').trim();
  const lines: string[] = [cleanHeader];
  if (q) {
    const qLine = t('hud.qa.questionLine', { text: q }, locale);
    lines.push(...wrapTextForHud(qLine, maxCols));
  }
  if (elapsedSec !== undefined) {
    lines.push(formatHudWaitingLine(elapsedSec, locale));
  }
  return lines.join('\n');
}

export function buildHudWaitingScreen(
  header: string,
  question?: string,
  elapsedSec = 0,
  maxCols = 42,
  locale?: Locale,
): string {
  return buildHudThinkingScreen(header, question, maxCols, elapsedSec, locale);
}

export function buildHudAnswerPages(opts: {
  header: string;
  question?: string;
  answer?: string;
  pages?: readonly string[];
  sources?: number | null;
  maxCols?: number;
  bodyLinesPerPage?: number;
}): string[] {
  const header = opts.header.replace(/\s*\r?\n\s*/g, ' ').trim();
  const q = (opts.question ?? '').replace(/\s+/g, ' ').trim();
  const a = (opts.answer ?? '').trim();
  const maxCols = opts.maxCols ?? 42;
  const bodyLinesPerPage = opts.bodyLinesPerPage ?? 8;

  const noReplyText = t('hud.reply.noText');
  if (q || a) {
    const body = q
      ? `${t('hud.qa.questionLine', { text: q })}\n${t('hud.qa.answerLine', { text: a || noReplyText })}`
      : a;
    const bodyPages = paginateForHud(body, {
      maxCols,
      linesPerPage: bodyLinesPerPage,
      sources: opts.sources ?? null,
    });
    return bodyPages.map((p) => `${header}\n${p}`);
  }

  const basePages = opts.pages && opts.pages.length > 0 ? opts.pages : [`${noReplyText}\n1/1`];
  return basePages.map((p) => `${header}\n${p}`);
}

// Header + rows + footer must fit the 288px G2 HUD (6 lines total).
export const HUD_HISTORY_VISIBLE_ROWS = 4;

export interface HudHistoryViewState {
  view: 'list' | 'detail';
  items: ReplyHistoryLike[];
  selectedIndex: number;
  windowStart: number;
  detailPages: string[];
  detailPageIndex: number;
  bookmarks?: readonly HudBookmarkLike[];
  scope?: HistoryScope;
  siteLabel?: string;
  siteUrl?: string;
}

export function createHudHistoryState(
  items: readonly ReplyHistoryLike[],
  limit = DEFAULT_HISTORY_LIMIT,
  bookmarks?: readonly HudBookmarkLike[],
  opts?: { scope?: HistoryScope; siteLabel?: string | null; siteUrl?: string | null },
): HudHistoryViewState {
  return {
    view: 'list',
    items: filterVisibleHudHistoryItems(items, limit),
    selectedIndex: 0,
    windowStart: 0,
    detailPages: [],
    detailPageIndex: 0,
    ...(bookmarks ? { bookmarks } : {}),
    ...(opts?.scope !== undefined ? { scope: normalizeHistoryScope(opts.scope) } : {}),
    ...(opts?.siteLabel !== undefined && opts?.siteLabel !== null ? { siteLabel: opts.siteLabel } : {}),
    ...(opts?.siteUrl !== undefined && opts?.siteUrl !== null ? { siteUrl: opts.siteUrl } : {}),
  };
}

export function refreshHudHistoryState(
  prev: HudHistoryViewState,
  items: readonly ReplyHistoryLike[],
  limit = DEFAULT_HISTORY_LIMIT,
  bookmarks?: readonly HudBookmarkLike[],
  opts?: {
    scope?: HistoryScope;
    siteLabel?: string | null;
    siteUrl?: string | null;
    visibleRows?: number;
  },
): HudHistoryViewState {
  const nextItems = filterVisibleHudHistoryItems(items, limit);
  const rows = Math.max(1, opts?.visibleRows ?? HUD_HISTORY_VISIBLE_ROWS);
  const maxIndex = Math.max(0, nextItems.length - 1);
  const selectedIndex = nextItems.length === 0 ? 0 : Math.max(0, Math.min(maxIndex, prev.selectedIndex));
  const maxWindowStart = Math.max(0, nextItems.length - rows);
  let windowStart = Math.max(0, Math.min(maxWindowStart, prev.windowStart));
  if (selectedIndex < windowStart) {
    windowStart = selectedIndex;
  } else if (selectedIndex >= windowStart + rows) {
    windowStart = selectedIndex - rows + 1;
  }
  windowStart = Math.max(0, Math.min(maxWindowStart, windowStart));
  const resolvedBookmarks = bookmarks ?? prev.bookmarks;
  const resolvedScope = opts?.scope !== undefined ? normalizeHistoryScope(opts.scope) : prev.scope;
  const resolvedSiteLabel =
    opts?.siteLabel !== undefined && opts?.siteLabel !== null ? opts.siteLabel : prev.siteLabel;
  const resolvedSiteUrl =
    opts?.siteUrl !== undefined && opts?.siteUrl !== null ? opts.siteUrl : prev.siteUrl;
  return {
    view: 'list',
    items: nextItems,
    selectedIndex,
    windowStart,
    detailPages: [],
    detailPageIndex: 0,
    ...(resolvedBookmarks ? { bookmarks: resolvedBookmarks } : {}),
    ...(resolvedScope !== undefined ? { scope: resolvedScope } : {}),
    ...(resolvedSiteLabel !== undefined ? { siteLabel: resolvedSiteLabel } : {}),
    ...(resolvedSiteUrl !== undefined ? { siteUrl: resolvedSiteUrl } : {}),
  };
}

export function moveHudHistorySelection(
  state: HudHistoryViewState,
  delta: number,
  visibleRows = HUD_HISTORY_VISIBLE_ROWS,
): HudHistoryViewState {
  if (state.view !== 'list' || state.items.length === 0) return state;
  const rows = Math.max(1, visibleRows);
  const maxIndex = state.items.length - 1;
  const nextIndex = Math.max(0, Math.min(maxIndex, state.selectedIndex + delta));
  let nextWindowStart = state.windowStart;
  if (nextIndex < nextWindowStart) {
    nextWindowStart = nextIndex;
  } else if (nextIndex >= nextWindowStart + rows) {
    nextWindowStart = nextIndex - rows + 1;
  }
  const maxWindowStart = Math.max(0, state.items.length - rows);
  nextWindowStart = Math.max(0, Math.min(maxWindowStart, nextWindowStart));
  if (nextIndex === state.selectedIndex && nextWindowStart === state.windowStart) {
    return state;
  }
  return {
    ...state,
    selectedIndex: nextIndex,
    windowStart: nextWindowStart,
  };
}

export function expandHudHistorySelection(
  state: HudHistoryViewState,
  opts?: { maxCols?: number; bodyLinesPerPage?: number },
): HudHistoryViewState {
  const item = state.items[state.selectedIndex];
  if (!item) return state;
  const header = t('hud.history.detailHeader', {
    index: state.selectedIndex + 1,
    total: state.items.length,
  });
  const detailPages = buildHudAnswerPages({
    header,
    question: item.prompt,
    answer: item.answer,
    pages: item.pages,
    sources: item.sources ?? null,
    maxCols: opts?.maxCols,
    bodyLinesPerPage: opts?.bodyLinesPerPage,
  });
  return {
    ...state,
    view: 'detail',
    detailPages,
    detailPageIndex: 0,
  };
}

export function stepHudHistoryDetailPage(state: HudHistoryViewState, delta: number): HudHistoryViewState {
  if (state.view !== 'detail') return state;
  const nextIndex = stepPageIndex(state.detailPageIndex, delta, state.detailPages.length);
  if (nextIndex === state.detailPageIndex) return state;
  return {
    ...state,
    detailPageIndex: nextIndex,
  };
}

export function collapseHudHistoryToList(state: HudHistoryViewState): HudHistoryViewState {
  return {
    ...state,
    view: 'list',
    detailPages: [],
    detailPageIndex: 0,
  };
}

export function renderHudHistoryList(
  state: HudHistoryViewState,
  opts?: { maxCols?: number; visibleRows?: number; bookmarks?: readonly HudBookmarkLike[]; locale?: Locale },
): string {
  const total = state.items.length;
  if (total === 0) return t('hud.history.empty', undefined, opts?.locale);
  const maxCols = opts?.maxCols ?? 42;
  const visibleRows = Math.max(1, opts?.visibleRows ?? HUD_HISTORY_VISIBLE_ROWS);
  const bookmarks = opts?.bookmarks ?? state.bookmarks;
  let header: string;
  if (state.scope !== undefined) {
    const baseTitle = formatHistoryScopeTitle({
      scope: state.scope,
      siteLabel: state.siteLabel,
      url: state.siteUrl,
      bookmarks,
      locale: opts?.locale,
    });
    const counter = ` ${state.selectedIndex + 1}/${total}`;
    if (stringDisplayWidth(baseTitle) + stringDisplayWidth(counter) <= maxCols) {
      header = `${baseTitle}${counter}`;
    } else if (state.scope === 'site') {
      const overhead =
        stringDisplayWidth(t('history.scopeTitleSite', { site: '' }, opts?.locale)) +
        stringDisplayWidth(counter);
      const siteBudget = Math.max(4, maxCols - overhead);
      const siteName = resolveActiveHistorySiteName({
        siteLabel: state.siteLabel,
        url: state.siteUrl,
        bookmarks,
      });
      const fittedSite = truncateByDisplayWidth(siteName, siteBudget);
      header = truncateByDisplayWidth(
        `${t('history.scopeTitleSite', { site: fittedSite }, opts?.locale)}${counter}`,
        maxCols,
      );
    } else {
      header = truncateByDisplayWidth(`${baseTitle}${counter}`, maxCols);
    }
  } else {
    header = t('hud.history.listHeader', { index: state.selectedIndex + 1, total }, opts?.locale);
  }
  const emptyQuestion = t('hud.history.emptyQuestion', undefined, opts?.locale);
  const windowEnd = Math.min(total, state.windowStart + visibleRows);
  const rows: string[] = [];
  for (let idx = state.windowStart; idx < windowEnd; idx += 1) {
    const item = state.items[idx]!;
    const prefix = idx === state.selectedIndex ? `> [+] ${idx + 1}. ` : `  [+] ${idx + 1}. `;
    const singleLineQ = (item.prompt || emptyQuestion).replace(/\s+/g, ' ').trim() || emptyQuestion;
    const totalBudget = Math.max(4, maxCols - stringDisplayWidth(prefix));
    const siteName = resolveHistoryBookmarkName(item, bookmarks);
    if (siteName) {
      const sep = ' · ';
      const sepWidth = stringDisplayWidth(sep);
      const minPromptCols = Math.min(8, Math.max(4, totalBudget - sepWidth - 4));
      const maxNameCols = Math.min(14, Math.max(0, totalBudget - sepWidth - minPromptCols));
      if (maxNameCols >= 4) {
        const displaySite = truncateByDisplayWidth(siteName, maxNameCols);
        const promptBudget = Math.max(4, totalBudget - stringDisplayWidth(displaySite) - sepWidth);
        rows.push(`${prefix}${displaySite}${sep}${truncateByDisplayWidth(singleLineQ, promptBudget)}`);
      } else {
        rows.push(`${prefix}${truncateByDisplayWidth(singleLineQ, totalBudget)}`);
      }
    } else {
      rows.push(`${prefix}${truncateByDisplayWidth(singleLineQ, totalBudget)}`);
    }
  }
  const footer = t('hud.history.listFooter', { start: state.windowStart + 1, end: windowEnd, total });
  return [header, ...rows, footer].join('\n');
}

export function getCurrentHudHistoryScreen(
  state: HudHistoryViewState,
  opts?: { maxCols?: number; visibleRows?: number; bookmarks?: readonly HudBookmarkLike[]; locale?: Locale },
): string {
  if (state.view === 'detail') {
    return state.detailPages[state.detailPageIndex] ?? '';
  }
  return renderHudHistoryList(state, opts);
}

export const DEFAULT_PREVIEW_SYNC_INTERVAL_MS = 700;
export const DEFAULT_PREVIEW_POST_COMPLETION_MS = 2000;

export type PreviewFetchResult<TImage> =
  | { changed: false; etag: string | null }
  | { changed: true; etag: string | null; image: TImage };

export interface PreviewSyncTimerApi {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
  now?(): number;
}

export interface PreviewSyncOptions<TImage> {
  intervalMs?: number;
  postCompletionMs?: number;
  isConnected: () => boolean;
  isVisible: () => boolean;
  shouldPoll?: () => boolean;
  shouldDeferAutoUpdate?: () => boolean;
  fetchScreenshot: (ifNoneMatch: string | null) => Promise<PreviewFetchResult<TImage>>;
  applyImage: (image: TImage, etag: string | null, manual: boolean) => Promise<boolean> | boolean;
  discardImage?: (image: TImage) => void;
  onError?: (err: unknown, manual: boolean) => void;
  timers?: PreviewSyncTimerApi;
}

const defaultPreviewTimers: PreviewSyncTimerApi = {
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
};

export class PreviewSyncController<TImage> {
  private readonly intervalMs: number;
  private readonly postCompletionMs: number;
  private readonly timers: PreviewSyncTimerApi;
  private timer: unknown = null;
  private tailTimer: unknown = null;
  private promptActive = false;
  private tailUntil: number | null = null;
  private hasFetchedWhileVisible = false;
  private inFlight = false;
  private queuedRefresh = false;
  private queuedManual = false;
  private lastEtag: string | null = null;
  private hasDisplayedImage = false;
  private generation = 0;

  constructor(private readonly opts: PreviewSyncOptions<TImage>) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_PREVIEW_SYNC_INTERVAL_MS;
    this.postCompletionMs = opts.postCompletionMs ?? DEFAULT_PREVIEW_POST_COMPLETION_MS;
    this.timers = opts.timers ?? defaultPreviewTimers;
  }

  private now(): number {
    return this.timers.now ? this.timers.now() : Date.now();
  }

  private isPeriodicPollingDesired(): boolean {
    if (this.promptActive) return true;
    if (this.tailUntil !== null && this.now() < this.tailUntil) return true;
    return this.opts.shouldPoll ? this.opts.shouldPoll() : false;
  }

  isPolling(): boolean {
    return this.timer !== null;
  }

  isPromptPollingActive(): boolean {
    return this.promptActive;
  }

  isInFlight(): boolean {
    return this.inFlight;
  }

  getLastEtag(): string | null {
    return this.lastEtag;
  }

  sync(refreshImmediately = false): void {
    if (!this.opts.isConnected() || !this.opts.isVisible()) {
      this.stop();
      return;
    }
    const wantPoll = this.isPeriodicPollingDesired();
    if (wantPoll) {
      if (this.timer === null) {
        this.startTimer();
      }
      if (!this.promptActive && this.tailUntil !== null) {
        this.scheduleTailTimer();
      }
    } else {
      this.stopTimerOnly();
    }
    if (refreshImmediately || !this.hasFetchedWhileVisible) {
      this.hasFetchedWhileVisible = true;
      this.triggerAutoRefresh();
    }
  }

  beginPromptPolling(): void {
    this.promptActive = true;
    this.clearTailTimer();
    this.tailUntil = null;
    if (this.opts.isConnected() && this.opts.isVisible()) {
      if (this.timer === null) {
        this.startTimer();
      }
      if (!this.hasFetchedWhileVisible) {
        this.hasFetchedWhileVisible = true;
        this.triggerAutoRefresh();
      }
    }
  }

  completePromptPolling(): void {
    this.promptActive = false;
    this.clearTailTimer();
    this.tailUntil = this.postCompletionMs > 0 ? this.now() + this.postCompletionMs : null;
    if (this.opts.isConnected() && this.opts.isVisible()) {
      this.hasFetchedWhileVisible = true;
      void this.refreshAfterAction();
      if (this.isPeriodicPollingDesired()) {
        if (this.timer === null) {
          this.startTimer();
        }
        this.scheduleTailTimer();
      } else {
        this.stopTimerOnly();
      }
    }
  }

  cancelPromptPolling(): void {
    this.promptActive = false;
    this.clearTailTimer();
    this.tailUntil = null;
    this.stopTimerOnly();
  }

  handleVisibilityChange(): void {
    this.sync(true);
  }

  tick(): void {
    if (!this.opts.isConnected() || !this.opts.isVisible()) {
      this.stop();
      return;
    }
    if (!this.isPeriodicPollingDesired()) {
      this.stopTimerOnly();
      return;
    }
    if (this.inFlight || this.opts.shouldDeferAutoUpdate?.()) {
      return;
    }
    void this.runFetch(false);
  }

  refreshAfterAction(): Promise<void> {
    if (!this.opts.isConnected() || !this.opts.isVisible()) {
      return Promise.resolve();
    }
    if (this.opts.shouldDeferAutoUpdate?.()) {
      return Promise.resolve();
    }
    this.hasFetchedWhileVisible = true;
    if (this.inFlight) {
      this.queuedRefresh = true;
      return Promise.resolve();
    }
    this.restartTimerIfActive();
    return this.runFetch(false);
  }

  refreshManual(): Promise<void> {
    this.hasFetchedWhileVisible = true;
    if (this.inFlight) {
      this.queuedRefresh = true;
      this.queuedManual = true;
      return Promise.resolve();
    }
    this.restartTimerIfActive();
    return this.runFetch(true);
  }

  reset(): void {
    this.generation += 1;
    this.lastEtag = null;
    this.hasDisplayedImage = false;
    this.queuedRefresh = false;
    this.queuedManual = false;
  }

  stop(): void {
    this.stopTimerOnly();
    this.clearTailTimer();
    this.hasFetchedWhileVisible = false;
    this.queuedRefresh = false;
    this.queuedManual = false;
  }

  private stopTimerOnly(): void {
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private clearTailTimer(): void {
    if (this.tailTimer !== null) {
      if (this.timers.clearTimeout) {
        this.timers.clearTimeout(this.tailTimer);
      } else {
        globalThis.clearTimeout(this.tailTimer as ReturnType<typeof globalThis.setTimeout>);
      }
      this.tailTimer = null;
    }
  }

  private scheduleTailTimer(): void {
    this.clearTailTimer();
    if (this.promptActive || this.tailUntil === null) return;
    const remaining = this.tailUntil - this.now();
    if (remaining <= 0) {
      this.tailUntil = null;
      if (!this.isPeriodicPollingDesired()) {
        this.stopTimerOnly();
      }
      return;
    }
    const onTailEnd = () => {
      this.tailTimer = null;
      this.tailUntil = null;
      if (!this.isPeriodicPollingDesired()) {
        this.stopTimerOnly();
      }
    };
    if (this.timers.setTimeout) {
      this.tailTimer = this.timers.setTimeout(onTailEnd, remaining);
    } else {
      const handle = globalThis.setTimeout(onTailEnd, remaining);
      (handle as { unref?: () => void }).unref?.();
      this.tailTimer = handle;
    }
  }

  private startTimer(): void {
    if (this.timer !== null) return;
    this.timer = this.timers.setInterval(() => {
      this.tick();
    }, this.intervalMs);
  }

  private restartTimerIfActive(): void {
    if (this.opts.isConnected() && this.opts.isVisible() && this.isPeriodicPollingDesired()) {
      this.stopTimerOnly();
      this.startTimer();
    } else {
      this.stopTimerOnly();
    }
  }

  private triggerAutoRefresh(): void {
    if (this.opts.shouldDeferAutoUpdate?.()) {
      return;
    }
    if (this.inFlight) {
      this.queuedRefresh = true;
      return;
    }
    void this.runFetch(false);
  }

  private async runFetch(manual: boolean): Promise<void> {
    this.inFlight = true;
    const gen = this.generation;
    const sentEtag = !manual && this.hasDisplayedImage ? this.lastEtag : null;
    try {
      const res = await this.opts.fetchScreenshot(sentEtag);
      if (gen !== this.generation) {
        if (res.changed) this.opts.discardImage?.(res.image);
        return;
      }
      if (!res.changed) {
        if (res.etag) {
          this.lastEtag = res.etag;
        }
        return;
      }
      if (res.etag && this.hasDisplayedImage && res.etag === this.lastEtag) {
        this.opts.discardImage?.(res.image);
        return;
      }
      if (!manual && (!this.opts.isConnected() || !this.opts.isVisible() || this.opts.shouldDeferAutoUpdate?.())) {
        this.opts.discardImage?.(res.image);
        return;
      }
      const applied = await this.opts.applyImage(res.image, res.etag, manual);
      if (gen === this.generation && applied) {
        this.lastEtag = res.etag;
        this.hasDisplayedImage = true;
      }
    } catch (err) {
      if (gen === this.generation) {
        this.opts.onError?.(err, manual);
      }
    } finally {
      this.inFlight = false;
      if (this.queuedRefresh) {
        const nextManual = this.queuedManual;
        this.queuedRefresh = false;
        this.queuedManual = false;
        if (
          nextManual ||
          (this.opts.isConnected() && this.opts.isVisible() && !this.opts.shouldDeferAutoUpdate?.())
        ) {
          void this.runFetch(nextManual);
        }
      }
    }
  }
}

export interface SiteSwitchDeps<TResult, TList> {
  openSession(url: string): Promise<TResult>;
  activateSession(sessionId: string): Promise<TResult>;
  fetchSessions(): Promise<TList>;
  /** Applies a successful bridge response (active tab, labels, mirror, HUD header). */
  applyResult(result: TResult): Promise<void> | void;
  /** Applies the bridge's real session list after a failed switch. */
  applyResync(list: TList): Promise<void> | void;
  onFailure?(err: unknown): void;
}

/**
 * Serializes site/tab switches from the G2 HUD and the WebView.
 * - Failures are reported and the bridge's actual active tab is re-read, because the bridge may have
 *   restored the previous tab (or kept a half-loaded one) when navigation failed.
 * - Responses from superseded switches are dropped so a slow earlier switch cannot win.
 * - `throwOnError` lets the HUD show its own failure screen instead of a stale "Ready".
 */
export class SiteSwitchCoordinator<TResult, TList> {
  private seq = 0;
  private inFlight = 0;

  constructor(private readonly deps: SiteSwitchDeps<TResult, TList>) {}

  isSwitching(): boolean {
    return this.inFlight > 0;
  }

  /** Token for callers that fetch session state outside a switch (e.g. status polling). */
  stateToken(): number {
    return this.inFlight > 0 ? -1 : this.seq;
  }

  /** True when the token was taken mid-switch, a switch is running, or a switch started since. */
  isStale(token: number): boolean {
    return token < 0 || this.inFlight > 0 || token !== this.seq;
  }

  open(url: string, opts: { throwOnError?: boolean } = {}): Promise<boolean> {
    return this.run(() => this.deps.openSession(url), opts.throwOnError === true);
  }

  activate(sessionId: string, opts: { throwOnError?: boolean } = {}): Promise<boolean> {
    return this.run(() => this.deps.activateSession(sessionId), opts.throwOnError === true);
  }

  private async run(request: () => Promise<TResult>, throwOnError: boolean): Promise<boolean> {
    const seq = ++this.seq;
    this.inFlight += 1;
    try {
      try {
        const result = await request();
        if (seq !== this.seq) return false;
        await this.deps.applyResult(result);
        return true;
      } catch (err) {
        if (seq !== this.seq) return false;
        this.deps.onFailure?.(err);
        try {
          const list = await this.deps.fetchSessions();
          if (seq === this.seq) {
            await this.deps.applyResync(list);
          }
        } catch {
          // keep current state when the bridge is unreachable
        }
        if (throwOnError) throw err;
        return false;
      }
    } finally {
      this.inFlight -= 1;
    }
  }
}

export type PromptMode = 'concise' | 'detailed';

export function normalizePromptMode(value: unknown): PromptMode {
  return value === 'detailed' ? 'detailed' : 'concise';
}

export interface PromptModeSyncDeps {
  getMode(): PromptMode;
  setMode(mode: PromptMode): void;
  isConnected(): boolean;
  saveLocalConfig(): Promise<void> | void;
  refreshHudHeader(): Promise<void> | void;
  saveBridgePromptMode(mode: PromptMode): Promise<{ settings?: { promptMode?: unknown } }>;
  onError?(err: unknown): void;
  onAfterLocalUpdate?(): void;
}

/**
 * Coordinates instant promptMode updates across local config, G2 HUD header,
 * and bridge settings with dirty tracking and a sequence guard so stale
 * responses/errors cannot overwrite newer picks.
 */
export class PromptModeSyncController {
  private dirty = false;
  private saveSeq = 0;

  constructor(private readonly deps: PromptModeSyncDeps) {}

  isDirty(): boolean {
    return this.dirty;
  }

  getSaveSeq(): number {
    return this.saveSeq;
  }

  beginExternalSave(mode: unknown): number {
    const nextMode = normalizePromptMode(mode);
    this.deps.setMode(nextMode);
    this.dirty = true;
    const seq = ++this.saveSeq;
    void Promise.resolve(this.deps.refreshHudHeader()).catch(() => {});
    return seq;
  }

  completeExternalSave(seq: number, savedMode?: unknown): boolean {
    if (seq !== this.saveSeq) return false;
    let changed = false;
    if (savedMode === 'concise' || savedMode === 'detailed') {
      if (savedMode !== this.deps.getMode()) {
        this.deps.setMode(savedMode);
        changed = true;
      }
    }
    this.dirty = false;
    return changed;
  }

  failExternalSave(seq: number): void {
    if (seq === this.saveSeq) {
      this.dirty = true;
    }
  }

  async selectMode(rawValue: unknown): Promise<PromptMode> {
    const nextMode = normalizePromptMode(rawValue);
    this.deps.setMode(nextMode);
    this.dirty = true;
    const seq = ++this.saveSeq;
    this.deps.onAfterLocalUpdate?.();
    void Promise.resolve(this.deps.saveLocalConfig()).catch(() => {});
    void Promise.resolve(this.deps.refreshHudHeader()).catch(() => {});
    if (!this.deps.isConnected()) {
      return nextMode;
    }
    try {
      const res = await this.deps.saveBridgePromptMode(nextMode);
      if (seq !== this.saveSeq) {
        return this.deps.getMode();
      }
      const returned = res?.settings?.promptMode;
      const finalMode: PromptMode =
        returned === 'concise' || returned === 'detailed' ? returned : nextMode;
      this.dirty = false;
      if (finalMode !== this.deps.getMode()) {
        this.deps.setMode(finalMode);
        this.deps.onAfterLocalUpdate?.();
        void Promise.resolve(this.deps.saveLocalConfig()).catch(() => {});
        void Promise.resolve(this.deps.refreshHudHeader()).catch(() => {});
      }
      return finalMode;
    } catch (err) {
      if (seq !== this.saveSeq) {
        return this.deps.getMode();
      }
      this.dirty = true;
      this.deps.onError?.(err);
      return this.deps.getMode();
    }
  }
}

export interface QuietVoiceBoostSyncDeps {
  getEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  syncWebViewToggle(enabled: boolean): void;
  saveLocalConfig(): Promise<void> | void;
  refreshHud(): Promise<void> | void;
}

export class QuietVoiceBoostSync {
  constructor(private readonly deps: QuietVoiceBoostSyncDeps) {}

  async setFromWebView(enabled: boolean): Promise<boolean> {
    const next = Boolean(enabled);
    const changed = this.deps.getEnabled() !== next;
    this.deps.setEnabled(next);
    this.deps.syncWebViewToggle(next);
    await this.deps.saveLocalConfig();
    if (changed) {
      await this.deps.refreshHud();
    }
    return next;
  }

  async toggleFromHud(): Promise<boolean> {
    const next = !this.deps.getEnabled();
    this.deps.setEnabled(next);
    this.deps.syncWebViewToggle(next);
    await this.deps.saveLocalConfig();
    return next;
  }
}

export type ElementPickTarget = 'response' | 'input';

export interface PickedElementResult {
  ok: boolean;
  target: ElementPickTarget;
  selector: string;
  previewText: string;
  host: string;
  url: string;
  matchCount: number;
  frame?: string | null;
  inShadowDom?: boolean;
  tagName?: string;
  sessionId?: string;
}

export type MirrorPickerPhase = 'idle' | 'picking' | 'loading' | 'confirm' | 'saving';

export interface MirrorPickerState {
  phase: MirrorPickerPhase;
  target: ElementPickTarget;
  result: PickedElementResult | null;
  error: string | null;
}

export interface CustomProfileSavePayload {
  host?: string;
  url?: string;
  name?: string;
  displayName?: string;
  response?: string[];
  input?: string[];
  frame?: string | null;
}

export function createInitialMirrorPickerState(): MirrorPickerState {
  return {
    phase: 'idle',
    target: 'response',
    result: null,
    error: null,
  };
}

export function startMirrorPicker(
  _state: MirrorPickerState,
  target: ElementPickTarget = 'response',
): MirrorPickerState {
  return {
    phase: 'picking',
    target,
    result: null,
    error: null,
  };
}

export function toggleMirrorPicker(
  state: MirrorPickerState,
  target: ElementPickTarget = 'response',
): MirrorPickerState {
  if (state.phase !== 'idle' && state.target === target) {
    return createInitialMirrorPickerState();
  }
  return startMirrorPicker(state, target);
}

export function beginMirrorPickRequest(state: MirrorPickerState): MirrorPickerState {
  return {
    ...state,
    phase: 'loading',
    error: null,
  };
}

export function resolveMirrorPickSuccess(
  state: MirrorPickerState,
  result: PickedElementResult,
): MirrorPickerState {
  return {
    phase: 'confirm',
    target: result.target ?? state.target,
    result,
    error: null,
  };
}

export function resolveMirrorPickFailure(
  state: MirrorPickerState,
  error: string,
): MirrorPickerState {
  return {
    phase: 'picking',
    target: state.target,
    result: null,
    error,
  };
}

export function retryMirrorPick(state: MirrorPickerState): MirrorPickerState {
  return {
    phase: 'picking',
    target: state.target,
    result: null,
    error: null,
  };
}

export function beginMirrorPickSave(state: MirrorPickerState): MirrorPickerState {
  if (!state.result) return state;
  return {
    ...state,
    phase: 'saving',
    error: null,
  };
}

export function resolveMirrorPickSaveSuccess(): MirrorPickerState {
  return createInitialMirrorPickerState();
}

export function resolveMirrorPickSaveFailure(
  state: MirrorPickerState,
  error: string,
): MirrorPickerState {
  return {
    phase: 'confirm',
    target: state.target,
    result: state.result,
    error,
  };
}

export function cancelMirrorPicker(): MirrorPickerState {
  return createInitialMirrorPickerState();
}

export function isMirrorPickerActive(state: MirrorPickerState): boolean {
  return state.phase !== 'idle';
}

export function shouldMirrorTapPick(state: MirrorPickerState): boolean {
  return state.phase === 'picking' || state.phase === 'confirm';
}

export function truncatePickPreview(text: string, maxChars = 160): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const limit = Math.max(4, Math.trunc(maxChars));
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit - 3).trimEnd()}...`;
}

export function buildCustomProfileSavePayload(result: PickedElementResult): CustomProfileSavePayload {
  const payload: CustomProfileSavePayload = {};
  const host = (result.host ?? '').trim();
  const url = (result.url ?? '').trim();
  if (host) payload.host = host;
  if (url) payload.url = url;
  if (result.target === 'input') {
    payload.input = [result.selector];
  } else {
    payload.response = [result.selector];
  }
  if (result.frame !== undefined) {
    payload.frame = result.frame;
  }
  return payload;
}

export function dispatchMirrorTap<TRemote, TPick>(args: {
  pickerState: MirrorPickerState;
  coords: { x: number; y: number };
  onRemoteClick: (x: number, y: number) => TRemote;
  onPickElement: (x: number, y: number, target: ElementPickTarget) => TPick;
}): { kind: 'remote'; result: TRemote } | { kind: 'pick'; result: TPick } | { kind: 'ignored' } {
  const { pickerState, coords, onRemoteClick, onPickElement } = args;
  if (pickerState.phase === 'loading' || pickerState.phase === 'saving') {
    return { kind: 'ignored' };
  }
  if (pickerState.phase === 'picking' || pickerState.phase === 'confirm') {
    return { kind: 'pick', result: onPickElement(coords.x, coords.y, pickerState.target) };
  }
  return { kind: 'remote', result: onRemoteClick(coords.x, coords.y) };
}

export type NormalizedSpeakerRole = 'self' | 'other' | 'unknown';
export type SpeakerFilterMode = 'filtered' | 'unfiltered';
export const SELF_SPEAKER_FILTER_THRESHOLD = 0.6;

export interface BufferedSpeakerFrame {
  role: NormalizedSpeakerRole;
  pcm: Uint8Array;
}

export interface SpeakerDiagnostics {
  self: number;
  other: number;
  unknown: number;
  directions: Record<string, number>;
}

export const MAX_SPEAKER_DIRECTION_BUCKETS = 32;

export function normalizeSpeakerRole(raw: unknown): NormalizedSpeakerRole {
  if (typeof raw !== 'string') return 'unknown';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'self') return 'self';
  if (normalized === 'other') return 'other';
  return 'unknown';
}

export function createSpeakerDiagnostics(): SpeakerDiagnostics {
  return { self: 0, other: 0, unknown: 0, directions: {} };
}

export function resolveSpeakerFilterMode(diag: SpeakerDiagnostics): SpeakerFilterMode {
  const total = diag.self + diag.other + diag.unknown;
  if (total <= 0) return 'unfiltered';
  return diag.self * 10 >= total * 6 ? 'filtered' : 'unfiltered';
}

export function selectSpeakerFilteredPcm(
  frames: readonly BufferedSpeakerFrame[],
  diag: SpeakerDiagnostics,
): { mode: SpeakerFilterMode; pcm: Uint8Array } {
  const mode = resolveSpeakerFilterMode(diag);
  const selected =
    mode === 'filtered'
      ? frames.filter((f) => f.role === 'self').map((f) => f.pcm)
      : frames.map((f) => f.pcm);
  return { mode, pcm: concatPcmChunks(selected) };
}

export function recordSpeakerAudioFrame(
  diag: SpeakerDiagnostics,
  frame: { speakerRole?: unknown; direction?: unknown },
): NormalizedSpeakerRole {
  const role = normalizeSpeakerRole(frame.speakerRole);
  diag[role] += 1;
  if (typeof frame.direction === 'number' && Number.isFinite(frame.direction)) {
    const key = String(frame.direction);
    if (Object.prototype.hasOwnProperty.call(diag.directions, key)) {
      diag.directions[key] += 1;
    } else {
      let numericKeys = 0;
      for (const existing of Object.keys(diag.directions)) {
        if (existing !== 'null' && existing !== 'overflow') numericKeys += 1;
      }
      if (numericKeys < MAX_SPEAKER_DIRECTION_BUCKETS) {
        diag.directions[key] = 1;
      } else {
        diag.directions.overflow = (diag.directions.overflow ?? 0) + 1;
      }
    }
  } else {
    diag.directions.null = (diag.directions.null ?? 0) + 1;
  }
  return role;
}

export function formatSpeakerDiagParam(diag: SpeakerDiagnostics, mode?: SpeakerFilterMode): string {
  const numericEntries: Array<[string, number]> = [];
  let overflowCount = 0;
  let nullCount = 0;
  for (const [k, v] of Object.entries(diag.directions)) {
    if (!Number.isInteger(v) || v <= 0) continue;
    if (k === 'overflow') {
      overflowCount = v;
    } else if (k === 'null') {
      nullCount = v;
    } else {
      numericEntries.push([k, v]);
    }
  }
  numericEntries.sort((a, b) => Number(a[0]) - Number(b[0]));
  const parts = numericEntries.map(([k, v]) => `${k}=${v}`);
  if (overflowCount > 0) parts.push(`overflow=${overflowCount}`);
  if (nullCount > 0) parts.push(`null=${nullCount}`);
  const dirPart = parts.length > 0 ? parts.join(',') : 'none';
  const base = `self:${diag.self},other:${diag.other},unknown:${diag.unknown};dir:${dirPart}`;
  return mode ? `${base};mode:${mode}` : base;
}

export interface VoiceTimingMetrics {
  recMs: number;
  stopToUploadMs: number;
  encodeMs?: number | null;
  uploadMs: number;
  respToDisplayMs: number;
  confirmWaitMs?: number | null;
  fmt?: 'opus' | 'wav';
  bytes?: number | null;
  pcm?: number | null;
}

function clampMs(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

export function formatVoiceTimingMessage(metrics: VoiceTimingMetrics): string {
  let msg =
    `rec=${clampMs(metrics.recMs)}` +
    ` stop_to_upload=${clampMs(metrics.stopToUploadMs)}`;
  if (typeof metrics.encodeMs === 'number' && Number.isFinite(metrics.encodeMs)) {
    msg += ` encode=${clampMs(metrics.encodeMs)}`;
  }
  msg +=
    ` upload=${clampMs(metrics.uploadMs)}` +
    ` resp_to_display=${clampMs(metrics.respToDisplayMs)}`;
  if (typeof metrics.confirmWaitMs === 'number' && Number.isFinite(metrics.confirmWaitMs)) {
    msg += ` confirm_wait=${clampMs(metrics.confirmWaitMs)}`;
  }
  if (metrics.fmt === 'opus' || metrics.fmt === 'wav') {
    msg += ` fmt=${metrics.fmt}`;
  }
  if (typeof metrics.bytes === 'number' && Number.isFinite(metrics.bytes)) {
    msg += ` bytes=${clampMs(metrics.bytes)}`;
  }
  if (typeof metrics.pcm === 'number' && Number.isFinite(metrics.pcm)) {
    msg += ` pcm=${clampMs(metrics.pcm)}`;
  }
  return msg;
}
