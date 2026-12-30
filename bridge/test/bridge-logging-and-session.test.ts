import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, resolveBridgeLogDir } from '../src/config.js';
import {
  BridgeFileLogSink,
  cleanupOldBridgeLogs,
  createLogger,
  formatLocalLogDate,
  getBridgeLogFileName,
  redactLogLine,
} from '../src/logger.js';
import { createBridgeServer, isQuietPollingRequest } from '../src/server.js';
import {
  extractSafeCookies,
  formatCookieExpiries,
  SessionMonitor,
  type SessionCheckSnapshot,
} from '../src/session-monitor.js';

const TEST_PAIRING_TOKEN = 'dummy-logging-session-token-012345';

interface LogRecord {
  level: string;
  msg: string;
  meta?: Record<string, unknown>;
}

describe('quiet polling HTTP request logging', () => {
  it('identifies polling GET endpoints accurately', () => {
    assert.equal(isQuietPollingRequest('GET', '/api/screenshot'), true);
    assert.equal(isQuietPollingRequest('GET', '/api/browser/screenshot'), true);
    assert.equal(isQuietPollingRequest('GET', '/api/status'), true);
    assert.equal(isQuietPollingRequest('GET', '/api/events'), true);
    assert.equal(isQuietPollingRequest('GET', '/api/events/stream'), true);
    assert.equal(isQuietPollingRequest('POST', '/api/status'), false);
    assert.equal(isQuietPollingRequest('GET', '/api/profiles'), false);
  });

  it('omits HTTP request debug log on 2xx/304 success for polling endpoints and logs failures once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-poll-log-'));
    const dataDir = path.join(tmpDir, 'data');
    const logs: LogRecord[] = [];
    const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const cfg = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: TEST_PAIRING_TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir,
      headless: true,
      browserAutostart: false,
      suppressPairingBanner: true,
      sessionCheckIntervalMin: 0,
    });

    const logger = createLogger((line) => {
      try {
        logs.push(JSON.parse(line) as LogRecord);
      } catch {
        // ignore non-JSON
      }
    });

    const handle = await createBridgeServer(cfg, logger);
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const authHeaders = { Authorization: `Bearer ${TEST_PAIRING_TOKEN}` };
    const origScreenshot = handle.browser.screenshotPng.bind(handle.browser);

    try {
      // Mock screenshotPng to return deterministic bytes for 200 and 304 tests
      handle.browser.screenshotPng = async () => pngStub;

      const sRes = await fetch(`${baseUrl}/api/status`, { headers: authHeaders });
      assert.equal(sRes.status, 200);

      const imgRes = await fetch(`${baseUrl}/api/screenshot`, { headers: authHeaders });
      assert.equal(imgRes.status, 200);
      const etag = imgRes.headers.get('ETag');
      assert.ok(etag);

      const notModRes = await fetch(`${baseUrl}/api/screenshot`, {
        headers: { ...authHeaders, 'If-None-Match': etag },
      });
      assert.equal(notModRes.status, 304);

      const sseCtrl = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events?token=${encodeURIComponent(TEST_PAIRING_TOKEN)}`, {
        signal: sseCtrl.signal,
      });
      assert.equal(sseRes.status, 200);
      sseCtrl.abort();

      // Wait briefly for response 'finish' events
      await new Promise((r) => setTimeout(r, 30));

      const pollingSuccessLogs = logs.filter(
        (l) =>
          l.msg === 'HTTP request' &&
          (l.meta?.path === '/api/status' ||
            l.meta?.path === '/api/screenshot' ||
            l.meta?.path === '/api/events'),
      );
      assert.equal(pollingSuccessLogs.length, 0, `unexpected success logs: ${JSON.stringify(pollingSuccessLogs)}`);

      // Non-polling endpoint keeps current behavior
      const profRes = await fetch(`${baseUrl}/api/profiles`, { headers: authHeaders });
      assert.equal(profRes.status, 200);
      assert.ok(
        logs.some((l) => l.msg === 'HTTP request' && l.meta?.path === '/api/profiles'),
        'expected non-polling GET /api/profiles to log HTTP request',
      );

      // Failure: unauthorized GET /api/status (401)
      const unauthStatus = await fetch(`${baseUrl}/api/status`);
      assert.equal(unauthStatus.status, 401);
      await new Promise((r) => setTimeout(r, 30));
      const statusFailLogs = logs.filter(
        (l) => l.msg === 'HTTP request' && l.meta?.path === '/api/status' && l.meta?.status === 401,
      );
      assert.equal(statusFailLogs.length, 1);
      assert.equal(statusFailLogs[0]!.meta?.method, 'GET');

      // Failure: thrown error on GET /api/screenshot (500) logged once with error message
      handle.browser.screenshotPng = async () => {
        throw new Error('capture boom');
      };
      const failImgRes = await fetch(`${baseUrl}/api/screenshot`, { headers: authHeaders });
      assert.equal(failImgRes.status, 500);
      await new Promise((r) => setTimeout(r, 30));
      const imgFailLogs = logs.filter(
        (l) => l.msg === 'HTTP request' && l.meta?.path === '/api/screenshot' && l.meta?.status === 500,
      );
      assert.equal(imgFailLogs.length, 1);
      assert.equal(imgFailLogs[0]!.meta?.method, 'GET');
      assert.equal(imgFailLogs[0]!.meta?.error, 'capture boom');
    } finally {
      handle.browser.screenshotPng = origScreenshot;
      await handle.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('bridge daily log rotation', () => {
  it('resolves log directory from env override or generic default bridge/data/logs', () => {
    assert.equal(
      resolveBridgeLogDir('D:\\dev\\custom-logs', { repoRoot: 'D:\\dev\\repo' }),
      'D:\\dev\\custom-logs',
    );
    assert.equal(
      resolveBridgeLogDir('custom-logs', { repoRoot: 'D:\\dev\\repo' }),
      path.resolve('D:\\dev\\repo', 'custom-logs'),
    );
    assert.equal(
      resolveBridgeLogDir('', { repoRoot: 'D:\\dev\\repo' }),
      path.join('D:\\dev\\repo', 'bridge', 'data', 'logs'),
    );
    assert.equal(
      resolveBridgeLogDir(undefined, { repoRoot: 'D:\\dev\\repo' }),
      path.join('D:\\dev\\repo', 'bridge', 'data', 'logs'),
    );
  });

  it('writes bridge-YYYY-MM-DD.log, redacts secrets, survives errors, and deletes files older than 7 days', () => {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-log-rot-'));
    try {
      const fixedNow = new Date(2026, 11, 30, 10, 0, 0); // local 2026-12-30
      assert.equal(formatLocalLogDate(fixedNow), '2026-12-30');
      assert.equal(getBridgeLogFileName(fixedNow), 'bridge-2026-12-30.log');

      const sink = new BridgeFileLogSink(tmpDir, { retentionDays: 7, now: () => fixedNow.getTime() });
      sink.writeLine('hello Bearer SECRET_BEARER_123');
      sink.writeLine('GET /api/events?token=SECRET_QUERY_456');
      sink.writeLine('Token      : SECRET_BANNER_789');

      const todayFile = path.join(tmpDir, 'bridge-2026-12-30.log');
      assert.equal(fs.existsSync(todayFile), true);
      const contents = fs.readFileSync(todayFile, 'utf8');
      assert.ok(!contents.includes('SECRET_BEARER_123'));
      assert.ok(!contents.includes('SECRET_QUERY_456'));
      assert.ok(!contents.includes('SECRET_BANNER_789'));
      assert.ok(contents.includes('Bearer [REDACTED]'));
      assert.ok(contents.includes('token=[REDACTED]'));
      assert.ok(redactLogLine('Token : abc').includes('[REDACTED]'));

      // Create old and recent bridge-*.log files plus an unrelated file
      const oldDated = path.join(tmpDir, 'bridge-2026-12-22.log'); // 8 days old -> delete
      const boundaryDated = path.join(tmpDir, 'bridge-2026-12-23.log'); // 7 days old -> keep
      const recentDated = path.join(tmpDir, 'bridge-2026-12-27.log'); // 3 days old -> keep
      const unrelated = path.join(tmpDir, 'other-2020-01-01.log'); // not bridge-*.log -> keep
      fs.writeFileSync(oldDated, 'old', 'utf8');
      fs.writeFileSync(boundaryDated, 'boundary', 'utf8');
      fs.writeFileSync(recentDated, 'recent', 'utf8');
      fs.writeFileSync(unrelated, 'other', 'utf8');

      const deleted = cleanupOldBridgeLogs(tmpDir, { retentionDays: 7, nowMs: fixedNow.getTime() });
      assert.deepEqual(deleted, ['bridge-2026-12-22.log']);
      assert.equal(fs.existsSync(oldDated), false);
      assert.equal(fs.existsSync(boundaryDated), true);
      assert.equal(fs.existsSync(recentDated), true);
      assert.equal(fs.existsSync(todayFile), true);
      assert.equal(fs.existsSync(unrelated), true);

      // Logging failure (logDir points to an existing file) must never throw
      const badSink = new BridgeFileLogSink(todayFile);
      assert.doesNotThrow(() => badSink.writeLine('should not throw'));
      sink.close();
      badSink.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('session-expiry diagnostics', () => {
  it('formats cookie expiries using names and expiry only, never values', () => {
    const raw = [
      { name: 'sid', value: 'SUPER_SECRET_SID_VALUE', expires: 1798624800, session: false },
      { name: 'temp_sess', value: 'SUPER_SECRET_SESS_VALUE', expires: -1, session: true },
      { name: 'exp_early', value: 'ANOTHER_SECRET', expires: 1798538400 },
    ] as unknown as Array<{ name?: unknown; expires?: unknown; session?: unknown }>;

    const safe = extractSafeCookies(raw);
    const serialized = JSON.stringify(safe);
    assert.ok(!serialized.includes('SUPER_SECRET'));
    assert.ok(!serialized.includes('ANOTHER_SECRET'));

    const formatted = formatCookieExpiries(safe);
    assert.ok(formatted.includes('exp_early=2026-12-29T'));
    assert.ok(formatted.includes('sid=2026-12-30T'));
    assert.ok(formatted.includes('temp_sess=session'));
    assert.ok(!formatted.includes('SUPER_SECRET'));
    assert.ok(!formatted.includes('ANOTHER_SECRET'));
  });

  it('logs [session] only on state changes, skips when busy, and logs prompt failures with safe cookies', async () => {
    const logs: LogRecord[] = [];
    const logger = createLogger((line) => {
      logs.push(JSON.parse(line) as LogRecord);
    });

    let now = Date.parse('2026-12-30T01:00:00Z');
    let busy = false;
    let intervalCount = 0;
    let lastPromptAt: number | null = Date.parse('2026-12-30T00:50:00Z');
    const lastNavAt: number | null = Date.parse('2026-12-30T00:30:00Z');
    const bridgeStartedAt = Date.parse('2026-12-30T00:00:00Z');
    let snap: SessionCheckSnapshot = {
      checked: true,
      ready: true,
      reason: 'ready',
      site: 'ChatGPT',
      profile: 'chatgpt',
      url: 'https://chatgpt.com/',
      sessionId: 's-1',
    };

    const clock = {
      now: () => now,
      setInterval: () => {
        intervalCount += 1;
        return intervalCount;
      },
      clearInterval: () => {},
    };

    const disabledMonitor = new SessionMonitor(0, {
      isBusy: () => false,
      checkReadiness: async () => snap,
      getCookies: async () => [],
      getLastSuccessfulPromptAt: () => lastPromptAt,
      getLastNavigationAt: () => lastNavAt,
      bridgeStartedAt,
      logger,
      clock,
    });
    disabledMonitor.start();
    assert.equal(intervalCount, 0);

    const monitor = new SessionMonitor(5, {
      isBusy: () => busy,
      checkReadiness: async () => snap,
      getCookies: async () =>
        extractSafeCookies([
          { name: '__Secure-session', value: 'TOP_SECRET_COOKIE', expires: 1798624800 } as {
            name: string;
            expires: number;
          },
        ]),
      getLastSuccessfulPromptAt: () => lastPromptAt,
      getLastNavigationAt: () => lastNavAt,
      bridgeStartedAt,
      logger,
      clock,
    });
    monitor.start();
    assert.equal(intervalCount, 1);

    // Initial ready state: recorded silently
    await monitor.runPeriodicCheck();
    assert.equal(logs.length, 0);

    // Still ready: silent
    await monitor.runPeriodicCheck();
    assert.equal(logs.length, 0);

    // Busy: skipped even when page is not ready
    busy = true;
    snap = { ...snap, ready: false, reason: 'Could not find prompt input on page (No visible input element found)' };
    await monitor.runPeriodicCheck();
    assert.equal(logs.length, 0);

    // Ready -> not-ready logs once with durations and safe cookie expiries
    busy = false;
    await monitor.runPeriodicCheck();
    assert.equal(logs.length, 1);
    const downMsg = logs[0]!.msg;
    assert.ok(downMsg.startsWith('[session] state=ready->not-ready'));
    assert.ok(downMsg.includes('site=ChatGPT profile=chatgpt'));
    assert.ok(downMsg.includes('since_last_prompt=10.0m'));
    assert.ok(downMsg.includes('since_last_nav=30.0m'));
    assert.ok(downMsg.includes('since_bridge_start=60.0m'));
    assert.ok(downMsg.includes('cookies=[__Secure-session=2026-12-30T'));
    assert.ok(!downMsg.includes('TOP_SECRET_COOKIE'));

    // Still not-ready: silent
    await monitor.runPeriodicCheck();
    assert.equal(logs.length, 1);

    // Not-ready -> ready logs recovery
    now += 5 * 60_000;
    snap = { ...snap, ready: true, reason: 'ready' };
    await monitor.runPeriodicCheck();
    assert.equal(logs.length, 2);
    assert.ok(logs[1]!.msg.startsWith('[session] state=not-ready->ready'));

    // Real prompt failure logs [session] details
    lastPromptAt = now - 60_000;
    await monitor.reportPromptNotReady({
      site: 'ChatGPT',
      profile: 'chatgpt',
      url: 'https://chatgpt.com/',
      sessionId: 's-1',
      reason: 'login_required',
    });
    assert.equal(logs.length, 3);
    assert.ok(logs[2]!.msg.includes('state=ready->not-ready'));
    assert.ok(logs[2]!.msg.includes('reason="login_required"'));
    assert.ok(logs[2]!.msg.includes('since_last_prompt=1.0m'));
    assert.ok(!logs[2]!.msg.includes('TOP_SECRET_COOKIE'));

    monitor.stop();
  });
});
