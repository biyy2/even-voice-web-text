import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Browser, BrowserContext, Frame, Page } from 'patchright';
import {
  BrowserController,
  isCdpDisconnectError,
  SessionNotFoundError,
  type BrowserControllerClock,
} from '../src/browser.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import type { SiteProfile } from '../src/profiles.js';

const CLOSED_TARGET_ERR = 'browserContext.newPage: Target page, context or browser has been closed';

interface FakePageOptions {
  url?: string;
  title?: string;
  closed?: boolean;
  onScreenshot?: () => Promise<Buffer>;
  onTitle?: () => Promise<string>;
  onGoto?: (url: string) => Promise<void>;
  onBringToFront?: () => Promise<void>;
  onClick?: (x: number, y: number) => Promise<void>;
  onEvaluate?: (fn: unknown, arg?: unknown) => Promise<unknown>;
  onWaitForTimeout?: (ms: number) => Promise<void>;
}

interface FakePageHandle {
  page: Page;
  setUrl(url: string): void;
  setClosed(closed: boolean): void;
  emit(event: string): void;
}

function createFakePage(opts: FakePageOptions = {}): FakePageHandle {
  let currentUrl = opts.url ?? 'about:blank';
  let closed = opts.closed ?? false;
  const listeners = new Map<string, Array<() => void>>();

  const frameObj = {
    url: () => currentUrl,
    isDetached: () => closed,
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (opts.onEvaluate) return opts.onEvaluate(fn, arg);
      return { ok: true, required: false, kind: null, fields: [], found: false };
    },
    $: async () => null,
  } as unknown as Frame;

  const pageObj = {
    url: () => currentUrl,
    isClosed: () => closed,
    title: async () => {
      if (opts.onTitle) return opts.onTitle();
      return opts.title ?? 'Fake Page';
    },
    screenshot: async () => {
      if (opts.onScreenshot) return opts.onScreenshot();
      return Buffer.from('fake-png');
    },
    goto: async (nextUrl: string) => {
      if (opts.onGoto) await opts.onGoto(nextUrl);
      currentUrl = nextUrl;
      return null;
    },
    waitForTimeout: async (ms: number) => {
      if (opts.onWaitForTimeout) await opts.onWaitForTimeout(ms);
    },
    bringToFront: async () => {
      if (opts.onBringToFront) await opts.onBringToFront();
    },
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (opts.onEvaluate) return opts.onEvaluate(fn, arg);
      return { editable: false, elementTag: 'body', inputType: '', width: 1280, height: 800 };
    },
    mouse: {
      move: async () => {},
      click: async (x: number, y: number) => {
        if (opts.onClick) await opts.onClick(x, y);
      },
      wheel: async () => {},
    },
    keyboard: {
      insertText: async () => {},
      press: async () => {},
    },
    mainFrame: () => frameObj,
    frames: () => [frameObj],
    close: async () => {
      closed = true;
      for (const cb of listeners.get('close') ?? []) cb();
    },
    on: (event: string, cb: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return pageObj;
    },
  } as unknown as Page;

  return {
    page: pageObj,
    setUrl(url: string) {
      currentUrl = url;
    },
    setClosed(next: boolean) {
      closed = next;
    },
    emit(event: string) {
      for (const cb of listeners.get(event) ?? []) cb();
    },
  };
}

interface FakeBrowserOptions {
  pages?: FakePageHandle[];
  connected?: boolean;
  onNewPage?: () => Promise<Page>;
  onCdpVersion?: () => Promise<unknown>;
  hasCdpSession?: boolean;
}

interface FakeBrowserHandle {
  browser: Browser;
  context: BrowserContext;
  setConnected(connected: boolean): void;
  emitDisconnected(): void;
  emitContextClose(): void;
  getCloseCalls(): number;
}

