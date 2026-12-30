import fs from 'node:fs';
import path from 'node:path';

export interface SiteProfile {
  name: string;
  displayName?: string;
  urlPatterns: string[];
  frame?: string | null;
  shadow?: boolean;
  input: string[];
  submit: string[];
  submitKey?: string | null;
  submitWaitMs?: number;
  newChat?: string | null;
  startUrl?: string | null;
  response: string[];
  progressSelectors?: string[];
  streamingIndicator: string[];
  ignore: string[];
  progressPatterns: string[];
  completionSelectors: string[];
  waitingSelectors: string[];
  fallbackQuietMs: number | null;
  quietMs: number;
  timeoutMs: number;
  auth: string[];
  isCustom?: boolean;
}

const DEFAULT_GENERIC: SiteProfile = {
  name: 'generic',
  displayName: 'Generic (Auto-Hook)',
  urlPatterns: [],
  frame: null,
  shadow: true,
  input: ['textarea', '[contenteditable="true"]', 'form input[type="text"]'],
  submit: ['button[type="submit"]', 'button[aria-label*="Send" i]'],
  submitKey: 'Enter',
  submitWaitMs: 0,
  newChat: null,
  startUrl: null,
  response: ['[aria-live="polite"]', 'main article', '[role="log"]', 'main'],
  progressSelectors: [],
  streamingIndicator: ['button[aria-label*="Stop" i]', '[aria-busy="true"]'],
  ignore: ['button', 'nav', 'header', 'footer', 'svg', 'script', 'style'],
  progressPatterns: [],
  completionSelectors: [],
  waitingSelectors: [],
  fallbackQuietMs: null,
  quietMs: 1500,
  timeoutMs: 120000,
  auth: [],
};

function asStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function normalizeStartUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeProfile(raw: Record<string, unknown>, isCustom: boolean): SiteProfile {
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'unnamed';
  return {
    name,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : name,
    urlPatterns: asStringArray(raw.urlPatterns, []),
    frame: typeof raw.frame === 'string' && raw.frame.trim() ? raw.frame.trim() : null,
    shadow: typeof raw.shadow === 'boolean' ? raw.shadow : true,
    input: asStringArray(raw.input, DEFAULT_GENERIC.input),
    submit: asStringArray(raw.submit, DEFAULT_GENERIC.submit),
    submitKey: raw.submitKey === null ? null : typeof raw.submitKey === 'string' ? raw.submitKey : 'Enter',
    submitWaitMs:
      typeof raw.submitWaitMs === 'number' && Number.isFinite(raw.submitWaitMs) && raw.submitWaitMs > 0
        ? Math.min(Math.round(raw.submitWaitMs), 5000)
        : 0,
    newChat: typeof raw.newChat === 'string' && raw.newChat.trim() ? raw.newChat.trim() : null,
    startUrl: normalizeStartUrl(raw.startUrl),
    response: asStringArray(raw.response, DEFAULT_GENERIC.response),
    progressSelectors: asStringArray(raw.progressSelectors, []),
    streamingIndicator: asStringArray(raw.streamingIndicator, DEFAULT_GENERIC.streamingIndicator),
    ignore: asStringArray(raw.ignore, DEFAULT_GENERIC.ignore),
    progressPatterns: asStringArray(raw.progressPatterns, []),
    completionSelectors: asStringArray(raw.completionSelectors, []),
    waitingSelectors: asStringArray(raw.waitingSelectors, []),
    fallbackQuietMs: typeof raw.fallbackQuietMs === 'number' && raw.fallbackQuietMs >= 200 ? raw.fallbackQuietMs : null,
    quietMs: typeof raw.quietMs === 'number' && raw.quietMs >= 200 ? raw.quietMs : 1500,
    timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs >= 1000 ? raw.timeoutMs : 120000,
    auth: asStringArray(raw.auth, []),
    isCustom,
  };
}

export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileValidationError';
  }
}

export interface SaveCustomProfileInput {
  host?: string;
  url?: string;
  name?: string;
  displayName?: string;
  response?: unknown;
  progressSelectors?: unknown;
  input?: unknown;
  frame?: string | null;
  shadow?: boolean;
}

