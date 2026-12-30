import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Browser, BrowserContext, Page } from 'patchright';
import { BrowserController } from '../src/browser.js';
import {
  buildChromeLaunchArgs,
  CHROME_ANTI_THROTTLING_FLAGS,
  CHROME_LOW_MEMORY_FLAGS,
  ensureNormalChromeCdp,
} from '../src/chrome-cdp.js';
import {
  ChromeMemoryMonitor,
  formatChromeMemoryLogLine,
  parseChromeMemoryOutput,
  shouldLogChromeMemory,
  type ChromeMemoryMonitorClock,
  type ChromeMemorySample,
} from '../src/chrome-mem.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

function makeSample(workingSetMb: number, privateMb: number, processCount = 10, browserPid = 1234): ChromeMemorySample {
  const bytes = 1024 * 1024;
  return {
    processCount,
    workingSetBytes: workingSetMb * bytes,
    privateBytes: privateMb * bytes,
    workingSetMb,
    privateMb,
    browserPid,
  };
}

function makeFakeClock(initialMs = 1_000_000) {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const clock: ChromeMemoryMonitorClock = {
    now: () => nowMs,
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearInterval: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    advance: (ms: number) => {
      nowMs += ms;
    },
    timerCount: () => timers.size,
    intervals: () => [...timers.values()].map((t) => t.ms),
  };
}