function createFakeBrowser(opts: FakeBrowserOptions = {}): FakeBrowserHandle {
  let connected = opts.connected ?? true;
  let closeCalls = 0;
  const pageHandles: FakePageHandle[] = [...(opts.pages ?? [])];
  const browserListeners = new Map<string, Array<() => void>>();
  const contextListeners = new Map<string, Array<() => void>>();

  const contextObj = {
    pages: () => pageHandles.map((h) => h.page),
    newPage: async () => {
      if (opts.onNewPage) return opts.onNewPage();
      const created = createFakePage({ url: 'about:blank' });
      pageHandles.push(created);
      return created.page;
    },
    close: async () => {
      for (const cb of contextListeners.get('close') ?? []) cb();
    },
    on: (event: string, cb: () => void) => {
      const list = contextListeners.get(event) ?? [];
      list.push(cb);
      contextListeners.set(event, list);
      return contextObj;
    },
  } as unknown as BrowserContext;

  const browserObj: Record<string, unknown> = {
    isConnected: () => connected,
    contexts: () => [contextObj],
    newContext: async () => contextObj,
    close: async () => {
      closeCalls += 1;
      connected = false;
      for (const cb of browserListeners.get('disconnected') ?? []) cb();
    },
    on: (event: string, cb: () => void) => {
      const list = browserListeners.get(event) ?? [];
      list.push(cb);
      browserListeners.set(event, list);
      return browserObj;
    },
  };

  if (opts.hasCdpSession !== false) {
    browserObj.newBrowserCDPSession = async () => ({
      send: async (method: string) => {
        if (method === 'Browser.getVersion' && opts.onCdpVersion) {
          return opts.onCdpVersion();
        }
        return { product: 'FakeChrome/1.0' };
      },
      detach: async () => {},
    });
  }

  return {
    browser: browserObj as unknown as Browser,
    context: contextObj,
    setConnected(next: boolean) {
      connected = next;
    },
    emitDisconnected() {
      for (const cb of browserListeners.get('disconnected') ?? []) cb();
    },
    emitContextClose() {
      for (const cb of contextListeners.get('close') ?? []) cb();
    },
    getCloseCalls: () => closeCalls,
  };
}

interface FakeClockHandle {
  clock: BrowserControllerClock;
  advance(ms: number): void;
  tick(): void;
  activeTimers(): number;
}

function createFakeClock(initialMs = 1_000_000): FakeClockHandle {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, () => void>();
  return {
    clock: {
      now: () => nowMs,
      setInterval: (fn) => {
        const id = nextId++;
        timers.set(id, fn);
        return id as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: (handle) => {
        timers.delete(handle as unknown as number);
      },
    },
    advance(ms: number) {
      nowMs += ms;
    },
    tick() {
      for (const fn of [...timers.values()]) {
        fn();
      }
    },
    activeTimers: () => timers.size,
  };
}

function makeCdpConfig(mode: 'cdp' | 'chrome-cdp' = 'cdp') {
  return loadConfig({
    browserMode: mode,
    cdpUrl: 'http://127.0.0.1:9222',
    browserAutostart: false,
    suppressPairingBanner: true,
  });
}

function makeTestLogger() {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line));
  return { logger, lines };
}

function makeProfile(): SiteProfile {
  return {
    name: 'test-site',
    displayName: 'Test Site',
    urlPatterns: ['https://example.com/*'],
    input: ['textarea'],
    submit: ['button[type="submit"]'],
    submitKey: 'Enter',
    response: ['.reply'],
    ignore: [],
    auth: [],
    streamingIndicator: [],
    progressPatterns: [],
    completionSelectors: ['.done'],
    waitingSelectors: [],
    fallbackQuietMs: 100,
    quietMs: 50,
    timeoutMs: 2000,
    shadow: false,
  };
}

