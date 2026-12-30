import { execFile } from 'node:child_process';
import type { Logger } from './logger.js';

export const DEFAULT_CHROME_MEM_CHANGE_RATIO = 0.1;
export const DEFAULT_CHROME_MEM_CHANGE_MB = 50;
export const DEFAULT_IDLE_RESTART_COOLDOWN_MS = 30 * 60_000;
const DEFAULT_MEASURE_TIMEOUT_MS = 5_000;
const FALLBACK_IDLE_CHECK_INTERVAL_MIN = 5;
const BYTES_PER_MB = 1024 * 1024;
const MINUTE_MS = 60_000;

export interface ChromeMemorySample {
  processCount: number;
  workingSetBytes: number;
  privateBytes: number;
  workingSetMb: number;
  privateMb: number;
  browserPid: number | null;
}

export interface ChromeMemoryMonitorClock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export type ChromeMemoryMeasureFn = () => Promise<ChromeMemorySample | null>;

export interface ChromeIdleRestartResult {
  restarted: boolean;
  reason?: string;
  restoredUrl?: string | null;
}

export interface ChromeMemoryMonitorOptions {
  logIntervalMin: number;
  idleRestartMb?: number;
  idleRestartMinIdleMin?: number;
  idleRestartCooldownMs?: number;
  minChangeRatio?: number;
  minChangeMb?: number;
}

export interface ChromeMemoryMonitorDeps {
  measure: ChromeMemoryMeasureFn;
  logger: Logger;
  isBusy?: () => boolean;
  getLastActivityAt?: () => number;
  triggerRestart?: () => Promise<ChromeIdleRestartResult>;
  clock?: ChromeMemoryMonitorClock;
}

const defaultChromeMemoryClock: ChromeMemoryMonitorClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => {
    const handle = globalThis.setInterval(fn, ms);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
      handle.unref();
    }
    return handle;
  },
  clearInterval: (handle) => {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  },
};

const PS_MEASURE_CHROME_SCRIPT = `
$profileNeedle = ($env:EVWT_CHROME_PROFILE + '').Trim().ToLowerInvariant().Replace('/', '\\')
$portNeedle = ''
if ($env:EVWT_CHROME_PORT) {
  $portNeedle = '--remote-debugging-port=' + ($env:EVWT_CHROME_PORT + '').Trim()
}
if (-not $profileNeedle -and -not $portNeedle) {
  Write-Output '{"processCount":0,"workingSetBytes":0,"privateBytes":0,"browserPid":null}'
  exit 0
}
$procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -Property ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount,CommandLine -ErrorAction Stop)
if ($procs.Count -eq 0) {
  Write-Output '{"processCount":0,"workingSetBytes":0,"privateBytes":0,"browserPid":null}'
  exit 0
}
$matchedIds = New-Object 'System.Collections.Generic.HashSet[int]'
$byParent = @{}
foreach ($p in $procs) {
  $ppid = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($ppid)) {
    $byParent[$ppid] = New-Object 'System.Collections.Generic.List[int]'
  }
  $byParent[$ppid].Add([int]$p.ProcessId)
  $cmd = ($p.CommandLine + '').ToLowerInvariant().Replace('/', '\\')
  $hit = $false
  if ($profileNeedle -and $cmd.Contains($profileNeedle)) { $hit = $true }
  if (-not $hit -and $portNeedle -and $cmd.Contains($portNeedle)) { $hit = $true }
  if ($hit) { [void]$matchedIds.Add([int]$p.ProcessId) }
}
$queue = New-Object 'System.Collections.Generic.Queue[int]'
foreach ($id in $matchedIds) { $queue.Enqueue($id) }
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if ($byParent.ContainsKey($cur)) {
    foreach ($childId in $byParent[$cur]) {
      if ($matchedIds.Add($childId)) { $queue.Enqueue($childId) }
    }
  }
}
[int64]$ws = 0
[int64]$priv = 0
$browserPid = $null
foreach ($p in $procs) {
  $pidVal = [int]$p.ProcessId
  if (-not $matchedIds.Contains($pidVal)) { continue }
  if ($null -ne $p.WorkingSetSize) { $ws += [int64]$p.WorkingSetSize }
  if ($null -ne $p.PrivatePageCount) { $priv += [int64]$p.PrivatePageCount }
  $cmd = ($p.CommandLine + '')
  if ($null -eq $browserPid -and $cmd -notmatch '--type=') {
    $browserPid = $pidVal
  }
}
$out = [pscustomobject]@{
  processCount = $matchedIds.Count
  workingSetBytes = $ws
  privateBytes = $priv
  browserPid = $browserPid
}
Write-Output ($out | ConvertTo-Json -Compress)
`.trim();