function makeTestLogger() {
  const entries: Array<{ level: string; msg: string; meta?: Record<string, unknown> }> = [];
  const logger = createLogger((line) => {
    entries.push(JSON.parse(line) as { level: string; msg: string; meta?: Record<string, unknown> });
  });
  return { logger, entries };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

describe('Chrome launch flags (low memory & anti-throttling)', () => {
  it('includes low-memory and anti-throttling flags by default while keeping required flags', () => {
    const args = buildChromeLaunchArgs({
      debuggingPort: 9222,
      userDataDir: 'D:\\test-profile',
      headless: false,
    });
    assert.ok(args.includes('--remote-debugging-port=9222'));
    assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
    assert.ok(args.includes('--user-data-dir=D:\\test-profile'));
    assert.ok(args.includes('--no-first-run'));
    assert.ok(args.includes('--no-default-browser-check'));
    assert.equal(args[args.length - 1], 'about:blank');

    for (const flag of CHROME_LOW_MEMORY_FLAGS) {
      assert.ok(args.includes(flag), `missing low-memory flag: ${flag}`);
    }
    for (const flag of CHROME_ANTI_THROTTLING_FLAGS) {
      assert.ok(args.includes(flag), `missing anti-throttling flag: ${flag}`);
    }

    assert.ok(!args.includes('--disable-gpu'));
    assert.ok(!args.includes('--enable-automation'));
    assert.ok(!args.includes('--no-sandbox'));
    assert.ok(!args.includes('--headless=new'));
  });

  it('restores exact legacy args when lowMemory is false', () => {
    assert.deepEqual(
      buildChromeLaunchArgs({
        debuggingPort: 9222,
        userDataDir: 'D:\\test-profile',
        headless: false,
        lowMemory: false,
      }),
      [
        '--remote-debugging-port=9222',
        '--remote-debugging-address=127.0.0.1',
        '--user-data-dir=D:\\test-profile',
        '--no-first-run',
        '--no-default-browser-check',
        'about:blank',
      ],
    );
    assert.deepEqual(
      buildChromeLaunchArgs({
        debuggingPort: 9333,
        userDataDir: '/tmp/p',
        headless: true,
        lowMemory: false,
      }),
      [
        '--remote-debugging-port=9333',
        '--remote-debugging-address=127.0.0.1',
        '--user-data-dir=/tmp/p',
        '--no-first-run',
        '--no-default-browser-check',
        '--headless=new',
        'about:blank',
      ],
    );
  });

  it('loads Chrome memory env vars with safe defaults and honors CHROME_LOW_MEMORY=false', () => {
    withEnv(
      {
        CHROME_LOW_MEMORY: undefined,
        CHROME_MEM_LOG_MINUTES: undefined,
        CHROME_IDLE_RESTART_MB: undefined,
        CHROME_IDLE_RESTART_IDLE_MINUTES: undefined,
      },
      () => {
        const cfg = loadConfig({ suppressPairingBanner: true });
        assert.equal(cfg.chromeLowMemory, true);
        assert.equal(cfg.chromeMemLogMinutes, 5);
        assert.equal(cfg.chromeIdleRestartMb, 0);
        assert.equal(cfg.chromeIdleRestartIdleMinutes, 10);
      },
    );

    withEnv(
      {
        CHROME_LOW_MEMORY: 'false',
        CHROME_MEM_LOG_MINUTES: '0',
        CHROME_IDLE_RESTART_MB: '1200',
        CHROME_IDLE_RESTART_IDLE_MINUTES: '15',
      },
      () => {
        const cfg = loadConfig({ suppressPairingBanner: true });
        assert.equal(cfg.chromeLowMemory, false);
        assert.equal(cfg.chromeMemLogMinutes, 0);
        assert.equal(cfg.chromeIdleRestartMb, 1200);
        assert.equal(cfg.chromeIdleRestartIdleMinutes, 15);
      },
    );
  });

  it('forwards lowMemory option in ensureNormalChromeCdp', async () => {
    for (const lowMemory of [undefined, false]) {
      let polls = 0;
      let capturedArgs: string[] = [];
      await ensureNormalChromeCdp(
        {
          cdpUrl: 'http://127.0.0.1:19995',
          userDataDir: 'D:\\smoke-profile',
          headless: false,
          readyTimeoutMs: 2000,
          lowMemory,
        },
        {
          fetch: async () => {
            polls += 1;
            if (polls < 2) throw new Error('starting');
            return new Response('{}', { status: 200 });
          },
          spawn: (_exe, args) => {
            capturedArgs = [...args];
            return { unref: () => {} } as never;
          },
        },
      );
      const hasExtra = capturedArgs.includes('--disable-background-networking');
      assert.equal(hasExtra, lowMemory !== false);
      assert.ok(capturedArgs.includes('--user-data-dir=D:\\smoke-profile'));
    }
  });
});

describe('Chrome memory monitor and logging', () => {
  it('parses valid JSON memory output and rejects invalid or empty data', () => {
    const parsed = parseChromeMemoryOutput(
      JSON.stringify({
        processCount: 11,
        workingSetBytes: 351 * 1024 * 1024,
        privateBytes: 494 * 1024 * 1024,
        browserPid: 4321,
      }),
    );
    assert.deepEqual(parsed, {
      processCount: 11,
      workingSetBytes: 351 * 1024 * 1024,
      privateBytes: 494 * 1024 * 1024,
      workingSetMb: 351,
      privateMb: 494,
      browserPid: 4321,
    });

    assert.equal(parseChromeMemoryOutput(''), null);
    assert.equal(parseChromeMemoryOutput('not-json'), null);
    assert.equal(parseChromeMemoryOutput('{"processCount":0,"workingSetBytes":0,"privateBytes":0}'), null);
    assert.equal(parseChromeMemoryOutput('{"processCount":-1,"workingSetBytes":10,"privateBytes":10}'), null);
  });

  it('logs [chrome-mem] only on first sample or notable change (>=10% or >=50MB)', () => {
    const s1 = makeSample(350, 490, 11);
    assert.equal(shouldLogChromeMemory(null, s1), true);
    // Small change: +10MB ws (2.8%), +15MB private (3.1%)
    assert.equal(shouldLogChromeMemory(s1, makeSample(360, 505, 11)), false);
    // Notable ratio change on working set: +35MB (10%)
    assert.equal(shouldLogChromeMemory(s1, makeSample(385, 500, 11)), true);
    // Notable absolute delta on private bytes (>=50MB even when <10% of 600MB)
    const big = makeSample(400, 600, 12);
    assert.equal(shouldLogChromeMemory(big, makeSample(410, 650, 12)), true);
    assert.equal(shouldLogChromeMemory(big, makeSample(410, 640, 12)), false);

    const line = formatChromeMemoryLogLine(s1);
    assert.equal(line, '[chrome-mem] procs=11 ws=350MB private=490MB');
    assert.ok(!line.includes('http'));
  });

  it('runs periodically, suppresses minor changes, never throws on measure error, and disables when 0', async () => {
    const samples: Array<ChromeMemorySample | null | Error> = [
      makeSample(350, 490, 11),
      makeSample(355, 500, 11), // minor -> suppressed
      new Error('powershell failed'), // must not throw
      null, // ignored
      makeSample(420, 520, 12), // +20% ws -> logged
    ];
    let idx = 0;
    const { logger, entries } = makeTestLogger();
    const fakeClock = makeFakeClock();
    const monitor = new ChromeMemoryMonitor(
      { logIntervalMin: 5, idleRestartMb: 0 },
      {
        clock: fakeClock.clock,
        logger,
        measure: async () => {
          const next = samples[idx++];
          if (next instanceof Error) throw next;
          return next ?? null;
        },
      },
    );

    monitor.start();
    assert.equal(fakeClock.timerCount(), 1);
    assert.deepEqual(fakeClock.intervals(), [5 * 60_000]);

    for (let i = 0; i < samples.length; i += 1) {
      await monitor.runCheck();
    }
    monitor.stop();
    assert.equal(fakeClock.timerCount(), 0);

    const memLines = entries.map((e) => e.msg);
    assert.deepEqual(memLines, [
      '[chrome-mem] procs=11 ws=350MB private=490MB',
      '[chrome-mem] procs=12 ws=420MB private=520MB',
    ]);

    // Disabled when logIntervalMin=0 and idleRestartMb=0
    const disabledClock = makeFakeClock();
    const disabledMonitor = new ChromeMemoryMonitor(
      { logIntervalMin: 0, idleRestartMb: 0 },
      {
        clock: disabledClock.clock,
        logger: makeTestLogger().logger,
        measure: async () => makeSample(900, 1100, 15),
      },
    );
    disabledMonitor.start();
    assert.equal(disabledClock.timerCount(), 0);
    await disabledMonitor.runCheck();
    disabledMonitor.stop();
  });
});

describe('Optional Chrome idle restart', () => {
  it('is disabled by default and never restarts when busy or before idle window, then respects cooldown', async () => {
    const fakeClock = makeFakeClock(1_000_000);
    let restartCalls = 0;
    let busy = false;
    let lastActivityAt = 1_000_000;

    // 1. Disabled by default (idleRestartMb = 0)
    const offMon = new ChromeMemoryMonitor(
      { logIntervalMin: 5, idleRestartMb: 0, idleRestartMinIdleMin: 10 },
      {
        clock: fakeClock.clock,
        logger: makeTestLogger().logger,
        measure: async () => makeSample(2000, 2500, 14),
        isBusy: () => false,
        getLastActivityAt: () => 0,
        triggerRestart: async () => {
          restartCalls += 1;
          return { restarted: true };
        },
      },
    );
    await offMon.runCheck();
    assert.equal(restartCalls, 0);

    // 2. Enabled (idleRestartMb = 800)
    const { logger, entries } = makeTestLogger();
    const onMon = new ChromeMemoryMonitor(
      {
        logIntervalMin: 5,
        idleRestartMb: 800,
        idleRestartMinIdleMin: 10,
        idleRestartCooldownMs: 30 * 60_000,
      },
      {
        clock: fakeClock.clock,
        logger,
        measure: async () => makeSample(950, 1200, 14),
        isBusy: () => busy,
        getLastActivityAt: () => lastActivityAt,
        triggerRestart: async () => {
          restartCalls += 1;
          return { restarted: true };
        },
      },
    );

    // Not idle long enough
    fakeClock.advance(5 * 60_000);
    await onMon.runCheck();
    assert.equal(restartCalls, 0);

    // Idle long enough, but busy (prompt in progress)
    fakeClock.advance(10 * 60_000);
    busy = true;
    await onMon.runCheck();
    assert.equal(restartCalls, 0);

    // Idle and not busy -> triggers once
    busy = false;
    await onMon.runCheck();
    assert.equal(restartCalls, 1);
    assert.ok(entries.some((e) => e.msg === '[chrome-mem] idle restart triggered'));
    assert.ok(entries.some((e) => e.msg === '[chrome-mem] idle restart completed'));

    // Within cooldown -> skipped
    fakeClock.advance(15 * 60_000);
    await onMon.runCheck();
    assert.equal(restartCalls, 1);

    // After cooldown -> triggers again
    fakeClock.advance(20 * 60_000);
    await onMon.runCheck();
    assert.equal(restartCalls, 2);
  });

  it('gracefully closes CDP browser, relaunches with lowMemory flag, reconnects, and restores active URL', async () => {
    const events: string[] = [];
    let connectCalls = 0;
    let launchLowMemory: boolean | undefined;
    let launchProfileDir = '';
    let closeProbes = 0;

    const makePage = (initialUrl: string) => {
      let url = initialUrl;
      let closed = false;
      const page = {
        url: () => url,
        isClosed: () => closed,
        title: async () => 'Test Chat',
        goto: async (next: string) => {
          events.push(`goto:${next}`);
          url = next;
          return null;
        },
        waitForTimeout: async () => {},
        bringToFront: async () => {},
        on: () => page,
        close: async () => {
          closed = true;
        },
      } as unknown as Page;
      return page;
    };

    const makeBrowser = (initialUrl: string) => {
      let connected = true;
      const page = makePage(initialUrl);
      const ctx = {
        pages: () => [page],
        newPage: async () => makePage('about:blank'),
        on: () => ctx,
        close: async () => {},
      } as unknown as BrowserContext;
      const browser = {
        isConnected: () => connected,
        contexts: () => [ctx],
        newContext: async () => ctx,
        newBrowserCDPSession: async () => ({
          send: async (method: string) => {
            events.push(`cdp:${method}`);
            if (method === 'Browser.close') {
              connected = false;
              throw new Error('CDP session closed');
            }
            return {};
          },
          detach: async () => {},
        }),
        close: async () => {
          connected = false;
        },
        on: () => browser,
      } as unknown as Browser;
      return browser;
    };

    const cfg = loadConfig({
      browserMode: 'chrome-cdp',
      browserProfileDir: 'D:\\test-chrome-profile',
      cdpUrl: 'http://127.0.0.1:19996',
      chromeLowMemory: true,
      suppressPairingBanner: true,
    });
    const controller = new BrowserController(cfg, makeTestLogger().logger, {
      deps: {
        ensureNormalChromeCdp: async (opts) => {
          launchLowMemory = opts.lowMemory;
          launchProfileDir = opts.userDataDir;
          events.push('ensureChrome');
          return { reusedExisting: connectCalls === 0, spawned: connectCalls > 0 };
        },
        connectOverCDP: async () => {
          connectCalls += 1;
          events.push(`connect:${connectCalls}`);
          return connectCalls === 1
            ? makeBrowser('https://example.com/chat')
            : makeBrowser('about:blank');
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);

      // Should abort cleanly when shouldAbort() returns true
      const aborted = await controller.gracefulRestartChromeCdp({
        shouldAbort: () => true,
        probeCdpVersion: async () => false,
        pollMs: 5,
      });
      assert.deepEqual(aborted, { restarted: false, reason: 'busy' });
      assert.equal(connectCalls, 1);

      // Actual graceful restart
      const res = await controller.gracefulRestartChromeCdp({
        probeCdpVersion: async () => {
          closeProbes += 1;
          return closeProbes < 2;
        },
        closeWaitTimeoutMs: 500,
        pollMs: 5,
      });
      assert.equal(res.restarted, true);
      assert.equal(res.restoredUrl, 'https://example.com/chat');
      assert.equal(connectCalls, 2);
      assert.equal(launchLowMemory, true);
      assert.equal(launchProfileDir, 'D:\\test-chrome-profile');
      assert.ok(events.includes('cdp:Browser.close'));
      assert.ok(events.includes('goto:https://example.com/chat'));
    } finally {
      await controller.close();
    }
  });
});