const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const ANY_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const INTERNAL_SCHEME_RE = /^(?:about|chrome|file|javascript|data):/i;
const RESERVED_PROFILE_NAMES = new Set(['generic', 'auto']);

function isValidIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isValidHostname(host: string): boolean {
  if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  if (/^\[[0-9a-f:]+\]$/i.test(host)) return true;
  if (/^\d+(?:\.\d+)+$/.test(host)) return isValidIpv4(host);
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
}

function parseCustomProfileHostInput(raw: string): { host: string; port: string } {
  if (!raw) {
    throw new ProfileValidationError('host or url is required');
  }
  if (ANY_CONTROL_CHAR_RE.test(raw)) {
    throw new ProfileValidationError('host/url contains invalid control characters');
  }
  if (/\s/.test(raw)) {
    throw new ProfileValidationError('host/url must not contain whitespace');
  }
  if (raw.includes('\\')) {
    throw new ProfileValidationError('host/url must not contain backslashes');
  }
  if (raw.includes('..')) {
    throw new ProfileValidationError('host/url must not contain path traversal segments');
  }
  if (INTERNAL_SCHEME_RE.test(raw)) {
    throw new ProfileValidationError('Internal or non-HTTP URLs cannot be saved as custom profiles');
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
  if (!hasScheme && raw.includes('/')) {
    throw new ProfileValidationError('Raw host must not contain "/"');
  }

  const withScheme = hasScheme ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new ProfileValidationError(`Invalid host or url: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProfileValidationError(`Unsupported protocol: ${parsed.protocol}`);
  }

  const rawHost = parsed.hostname.toLowerCase();
  const stripped = rawHost.replace(/^www\./i, '');
  const host = stripped.includes('.') || !rawHost.includes('.') ? (stripped || rawHost) : rawHost;
  if (!isValidHostname(host)) {
    throw new ProfileValidationError(`Invalid hostname: ${rawHost || raw}`);
  }
  return { host, port: parsed.port || '' };
}

export function normalizeCustomProfileHost(
  input: { host?: string; url?: string } | string,
): { host: string; port: string } {
  if (typeof input === 'string') {
    return parseCustomProfileHostInput(input.trim());
  }

  const rawHost = typeof input?.host === 'string' ? input.host.trim() : '';
  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';

  if (rawHost) {
    const primary = parseCustomProfileHostInput(rawHost);
    if (!primary.port && rawUrl) {
      try {
        const fromUrl = parseCustomProfileHostInput(rawUrl);
        if (fromUrl.host === primary.host && fromUrl.port) {
          return { host: primary.host, port: fromUrl.port };
        }
      } catch {
        // Ignore unparseable URL when host is explicitly valid
      }
    }
    return primary;
  }

  return parseCustomProfileHostInput(rawUrl);
}

export function hostToProfileSlug(host: string): string {
  const { host: normalized } = normalizeCustomProfileHost(host);
  const slug = normalized
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  if (!slug) {
    throw new ProfileValidationError(`Could not derive profile slug from host: ${host}`);
  }
  if (RESERVED_PROFILE_NAMES.has(slug)) {
    throw new ProfileValidationError(`Profile name "${slug}" is reserved`);
  }
  return slug;
}

export function validateCustomProfileName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ProfileValidationError('Profile name must be a string');
  }
  const slug = raw.trim().toLowerCase();
  if (!slug) {
    throw new ProfileValidationError('Profile name is required');
  }
  if (ANY_CONTROL_CHAR_RE.test(slug)) {
    throw new ProfileValidationError('Profile name contains invalid control characters');
  }
  if (slug.includes('/') || slug.includes('\\') || slug.includes('..')) {
    throw new ProfileValidationError('Profile name contains invalid path characters');
  }
  if (RESERVED_PROFILE_NAMES.has(slug)) {
    throw new ProfileValidationError(`Profile name "${slug}" is reserved`);
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(slug)) {
    throw new ProfileValidationError(`Invalid custom profile name: ${raw}`);
  }
  return slug;
}

export function buildHostUrlPatterns(host: string, port = ''): string[] {
  const { host: h, port: parsedPort } = normalizeCustomProfileHost(host);
  const effectivePort = (port || parsedPort || '').trim();
  const isLiteral = /^\d+(?:\.\d+){3}$/.test(h) || h === 'localhost' || /^\[.*\]$/.test(h);
  const patterns: string[] = [];
  if (isLiteral) {
    patterns.push(`*://${h}/*`, `*://${h}`);
    if (effectivePort) {
      patterns.push(`*://${h}:${effectivePort}/*`, `*://${h}:${effectivePort}`);
    }
  } else {
    patterns.push(`*://${h}/*`, `*://www.${h}/*`, `*://${h}`, `*://www.${h}`);
    if (effectivePort) {
      patterns.push(`*://${h}:${effectivePort}/*`, `*://www.${h}:${effectivePort}/*`);
    }
  }
  return [...new Set(patterns)];
}

export function validateSelectorList(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw new ProfileValidationError(`${fieldName} must be an array of CSS selectors`);
  }
  if (raw.length > 25) {
    throw new ProfileValidationError(`${fieldName} must contain at most 25 selectors`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new ProfileValidationError(`${fieldName} entries must be non-empty strings`);
    }
    if (CONTROL_CHAR_RE.test(item)) {
      throw new ProfileValidationError(`${fieldName} contains invalid control characters`);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      throw new ProfileValidationError(`${fieldName} entries must be non-empty strings`);
    }
    if (trimmed.length > 500) {
      throw new ProfileValidationError(`${fieldName} selector exceeds max length of 500 characters`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (out.length === 0) {
    throw new ProfileValidationError(`${fieldName} must contain at least one non-empty selector`);
  }
  return out;
}

export function resolveCustomProfilePath(profilesDir: string, slug: string): string {
  const validSlug = validateCustomProfileName(slug);
  const customDir = path.resolve(profilesDir, 'custom');
  const target = path.resolve(customDir, `${validSlug}.json`);
  if (!target.startsWith(customDir + path.sep)) {
    throw new ProfileValidationError('Invalid custom profile path');
  }
  return target;
}

function loadDir(dir: string, isCustom: boolean, map: Map<string, SiteProfile>): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const full = path.join(dir, entry.name);
    if (isCustom) {
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const profile = normalizeProfile(parsed as Record<string, unknown>, true);
        map.set(profile.name, profile);
      } catch {
        // Ignore corrupt custom profile JSON so other profiles continue loading
      }
    } else {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
      const profile = normalizeProfile(parsed, false);
      map.set(profile.name, profile);
    }
  }
}