describe('Chrome CDP auto-reconnection', () => {
  it('classifies CDP disconnect errors and ignores non-connection errors', () => {
    assert.equal(isCdpDisconnectError(new Error(CLOSED_TARGET_ERR)), true);
    assert.equal(isCdpDisconnectError(new Error('Browser has been closed')), true);
    assert.equal(isCdpDisconnectError(new Error('Target closed')), true);
    assert.equal(isCdpDisconnectError(new Error('Connection closed')), true);
    assert.equal(isCdpDisconnectError(new Error('Client has been disconnected')), true);
    assert.equal(isCdpDisconnectError(new Error('WebSocket error: closed unexpectedly')), true);
    assert.equal(isCdpDisconnectError(new Error('CDP session closed')), true);
    assert.equal(isCdpDisconnectError(new Error('Protocol error (Page.captureScreenshot): Session closed')), true);

    assert.equal(isCdpDisconnectError(new Error('Navigation timeout of 45000ms exceeded')), false);
    assert.equal(isCdpDisconnectError(new Error('net::ERR_CONNECTION_REFUSED')), false);
    assert.equal(isCdpDisconnectError(new SessionNotFoundError('s-99')), false);
    assert.equal(isCdpDisconnectError(new Error('Could not find prompt input on page')), false);
    assert.equal(isCdpDisconnectError(''), false);
  });

  it('clears stale state on browser disconnected event and reconnects with tab re-adoption', async () => {
    const page1 = createFakePage({ url: 'https://example.com/chat', title: 'Chat 1' });
    const page2 = createFakePage({ url: 'https://example.com/chat', title: 'Chat 1 (reconnected)' });
    const b1 = createFakeBrowser({ pages: [page1] });
    const b2 = createFakeBrowser({ pages: [page2] });
    let connectCalls = 0;

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);
      assert.equal(controller.isRunning(), true);
      const beforeSessions = await controller.listSessions();
      assert.equal(beforeSessions.length, 1);
      assert.equal(beforeSessions[0]!.url, 'https://example.com/chat');

      // Simulate unexpected disconnect event from Chrome CDP transport
      b1.emitDisconnected();
      assert.equal(controller.isRunning(), false);

      // Next operation should reconnect automatically and re-adopt existing tab
      const afterSessions = await controller.listSessions();
      assert.equal(connectCalls, 2);
      assert.equal(afterSessions.length, 1);
      assert.equal(afterSessions[0]!.url, 'https://example.com/chat');
      assert.equal(afterSessions[0]!.title, 'Chat 1 (reconnected)');

      const png = await controller.screenshotPng();
      assert.equal(png.toString('utf8'), 'fake-png');
    } finally {
      await controller.close();
    }
  });

  it('clears stale state on context close event and reconnects on next call', async () => {
    const p1 = createFakePage({ url: 'https://example.org/app', title: 'App' });
    const p2 = createFakePage({ url: 'https://example.org/app', title: 'App Restored' });
    const b1 = createFakeBrowser({ pages: [p1] });
    const b2 = createFakeBrowser({ pages: [p2] });
    let connectCalls = 0;

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);

      b1.emitContextClose();
      assert.equal(controller.isRunning(), false);

      const png = await controller.screenshotPng();
      assert.equal(connectCalls, 2);
      assert.equal(png.toString('utf8'), 'fake-png');
      const info = await controller.getPageInfo();
      assert.equal(info.title, 'App Restored');
    } finally {
      await controller.close();
    }
  });

  it('recovers from closed-target errors and succeeds on retry across operations', async () => {
    const brokenPage = createFakePage({
      url: 'https://example.com/stale',
      onScreenshot: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
      onGoto: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
      onClick: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
      onEvaluate: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
    });
    const healthyPage = createFakePage({
      url: 'https://example.com/fresh',
      title: 'Fresh',
      onScreenshot: async () => Buffer.from('recovered-png'),
    });
    const b1 = createFakeBrowser({ pages: [brokenPage] });
    const b2 = createFakeBrowser({ pages: [healthyPage] });
    let connectCalls = 0;

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      const png = await controller.screenshotPng();
      assert.equal(connectCalls, 2);
      assert.equal(png.toString('utf8'), 'recovered-png');

      // Also verify navigate recovers when a half-open tab throws closed-target error
      const b3 = createFakeBrowser({
        pages: [createFakePage({ url: 'https://example.com/nav-ok', title: 'Nav OK' })],
      });
      const b2Break = createFakeBrowser({
        pages: [
          createFakePage({
            url: 'https://example.com/nav-stale',
            onGoto: async () => {
              throw new Error(CLOSED_TARGET_ERR);
            },
          }),
        ],
      });
      const ctrl2 = new BrowserController(makeCdpConfig('cdp'), logger, {
        deps: {
          connectOverCDP: async () => {
            const idx = connectCalls++;
            return idx === 2 ? b2Break.browser : b3.browser;
          },
        },
      });
      try {
        await ctrl2.ensureStarted();
        const nav = await ctrl2.navigate('https://example.com/nav-ok');
        assert.equal(nav.url, 'https://example.com/nav-ok');
      } finally {
        await ctrl2.close();
      }
    } finally {
      await controller.close();
    }
  });

  it('recovers from closed-target error during remoteClick and pre-submit sendPromptAndWait', async () => {
    let connectCalls = 0;
    const b1 = createFakeBrowser({
      pages: [
        createFakePage({
          url: 'https://example.com/chat',
          onClick: async () => {
            throw new Error(CLOSED_TARGET_ERR);
          },
          onEvaluate: async () => {
            throw new Error(CLOSED_TARGET_ERR);
          },
        }),
      ],
    });
    const b2 = createFakeBrowser({
      pages: [
        createFakePage({
          url: 'https://example.com/chat',
          title: 'Recovered Chat',
          onEvaluate: async (_fn, arg) => {
            const a = (arg ?? {}) as Record<string, unknown>;
            if ('responseSelectors' in a) {
              return { snapshotId: 'snap-1' };
            }
            if ('genericSelectors' in a) {
              return { ok: true };
            }
            return { ok: true, editable: true, elementTag: 'textarea', inputType: '' };
          },
        }),
      ],
    });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      const clickRes = await controller.remoteClick(100, 100);
      assert.equal(clickRes.ok, true);
      assert.equal(connectCalls, 2);
    } finally {
      await controller.close();
    }

    // Separate check for sendPromptAndWait throwing before submit -> retries once
    let promptConnects = 0;
    const pBad = createFakePage({
      url: 'https://example.com/chat',
      onEvaluate: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
    });
    const pGood = createFakePage({
      url: 'https://example.com/chat',
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('snapshotId' in a) return {}; // DISPOSE_SNAPSHOT_FN
        if ('genericSelectors' in a) return { ok: true }; // INJECT_INPUT_FN
        if ('responseSelectors' in a && !('snapshot' in a)) return { snapshotId: 's1' }; // TAKE_SNAPSHOT_FN
        if ('selectors' in a) return { ok: true }; // CLICK_SUBMIT_FN
        if ('snapshot' in a) {
          return {
            text: 'Recovered reply',
            source: 'response',
            loading: false,
            progress: false,
            completionDetected: true,
            mutationSeq: 1,
            msSinceLastMutation: 200,
          };
        }
        return {};
      },
    });
    const pb1 = createFakeBrowser({ pages: [pBad] });
    const pb2 = createFakeBrowser({ pages: [pGood] });
    const ctrlPrompt = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          promptConnects += 1;
          return promptConnects === 1 ? pb1.browser : pb2.browser;
        },
      },
    });
    try {
      await ctrlPrompt.ensureStarted();
      const reply = await ctrlPrompt.sendPromptAndWait('hi', makeProfile());
      assert.equal(reply, 'Recovered reply');
      assert.equal(promptConnects, 2);
    } finally {
      await ctrlPrompt.close();
    }
  });

  it('retries at most once when retry also fails with closed-target error', async () => {
    let connectCalls = 0;
    const makeBrokenBrowser = () =>
      createFakeBrowser({
        pages: [
          createFakePage({
            url: 'https://example.com/always-broken',
            onScreenshot: async () => {
              throw new Error(CLOSED_TARGET_ERR);
            },
          }),
        ],
      });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return makeBrokenBrowser().browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);
      await assert.rejects(() => controller.screenshotPng(), /Target page, context or browser has been closed/);
      assert.equal(connectCalls, 2);
    } finally {
      await controller.close();
    }
  });

  it('shares a single reconnect attempt across concurrent failing calls', async () => {
    let connectCalls = 0;
    let releaseReconnect: (() => void) | null = null;

    const brokenPage = createFakePage({
      url: 'https://example.com/concurrent',
      onScreenshot: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
      onTitle: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
      onGoto: async () => {
        throw new Error(CLOSED_TARGET_ERR);
      },
    });
    const healthyPage = createFakePage({
      url: 'https://example.com/concurrent',
      title: 'Healthy Concurrent',
      onScreenshot: async () => Buffer.from('ok-concurrent'),
    });
    const b1 = createFakeBrowser({ pages: [brokenPage] });
    const b2 = createFakeBrowser({ pages: [healthyPage] });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          if (connectCalls === 1) return b1.browser;
          await new Promise<void>((resolve) => {
            releaseReconnect = resolve;
            setTimeout(resolve, 25);
          });
          return b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);

      const [png, sessions, nav] = await Promise.all([
        controller.screenshotPng(),
        controller.listSessions(),
        controller.navigate('https://example.com/concurrent'),
      ]);

      assert.equal(connectCalls, 2, 'concurrent calls must share one reconnect');
      assert.equal(png.toString('utf8'), 'ok-concurrent');
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]!.title, 'Healthy Concurrent');
      assert.equal(nav.title, 'Healthy Concurrent');
      assert.ok(releaseReconnect !== null);
    } finally {
      await controller.close();
    }
  });

  it('does not retry non-connection errors', async () => {
    let connectCalls = 0;
    let screenshotCalls = 0;
    const p1 = createFakePage({
      url: 'https://example.com/timeout',
      onScreenshot: async () => {
        screenshotCalls += 1;
        throw new Error('Timeout 8000ms exceeded');
      },
    });
    const b1 = createFakeBrowser({ pages: [p1] });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return b1.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      await assert.rejects(() => controller.screenshotPng(), /Timeout 8000ms exceeded/);
      assert.equal(screenshotCalls, 1);
      assert.equal(connectCalls, 1);
    } finally {
      await controller.close();
    }
  });

  it('ignores disconnected and close events from old/replaced browser instances', async () => {
    let connectCalls = 0;
    const p1 = createFakePage({ url: 'https://example.com/old' });
    const p2 = createFakePage({ url: 'https://example.com/new', title: 'New Connection' });
    const b1 = createFakeBrowser({ pages: [p1] });
    const b2 = createFakeBrowser({ pages: [p2] });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);

      // Force reconnect by triggering disconnect on b1
      b1.emitDisconnected();
      const sessions = await controller.listSessions();
      assert.equal(connectCalls, 2);
      assert.equal(sessions[0]!.title, 'New Connection');

      // Late events from stale b1/context must NOT invalidate b2
      b1.emitDisconnected();
      b1.emitContextClose();
      assert.equal(controller.isRunning(), true);

      const sessionsAfter = await controller.listSessions();
      assert.equal(connectCalls, 2);
      assert.equal(sessionsAfter[0]!.title, 'New Connection');
    } finally {
      await controller.close();
    }
  });

  it('detects sleep/wake wall-clock jump, skips reconnect if alive, and reconnects if dead', async () => {
    const fakeClock = createFakeClock(1_000_000);
    let connectCalls = 0;
    let versionCalls = 0;
    let shouldFailProbe = false;

    const p1 = createFakePage({ url: 'https://example.com/sleep', title: 'Before Sleep' });
    const p2 = createFakePage({ url: 'https://example.com/sleep', title: 'After Sleep' });
    const b1 = createFakeBrowser({
      pages: [p1],
      onCdpVersion: async () => {
        versionCalls += 1;
        if (shouldFailProbe) {
          throw new Error('CDP session closed');
        }
        return { product: 'FakeChrome/1.0' };
      },
    });
    const b2 = createFakeBrowser({ pages: [p2] });

    const { logger, lines } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      wakeCheckIntervalMs: 5_000,
      wakeJumpThresholdMs: 15_000,
      deps: {
        clock: fakeClock.clock,
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(connectCalls, 1);
      assert.equal(fakeClock.activeTimers(), 1);

      // Normal tick: no liveness probe, no reconnect
      fakeClock.advance(5_000);
      fakeClock.tick();
      await controller.listSessions();
      assert.equal(versionCalls, 0);
      assert.equal(connectCalls, 1);

      // Sleep/wake jump while CDP is still healthy: probes once, does NOT reconnect
      fakeClock.advance(60_000);
      fakeClock.tick();
      await controller.listSessions();
      assert.equal(versionCalls, 1);
      assert.equal(connectCalls, 1);

      // Sleep/wake jump while CDP is dead: probes once, then reconnects
      shouldFailProbe = true;
      fakeClock.advance(60_000);
      fakeClock.tick();
      const afterWake = await controller.listSessions();
      assert.equal(versionCalls, 2);
      assert.equal(connectCalls, 2);
      assert.equal(afterWake[0]!.title, 'After Sleep');
    } finally {
      await controller.close();
    }

    assert.equal(fakeClock.activeTimers(), 0, 'close() must clear wake monitor timer');
    assert.equal(
      lines.some((l) => l.includes('CDP connection lost')),
      false,
      'close() must not emit spurious disconnect warning',
    );
  });

  it('remaps stale pre-disconnect sessionId to re-adopted tab while rejecting unknown IDs', async () => {
    let connectCalls = 0;
    const p1 = createFakePage({ url: 'https://example.com/workspace', title: 'Workspace' });
    const p2 = createFakePage({ url: 'https://example.com/workspace', title: 'Workspace Reconnected' });
    const b1 = createFakeBrowser({ pages: [p1] });
    const b2 = createFakeBrowser({ pages: [p2] });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('cdp'), logger, {
      deps: {
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      const initial = await controller.listSessions();
      const oldSessionId = initial[0]!.sessionId;

      b1.emitDisconnected();

      // Calling with oldSessionId should reconnect and remap to the re-adopted tab
      const info = await controller.getPageInfo(oldSessionId);
      assert.equal(connectCalls, 2);
      assert.equal(info.title, 'Workspace Reconnected');
      assert.equal(info.url, 'https://example.com/workspace');

      // Genuinely unknown session ID must still throw SessionNotFoundError
      await assert.rejects(() => controller.getPageInfo('s-does-not-exist'), SessionNotFoundError);
    } finally {
      await controller.close();
    }
  });

  it('calls ensureNormalChromeCdp on reconnect in chrome-cdp mode', async () => {
    let connectCalls = 0;
    let ensureCalls = 0;
    const p1 = createFakePage({ url: 'https://example.com/home', title: 'Home 1' });
    const p2 = createFakePage({ url: 'https://example.com/home', title: 'Home 2' });
    const b1 = createFakeBrowser({ pages: [p1] });
    const b2 = createFakeBrowser({ pages: [p2] });

    const { logger } = makeTestLogger();
    const controller = new BrowserController(makeCdpConfig('chrome-cdp'), logger, {
      deps: {
        ensureNormalChromeCdp: async () => {
          ensureCalls += 1;
          return { reusedExisting: true, spawned: false };
        },
        connectOverCDP: async () => {
          connectCalls += 1;
          return connectCalls === 1 ? b1.browser : b2.browser;
        },
      },
    });

    try {
      await controller.ensureStarted();
      assert.equal(ensureCalls, 1);
      assert.equal(connectCalls, 1);

      b1.emitDisconnected();
      const sessions = await controller.listSessions();
      assert.equal(ensureCalls, 2);
      assert.equal(connectCalls, 2);
      assert.equal(sessions[0]!.title, 'Home 2');
    } finally {
      await controller.close();
    }
  });
});