function isFiniteNonNegative(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

export function parseChromeMemoryOutput(stdout: string): ChromeMemorySample | null {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const processCount = obj.processCount;
  const workingSetBytes = obj.workingSetBytes;
  const privateBytes = obj.privateBytes;
  if (
    !isFiniteNonNegative(processCount) ||
    !isFiniteNonNegative(workingSetBytes) ||
    !isFiniteNonNegative(privateBytes)
  ) {
    return null;
  }
  if (processCount <= 0) return null;
  const browserPid =
    typeof obj.browserPid === 'number' && Number.isInteger(obj.browserPid) && obj.browserPid > 0
      ? obj.browserPid
      : null;
  return {
    processCount: Math.round(processCount),
    workingSetBytes,
    privateBytes,
    workingSetMb: Math.round(workingSetBytes / BYTES_PER_MB),
    privateMb: Math.round(privateBytes / BYTES_PER_MB),
    browserPid,
  };
}

function metricChangedNotably(prev: number, curr: number, minRatio: number, minDeltaMb: number): boolean {
  if (prev === 0 && curr > 0) return true;
  const delta = Math.abs(curr - prev);
  if (delta >= minDeltaMb) return true;
  if (prev > 0 && delta / prev >= minRatio) return true;
  return false;
}

export function shouldLogChromeMemory(
  previous: ChromeMemorySample | null,
  current: ChromeMemorySample,
  opts?: { minRatio?: number; minDeltaMb?: number },
): boolean {
  if (current.processCount <= 0) return false;
  if (previous === null) return true;
  const minRatio =
    typeof opts?.minRatio === 'number' && Number.isFinite(opts.minRatio) && opts.minRatio > 0
      ? opts.minRatio
      : DEFAULT_CHROME_MEM_CHANGE_RATIO;
  const minDeltaMb =
    typeof opts?.minDeltaMb === 'number' && Number.isFinite(opts.minDeltaMb) && opts.minDeltaMb > 0
      ? opts.minDeltaMb
      : DEFAULT_CHROME_MEM_CHANGE_MB;
  return (
    metricChangedNotably(previous.workingSetMb, current.workingSetMb, minRatio, minDeltaMb) ||
    metricChangedNotably(previous.privateMb, current.privateMb, minRatio, minDeltaMb)
  );
}

export function formatChromeMemoryLogLine(sample: ChromeMemorySample): string {
  return `[chrome-mem] procs=${sample.processCount} ws=${sample.workingSetMb}MB private=${sample.privateMb}MB`;
}

export async function measureChromeMemory(opts: {
  profileDir?: string;
  debuggingPort?: number;
  timeoutMs?: number;
}): Promise<ChromeMemorySample | null> {
  if (process.platform !== 'win32') return null;
  const normalizedProfileDir = (opts.profileDir ?? '').trim().replaceAll('/', '\\');
  const portStr =
    typeof opts.debuggingPort === 'number' && Number.isFinite(opts.debuggingPort) && opts.debuggingPort > 0
      ? String(Math.round(opts.debuggingPort))
      : '';
  if (!normalizedProfileDir && !portStr) return null;

  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.round(opts.timeoutMs)
      : DEFAULT_MEASURE_TIMEOUT_MS;

  return new Promise<ChromeMemorySample | null>((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', PS_MEASURE_CHROME_SCRIPT],
        {
          timeout: timeoutMs,
          maxBuffer: 512 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            EVWT_CHROME_PROFILE: normalizedProfileDir,
            EVWT_CHROME_PORT: portStr,
          },
        },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          resolve(parseChromeMemoryOutput(typeof stdout === 'string' ? stdout : String(stdout ?? '')));
        },
      );
    } catch {
      resolve(null);
    }
  });
}

export class ChromeMemoryMonitor {
  private readonly clock: ChromeMemoryMonitorClock;
  private readonly logEnabled: boolean;
  private readonly intervalMs: number;
  private readonly idleRestartMb: number;
  private readonly idleRestartMinIdleMs: number;
  private readonly idleRestartCooldownMs: number;
  private readonly minChangeRatio: number;
  private readonly minChangeMb: number;
  private timer: unknown = null;
  private stopped = false;
  private inFlight = false;
  private lastLogged: ChromeMemorySample | null = null;
  private lastRestartAt: number | null = null;