export function loadBuiltInProfiles(profilesDir: string): SiteProfile[] {
  const map = new Map<string, SiteProfile>();
  map.set('generic', DEFAULT_GENERIC);
  loadDir(profilesDir, false, map);
  return [...map.values()];
}

export function loadProfiles(profilesDir: string): SiteProfile[] {
  const map = new Map<string, SiteProfile>();
  map.set('generic', DEFAULT_GENERIC);
  loadDir(profilesDir, false, map);
  loadDir(path.join(profilesDir, 'custom'), true, map);
  return [...map.values()];
}

function readExistingCustomJson(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function saveCustomProfile(
  profilesDir: string,
  input: SaveCustomProfileInput,
): { profile: SiteProfile; filePath: string; created: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProfileValidationError('Custom profile payload must be an object');
  }
  if (input.response === undefined && input.input === undefined) {
    throw new ProfileValidationError('At least one of response or input selectors is required');
  }

  const validatedResponse =
    input.response !== undefined ? validateSelectorList(input.response, 'response') : undefined;
  let validatedProgressSelectors: string[] | undefined;
  if (input.progressSelectors !== undefined) {
    if (Array.isArray(input.progressSelectors) && input.progressSelectors.length === 0) {
      validatedProgressSelectors = [];
    } else {
      validatedProgressSelectors = validateSelectorList(input.progressSelectors, 'progressSelectors');
    }
  }
  const validatedInput =
    input.input !== undefined ? validateSelectorList(input.input, 'input') : undefined;

  let normalizedFrame: string | null | undefined;
  if (input.frame !== undefined) {
    if (input.frame === null) {
      normalizedFrame = null;
    } else if (typeof input.frame !== 'string') {
      throw new ProfileValidationError('frame must be a string or null');
    } else if (CONTROL_CHAR_RE.test(input.frame)) {
      throw new ProfileValidationError('frame contains invalid control characters');
    } else {
      const trimmedFrame = input.frame.trim();
      if (trimmedFrame.length > 500) {
        throw new ProfileValidationError('frame selector exceeds max length of 500 characters');
      }
      normalizedFrame = trimmedFrame || null;
    }
  }

  const hasHostOrUrl =
    (typeof input.host === 'string' && input.host.trim().length > 0) ||
    (typeof input.url === 'string' && input.url.trim().length > 0);
  const normalizedHostInfo = hasHostOrUrl
    ? normalizeCustomProfileHost({ host: input.host, url: input.url })
    : null;
  const host = normalizedHostInfo?.host ?? '';
  const port = normalizedHostInfo?.port ?? '';

  let slug: string;
  if (input.name !== undefined && !(typeof input.name === 'string' && input.name.trim() === '')) {
    slug = validateCustomProfileName(input.name);
  } else if (host) {
    slug = hostToProfileSlug(host);
  } else {
    throw new ProfileValidationError('host, url, or name is required');
  }

  const filePath = resolveCustomProfilePath(profilesDir, slug);
  const created = !fs.existsSync(filePath);
  const existingCustom = readExistingCustomJson(filePath);
  const existingPatterns = existingCustom ? asStringArray(existingCustom.urlPatterns, []) : [];

  const builtIns = loadBuiltInProfiles(profilesDir);
  const probeUrl =
    typeof input.url === 'string' && input.url.trim()
      ? input.url.trim()
      : host
        ? `https://${host}/`
        : '';
  const byUrl = probeUrl ? selectProfile(builtIns, probeUrl, 'auto') : null;
  const matchedBuiltIn =
    (byUrl && byUrl.name !== 'generic' ? byUrl : null) ??
    builtIns.find((p) => p.name === slug && p.name !== 'generic') ??
    null;
  const genericBase = builtIns.find((p) => p.name === 'generic') ?? DEFAULT_GENERIC;
  const base = matchedBuiltIn ?? genericBase;

  const urlPatterns = [
    ...new Set([...(host ? buildHostUrlPatterns(host, port) : []), ...existingPatterns]),
  ];
  if (urlPatterns.length === 0 && matchedBuiltIn?.urlPatterns?.length) {
    urlPatterns.push(...matchedBuiltIn.urlPatterns);
  }
  if (urlPatterns.length === 0) {
    throw new ProfileValidationError('urlPatterns could not be determined; provide host or url');
  }

  const existingDisplayName =
    existingCustom && typeof existingCustom.displayName === 'string' && existingCustom.displayName.trim()
      ? existingCustom.displayName.trim()
      : '';
  const inputDisplayName =
    typeof input.displayName === 'string' && input.displayName.trim()
      ? input.displayName.trim()
      : '';
  const displayName = inputDisplayName || existingDisplayName || matchedBuiltIn?.displayName || host || slug;

  const existingFrame =
    existingCustom && existingCustom.frame !== undefined
      ? typeof existingCustom.frame === 'string' && existingCustom.frame.trim()
        ? existingCustom.frame.trim()
        : null
      : undefined;

  const existingSubmitKey =
    existingCustom && existingCustom.submitKey !== undefined
      ? existingCustom.submitKey === null
        ? null
        : typeof existingCustom.submitKey === 'string'
          ? existingCustom.submitKey
          : undefined
      : undefined;

  const toWrite: Record<string, unknown> = {
    name: slug,
    displayName,
    urlPatterns,
    frame: normalizedFrame !== undefined ? normalizedFrame : (existingFrame !== undefined ? existingFrame : (base.frame ?? null)),
    shadow:
      typeof input.shadow === 'boolean'
        ? input.shadow
        : existingCustom && typeof existingCustom.shadow === 'boolean'
          ? existingCustom.shadow
          : (base.shadow ?? true),
    input:
      validatedInput ??
      (existingCustom && Array.isArray(existingCustom.input)
        ? asStringArray(existingCustom.input, base.input)
        : [...base.input]),
    submit:
      existingCustom && Array.isArray(existingCustom.submit)
        ? asStringArray(existingCustom.submit, base.submit)
        : [...base.submit],
    submitKey:
      existingSubmitKey !== undefined
        ? existingSubmitKey
        : base.submitKey !== undefined
          ? base.submitKey
          : 'Enter',
    submitWaitMs:
      existingCustom && typeof existingCustom.submitWaitMs === 'number' && Number.isFinite(existingCustom.submitWaitMs)
        ? existingCustom.submitWaitMs
        : (base.submitWaitMs ?? 0),
    newChat:
      existingCustom && existingCustom.newChat !== undefined
        ? typeof existingCustom.newChat === 'string' && existingCustom.newChat.trim()
          ? existingCustom.newChat.trim()
          : null
        : (base.newChat ?? null),
    startUrl:
      existingCustom && existingCustom.startUrl !== undefined
        ? normalizeStartUrl(existingCustom.startUrl)
        : normalizeStartUrl(base.startUrl),
    response:
      validatedResponse ??
      (existingCustom && Array.isArray(existingCustom.response)
        ? asStringArray(existingCustom.response, base.response)
        : [...base.response]),
    progressSelectors:
      validatedProgressSelectors ??
      (existingCustom && Array.isArray(existingCustom.progressSelectors)
        ? asStringArray(existingCustom.progressSelectors, base.progressSelectors ?? [])
        : [...(base.progressSelectors ?? [])]),
    streamingIndicator:
      existingCustom && Array.isArray(existingCustom.streamingIndicator)
        ? asStringArray(existingCustom.streamingIndicator, base.streamingIndicator)
        : [...base.streamingIndicator],
    ignore:
      existingCustom && Array.isArray(existingCustom.ignore)
        ? asStringArray(existingCustom.ignore, base.ignore)
        : [...base.ignore],
    progressPatterns:
      existingCustom && Array.isArray(existingCustom.progressPatterns)
        ? asStringArray(existingCustom.progressPatterns, base.progressPatterns)
        : [...base.progressPatterns],
    completionSelectors:
      existingCustom && Array.isArray(existingCustom.completionSelectors)
        ? asStringArray(existingCustom.completionSelectors, base.completionSelectors)
        : [...base.completionSelectors],
    waitingSelectors:
      existingCustom && Array.isArray(existingCustom.waitingSelectors)
        ? asStringArray(existingCustom.waitingSelectors, base.waitingSelectors)
        : [...base.waitingSelectors],
    fallbackQuietMs:
      existingCustom && existingCustom.fallbackQuietMs !== undefined
        ? typeof existingCustom.fallbackQuietMs === 'number' && existingCustom.fallbackQuietMs >= 200
          ? existingCustom.fallbackQuietMs
          : null
        : (base.fallbackQuietMs ?? null),
    quietMs:
      existingCustom && typeof existingCustom.quietMs === 'number' && existingCustom.quietMs >= 200
        ? existingCustom.quietMs
        : (base.quietMs ?? 1500),
    timeoutMs:
      existingCustom && typeof existingCustom.timeoutMs === 'number' && existingCustom.timeoutMs >= 1000
        ? existingCustom.timeoutMs
        : (base.timeoutMs ?? 120000),
    auth:
      existingCustom && Array.isArray(existingCustom.auth)
        ? asStringArray(existingCustom.auth, base.auth)
        : [...base.auth],
  };

  const customDir = path.dirname(filePath);
  fs.mkdirSync(customDir, { recursive: true });
  const tmpPath = path.join(customDir, `${slug}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(toWrite, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }

  return {
    profile: normalizeProfile(toWrite, true),
    filePath,
    created,
  };
}

export function deleteCustomProfile(
  profilesDir: string,
  name: string,
): { deleted: boolean; name: string } {
  const slug = validateCustomProfileName(name);
  const customDir = path.resolve(profilesDir, 'custom');
  const target = resolveCustomProfilePath(profilesDir, slug);
  if (fs.existsSync(target)) {
    fs.unlinkSync(target);
    return { deleted: true, name: slug };
  }
  if (!fs.existsSync(customDir)) {
    return { deleted: false, name: slug };
  }
  const entries = fs.readdirSync(customDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const candidate = path.resolve(customDir, entry.name);
    if (!candidate.startsWith(customDir + path.sep)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).name === 'string' &&
        ((parsed as Record<string, unknown>).name as string).trim().toLowerCase() === slug
      ) {
        fs.unlinkSync(candidate);
        return { deleted: true, name: slug };
      }
    } catch {
      // Skip corrupt custom JSON files
    }
  }
  return { deleted: false, name: slug };
}

export function patternToRegex(pattern: string): RegExp {
  const trimmed = pattern.trim();
  if (trimmed.startsWith('re:')) {
    return new RegExp(trimmed.slice(3), 'i');
  }
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function urlMatchesPattern(url: string, pattern: string): boolean {
  try {
    return patternToRegex(pattern).test(url);
  } catch {
    return false;
  }
}

export interface BookmarkLike {
  name: string;
  url: string;
}

interface ParsedComparableUrl {
  host: string;
  port: string;
  path: string;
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

export function extractDisplayHostname(url?: string | null): string {
  const parsed = parseComparableHttpUrl(url);
  return parsed ? parsed.host : '';
}

export function findMatchingBookmark<T extends BookmarkLike>(
  url: string | null | undefined,
  bookmarks: readonly T[],
): T | null {
  const target = parseComparableHttpUrl(url);
  if (!target || bookmarks.length === 0) return null;

  let best: T | null = null;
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
      best = bm;
      bestTier = tier;
      bestPathLen = pathLen;
    }
  }

  return best;
}

export function resolveSiteDisplayLabel(opts: {
  profile: Pick<SiteProfile, 'name' | 'displayName'>;
  url?: string | null;
  requestedUrl?: string | null;
  bookmarks?: readonly BookmarkLike[];
}): string {
  const bookmarks = opts.bookmarks ?? [];
  const url = (opts.url ?? '').trim();
  const requestedUrl = (opts.requestedUrl ?? '').trim();

  if (bookmarks.length > 0) {
    const matched =
      findMatchingBookmark(url, bookmarks) ??
      (requestedUrl && requestedUrl !== url ? findMatchingBookmark(requestedUrl, bookmarks) : null);
    if (matched) {
      return matched.name.trim();
    }
  }

  const fallback = (opts.profile.displayName || opts.profile.name).trim();
  if (opts.profile.name !== 'generic') {
    return fallback;
  }

  const hostname = extractDisplayHostname(url) || extractDisplayHostname(requestedUrl);
  if (hostname) {
    return hostname;
  }
  return fallback;
}

export function selectProfile(
  profiles: SiteProfile[],
  url: string,
  requested: string = 'auto',
): SiteProfile {
  const generic = profiles.find((p) => p.name === 'generic') ?? DEFAULT_GENERIC;
  const req = requested.trim();
  if (req && req !== 'auto') {
    const exact = profiles.find((p) => p.name === req);
    if (exact) return exact;
    return generic;
  }
  if (!url) return generic;

  // Prefer custom profiles over built-ins when URL matches both
  const ordered = [
    ...profiles.filter((p) => p.name !== 'generic' && p.isCustom),
    ...profiles.filter((p) => p.name !== 'generic' && !p.isCustom),
  ];
  for (const profile of ordered) {
    if (profile.urlPatterns.some((pat) => urlMatchesPattern(url, pat))) {
      return profile;
    }
  }
  return generic;
}
