import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CDP_READY_TIMEOUT_MS = 30_000;
export const CDP_PROFILE_IN_USE_HINT =
  'Another Chrome may already be using this profile without --remote-debugging-port. Close that Chrome, pick a different BROWSER_PROFILE_DIR, or start Chrome manually with --remote-debugging-port and --remote-debugging-address=127.0.0.1.';

export const CHROME_LOW_MEMORY_FLAGS: readonly string[] = [
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AutofillServerCommunication',
  '--disable-breakpad',
  '--disable-domain-reliability',
  '--no-pings',
  '--metrics-recording-only',
  '--renderer-process-limit=3',
];

export const CHROME_ANTI_THROTTLING_FLAGS: readonly string[] = [
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];

export const CHROME_EXTRA_LAUNCH_FLAGS: readonly string[] = [
  ...CHROME_LOW_MEMORY_FLAGS,
  ...CHROME_ANTI_THROTTLING_FLAGS,
];

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface ChromeCdpLaunchOptions {
  cdpUrl: string;
  userDataDir: string;
  headless: boolean;
  chromePath?: string;
  readyTimeoutMs?: number;
  lowMemory?: boolean;
}

export interface ChromeCdpDeps {
  fetch?: typeof globalThis.fetch;
  spawn?: SpawnFn;
}

export function usesCdpConnection(browserMode: string): boolean {
  return browserMode === 'cdp' || browserMode === 'chrome-cdp';
}

export function usesManagedChromeCdp(browserMode: string): boolean {
  return browserMode === 'chrome-cdp';
}

export function needsStandbyBlankPage(browserMode: string): boolean {
  return browserMode === 'persistent' || browserMode === 'chrome-cdp';
}

export function parseCdpPort(cdpUrl: string): number {
  const parsed = new URL(cdpUrl);
  if (parsed.port) {
    const n = Number.parseInt(parsed.port, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') return 443;
  return 80;
}

export function cdpJsonVersionUrl(cdpUrl: string): string {
  const parsed = new URL(cdpUrl);
  return `${parsed.protocol}//${parsed.host}/json/version`;
}

export function resolveChromeExecutable(override?: string): string | null {
  const trimmed = (override ?? '').trim();
  if (trimmed) {
    return fs.existsSync(trimmed) ? trimmed : null;
  }
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
    );
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildChromeLaunchArgs(opts: {
  debuggingPort: number;
  userDataDir: string;
  headless: boolean;
  startUrl?: string;
  lowMemory?: boolean;
}): string[] {
  const args = [
    `--remote-debugging-port=${opts.debuggingPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${opts.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (opts.headless) {
    args.push('--headless=new');
  }
  if (opts.lowMemory !== false) {
    args.push(...CHROME_EXTRA_LAUNCH_FLAGS);
  }
  args.push(opts.startUrl ?? 'about:blank');
  return args;
}

export async function probeCdpVersion(
  versionUrl: string,
  fetchFn: typeof globalThis.fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchFn(versionUrl, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForCdpReady(
  versionUrl: string,
  options: {
    timeoutMs?: number;
    pollMs?: number;
    fetch?: typeof globalThis.fetch;
    profileDir?: string;
  } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CDP_READY_TIMEOUT_MS;
  const pollMs = options.pollMs ?? 250;
  const fetchFn = options.fetch ?? fetch;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeCdpVersion(versionUrl, fetchFn)) {
      return;
    }
    await sleep(pollMs);
  }
  const profileHint = options.profileDir ? ` Profile: ${options.profileDir}.` : '';
  throw new Error(
    `Chrome CDP endpoint did not respond at ${versionUrl} within ${timeoutMs}ms.${profileHint} ${CDP_PROFILE_IN_USE_HINT}`,
  );
}

export interface SpawnChromeDetachedOptions {
  headless?: boolean;
}

export function buildChromeSpawnOptions(headless: boolean): SpawnOptions {
  return {
    detached: true,
    stdio: 'ignore',
    windowsHide: Boolean(headless),
  };
}

export function spawnChromeDetached(
  executable: string,
  args: readonly string[],
  spawnFn: SpawnFn = spawn,
  opts: SpawnChromeDetachedOptions = {},
): ChildProcess {
  const child = spawnFn(executable, args, buildChromeSpawnOptions(opts.headless === true));
  child.unref();
  return child;
}

export async function ensureNormalChromeCdp(
  opts: ChromeCdpLaunchOptions,
  deps: ChromeCdpDeps = {},
): Promise<{ reusedExisting: boolean; spawned: boolean }> {
  const fetchFn = deps.fetch ?? fetch;
  const spawnFn = deps.spawn ?? spawn;
  const versionUrl = cdpJsonVersionUrl(opts.cdpUrl);

  if (await probeCdpVersion(versionUrl, fetchFn)) {
    return { reusedExisting: true, spawned: false };
  }

  const executable = resolveChromeExecutable(opts.chromePath);
  if (!executable) {
    throw new Error(
      'Google Chrome was not found. Install Chrome or set CHROME_PATH to chrome.exe (Windows) or the Chrome binary path.',
    );
  }

  const port = parseCdpPort(opts.cdpUrl);
  const args = buildChromeLaunchArgs({
    debuggingPort: port,
    userDataDir: opts.userDataDir,
    headless: opts.headless,
    lowMemory: opts.lowMemory,
  });
  spawnChromeDetached(executable, args, spawnFn, { headless: opts.headless });
  await waitForCdpReady(versionUrl, {
    timeoutMs: opts.readyTimeoutMs ?? DEFAULT_CDP_READY_TIMEOUT_MS,
    fetch: fetchFn,
    profileDir: opts.userDataDir,
  });
  return { reusedExisting: false, spawned: true };
}