  constructor(
    opts: ChromeMemoryMonitorOptions,
    private readonly deps: ChromeMemoryMonitorDeps,
  ) {
    this.clock = deps.clock ?? defaultChromeMemoryClock;
    const logMin = Number.isFinite(opts.logIntervalMin) && opts.logIntervalMin > 0 ? opts.logIntervalMin : 0;
    this.logEnabled = logMin > 0;
    this.idleRestartMb =
      typeof opts.idleRestartMb === 'number' && Number.isFinite(opts.idleRestartMb) && opts.idleRestartMb > 0
        ? Math.round(opts.idleRestartMb)
        : 0;
    const minIdleMin =
      typeof opts.idleRestartMinIdleMin === 'number' &&
      Number.isFinite(opts.idleRestartMinIdleMin) &&
      opts.idleRestartMinIdleMin > 0
        ? opts.idleRestartMinIdleMin
        : 10;
    this.idleRestartMinIdleMs = Math.round(minIdleMin * MINUTE_MS);
    this.idleRestartCooldownMs =
      typeof opts.idleRestartCooldownMs === 'number' &&
      Number.isFinite(opts.idleRestartCooldownMs) &&
      opts.idleRestartCooldownMs >= 0
        ? Math.round(opts.idleRestartCooldownMs)
        : DEFAULT_IDLE_RESTART_COOLDOWN_MS;
    this.minChangeRatio = opts.minChangeRatio ?? DEFAULT_CHROME_MEM_CHANGE_RATIO;
    this.minChangeMb = opts.minChangeMb ?? DEFAULT_CHROME_MEM_CHANGE_MB;

    if (logMin > 0) {
      this.intervalMs = Math.round(logMin * MINUTE_MS);
    } else if (this.idleRestartMb > 0) {
      this.intervalMs = FALLBACK_IDLE_CHECK_INTERVAL_MIN * MINUTE_MS;
    } else {
      this.intervalMs = 0;
    }
  }

  start(): void {
    this.stopped = false;
    if (this.intervalMs <= 0 || this.timer !== null) return;
    this.timer = this.clock.setInterval(() => {
      void this.runCheck();
    }, this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.clock.clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runCheck(): Promise<ChromeMemorySample | null> {
    if (this.stopped || this.inFlight) return null;
    this.inFlight = true;
    try {
      let sample: ChromeMemorySample | null = null;
      try {
        sample = await this.deps.measure();
      } catch {
        return null;
      }
      if (this.stopped || !sample || sample.processCount <= 0) {
        return null;
      }

      if (
        this.logEnabled &&
        shouldLogChromeMemory(this.lastLogged, sample, {
          minRatio: this.minChangeRatio,
          minDeltaMb: this.minChangeMb,
        })
      ) {
        this.lastLogged = sample;
        this.deps.logger.info(formatChromeMemoryLogLine(sample));
      }

      if (this.idleRestartMb > 0 && this.deps.triggerRestart) {
        const now = this.clock.now();
        const overThreshold = sample.workingSetMb >= this.idleRestartMb;
        const busy = this.deps.isBusy?.() === true;
        const lastActivityAt = this.deps.getLastActivityAt?.() ?? now;
        const idleLongEnough = now - lastActivityAt >= this.idleRestartMinIdleMs;
        const cooldownElapsed =
          this.lastRestartAt === null || now - this.lastRestartAt >= this.idleRestartCooldownMs;

        if (overThreshold && !busy && idleLongEnough && cooldownElapsed) {
          this.lastRestartAt = now;
          this.deps.logger.info('[chrome-mem] idle restart triggered', {
            wsMb: sample.workingSetMb,
            privateMb: sample.privateMb,
            thresholdMb: this.idleRestartMb,
          });
          try {
            const res = await this.deps.triggerRestart();
            if (res.restarted) {
              this.lastLogged = null;
              this.deps.logger.info('[chrome-mem] idle restart completed');
            } else {
              this.deps.logger.info('[chrome-mem] idle restart skipped', {
                reason: res.reason ?? 'unknown',
              });
            }
          } catch (err) {
            this.deps.logger.warn('[chrome-mem] idle restart failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      return sample;
    } catch {
      return null;
    } finally {
      this.inFlight = false;
    }
  }
}
