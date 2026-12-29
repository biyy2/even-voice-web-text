import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from 'patchright';
import {
  BrowserController,
  isCdpDisconnectError,
  isFreshConversationVerified,
  PromptPageNotReadyError,
  PromptTimeoutError,
  type NewChatVerificationState,
} from '../src/browser.js';
import {
  DEFAULT_PROMPT_PRESUBMIT_TIMEOUT_MS,
  DEFAULT_PROMPT_REPLY_START_TIMEOUT_MS,
  loadConfig,
  parsePromptTimeoutMs,
  REPO_ROOT,
} from '../src/config.js';
import {
  DISPOSE_SNAPSHOT_FN,
  POLL_REPLY_FN,
  TAKE_SNAPSHOT_FN,
} from '../src/dom-hook.js';
import type { KeepAliveClock } from '../src/keepalive.js';
import { createLogger } from '../src/logger.js';
import type { SiteProfile } from '../src/profiles.js';
import { createBridgeServer, type BridgeServerHandle } from '../src/server.js';

const DUMMY_TOKEN = 'dummy-followup-test-token-012345';

function makeTestLogger() {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line));
  return { logger, lines };
}

function makeProfile(overrides: Partial<SiteProfile> = {}): SiteProfile {
  return {
    name: 'generic-test',
    displayName: 'Generic Test',
    urlPatterns: ['https://example.test/*'],
    frame: null,
    shadow: true,
    input: ['textarea'],
    submit: ['button[type="submit"]'],
    submitKey: 'Enter',
    submitWaitMs: 0,
    newChat: '#new-chat-btn',
    startUrl: null,
    response: ['.bot-reply'],
    ignore: ['button', '.sr-only'],
    auth: [],
    streamingIndicator: ['button[aria-label*="Stop" i]', '[aria-busy="true"]'],
    progressPatterns: [],
    completionSelectors: [],
    waitingSelectors: ['.waiting'],
    fallbackQuietMs: 200,
    quietMs: 120,
    timeoutMs: 5000,
    ...overrides,
  };
}

interface FakePageOptions {
  url?: string;
  title?: string;
  onEvaluate?: (fn: unknown, arg?: unknown) => Promise<unknown>;
  onGoto?: (url: string) => Promise<void>;
  onReload?: () => Promise<void>;
  onKeyPress?: (key: string) => Promise<void>;
}

function createFakePage(opts: FakePageOptions = {}) {
  let currentUrl = opts.url ?? 'https://example.test/chat/123';
  let closed = false;
  const listeners = new Map<string, Array<() => void>>();

  const frameObj = {
    url: () => currentUrl,
    isDetached: () => closed,
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (opts.onEvaluate) return opts.onEvaluate(fn, arg);
      return {};
    },
    $: async () => null,
  } as unknown as Frame;

  const pageObj = {
    url: () => currentUrl,
    isClosed: () => closed,
    title: async () => opts.title ?? 'Generic Chat',
    screenshot: async () => Buffer.from('fake-png'),
    goto: async (nextUrl: string) => {
      if (opts.onGoto) await opts.onGoto(nextUrl);
      currentUrl = nextUrl;
      return null;
    },
    reload: async () => {
      if (opts.onReload) await opts.onReload();
      return null;
    },
    waitForTimeout: async () => {},
    bringToFront: async () => {},
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (opts.onEvaluate) return opts.onEvaluate(fn, arg);
      return {};
    },
    mouse: { move: async () => {}, click: async () => {}, wheel: async () => {} },
    keyboard: {
      insertText: async () => {},
      press: async (key: string) => {
        if (opts.onKeyPress) await opts.onKeyPress(key);
      },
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
    setUrl: (u: string) => {
      currentUrl = u;
    },
  };
}

function createFakeBrowser(page: Page): Browser {
  const contextObj = {
    pages: () => [page],
    newPage: async () => page,
    close: async () => {},
    on: () => contextObj,
  } as unknown as BrowserContext;

  return {
    isConnected: () => true,
    contexts: () => [contextObj],
    newContext: async () => contextObj,
    close: async () => {},
    on: () => ({}),
  } as unknown as Browser;
}

async function launchHeadlessBrowser(): Promise<Browser> {
  const channels: Array<string | undefined> = ['chrome', 'msedge', undefined];
  let lastErr: unknown = null;
  for (const channel of channels) {
    try {
      return await chromium.launch({ headless: true, channel });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to launch headless browser: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

describe('Prompt pipeline timeout config', () => {
  it('parses PROMPT_PRESUBMIT_TIMEOUT_MS and PROMPT_REPLY_START_TIMEOUT_MS with clamping and defaults', () => {
    const prevPre = process.env.PROMPT_PRESUBMIT_TIMEOUT_MS;
    const prevStart = process.env.PROMPT_REPLY_START_TIMEOUT_MS;
    try {
      delete process.env.PROMPT_PRESUBMIT_TIMEOUT_MS;
      delete process.env.PROMPT_REPLY_START_TIMEOUT_MS;
      const defaults = loadConfig({ suppressPairingBanner: true, browserAutostart: false });
      assert.equal(defaults.promptPresubmitTimeoutMs, DEFAULT_PROMPT_PRESUBMIT_TIMEOUT_MS);
      assert.equal(defaults.promptReplyStartTimeoutMs, DEFAULT_PROMPT_REPLY_START_TIMEOUT_MS);

      process.env.PROMPT_PRESUBMIT_TIMEOUT_MS = '12345';
      process.env.PROMPT_REPLY_START_TIMEOUT_MS = '45678';
      const custom = loadConfig({ suppressPairingBanner: true, browserAutostart: false });
      assert.equal(custom.promptPresubmitTimeoutMs, 12345);
      assert.equal(custom.promptReplyStartTimeoutMs, 45678);

      assert.equal(parsePromptTimeoutMs('10', 25000), 100);
      assert.equal(parsePromptTimeoutMs('999999', 25000), 300000);
      assert.equal(parsePromptTimeoutMs('invalid', 25000), 25000);
    } finally {
      if (prevPre === undefined) delete process.env.PROMPT_PRESUBMIT_TIMEOUT_MS;
      else process.env.PROMPT_PRESUBMIT_TIMEOUT_MS = prevPre;
      if (prevStart === undefined) delete process.env.PROMPT_REPLY_START_TIMEOUT_MS;
      else process.env.PROMPT_REPLY_START_TIMEOUT_MS = prevStart;
    }
  });

  it('does not classify PromptTimeoutError or PromptPageNotReadyError as CDP disconnect errors', () => {
    assert.equal(isCdpDisconnectError(new PromptTimeoutError('presubmit', 'filling prompt input', 250)), false);
    assert.equal(isCdpDisconnectError(new PromptPageNotReadyError('no input')), false);
  });
});

describe('Fix A: bounded prompt pipeline timeouts (unit)', () => {
  it('fails within presubmit bound when frame.evaluate never resolves, releases busy, and recovers', async () => {
    let hang = true;
    const fake = createFakePage({
      onEvaluate: async (_fn, arg) => {
        if (hang) {
          return new Promise(() => {
            // intentionally never resolves
          });
        }
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('snapshotId' in a) return {};
        if ('genericSelectors' in a) return { ok: true };
        if ('responseSelectors' in a && !('snapshot' in a)) return { snapshotId: 's-ok' };
        if ('selectors' in a) return { ok: true };
        if ('snapshot' in a) {
          return {
            text: 'Recovered after hang',
            source: '.bot-reply',
            loading: false,
            progress: false,
            completionDetected: true,
            mutationSeq: 1,
            msSinceLastMutation: 300,
          };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
      promptPresubmitTimeoutMs: 250,
      promptReplyStartTimeoutMs: 600,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const t0 = Date.now();
      await assert.rejects(
        () => ctrl.sendPromptAndWait('hello', makeProfile({ timeoutMs: 8000 })),
        (err: unknown) => {
          assert.ok(err instanceof PromptTimeoutError);
          assert.equal(err.stage, 'presubmit');
          assert.equal(err.httpStatus, 504);
          assert.match(err.message, /Page not ready or login required/i);
          return true;
        },
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `expected presubmit timeout quickly, got ${elapsed}ms`);
      assert.equal(ctrl.hasAnyBusySession(), false, 'session.busy must be released after presubmit timeout');

      // Next request must succeed once page responds again.
      hang = false;
      const reply = await ctrl.sendPromptAndWait('retry', makeProfile({ quietMs: 100, fallbackQuietMs: 100 }));
      assert.equal(reply, 'Recovered after hang');
      assert.equal(ctrl.hasAnyBusySession(), false);
    } finally {
      await ctrl.close();
    }
  });

  it('fails within reply-start bound when reply never starts, releases busy, and allows next prompt', async () => {
    let returnReply = false;
    const fake = createFakePage({
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('snapshotId' in a) return {};
        if ('genericSelectors' in a) return { ok: true };
        if ('responseSelectors' in a && !('snapshot' in a)) return { snapshotId: 's1' };
        if ('selectors' in a) return { ok: true };
        if ('snapshot' in a) {
          return {
            text: returnReply ? 'Next prompt worked' : '',
            source: returnReply ? '.bot-reply' : 'none',
            loading: false,
            progress: false,
            completionDetected: false,
            mutationSeq: returnReply ? 2 : 0,
            msSinceLastMutation: returnReply ? 300 : null,
          };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
      promptPresubmitTimeoutMs: 2000,
      promptReplyStartTimeoutMs: 450,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const t0 = Date.now();
      await assert.rejects(
        () => ctrl.sendPromptAndWait('hello', makeProfile({ timeoutMs: 10_000 })),
        (err: unknown) => {
          assert.ok(err instanceof PromptTimeoutError);
          assert.equal(err.stage, 'reply_start');
          assert.equal(err.code, 'prompt_reply_start_timeout');
          assert.match(err.message, /Page not ready or login required/i);
          return true;
        },
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 350 && elapsed < 2000, `expected reply-start timeout near 450ms, got ${elapsed}ms`);
      assert.equal(ctrl.hasAnyBusySession(), false, 'session.busy must be released after reply-start timeout');

      returnReply = true;
      const reply = await ctrl.sendPromptAndWait('second', makeProfile({ quietMs: 100, fallbackQuietMs: 100 }));
      assert.equal(reply, 'Next prompt worked');
    } finally {
      await ctrl.close();
    }
  });

  it('continues past reply-start bound once loading/progress begins and completes under profile.timeoutMs', async () => {
    let pollCount = 0;
    const fake = createFakePage({
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('snapshotId' in a) return {};
        if ('genericSelectors' in a) return { ok: true };
        if ('responseSelectors' in a && !('snapshot' in a)) return { snapshotId: 's1' };
        if ('selectors' in a) return { ok: true };
        if ('snapshot' in a) {
          pollCount += 1;
          if (pollCount <= 3) {
            return {
              text: '',
              source: '.bot-reply',
              loading: true,
              progress: false,
              completionDetected: false,
              mutationSeq: pollCount,
              msSinceLastMutation: 50,
            };
          }
          return {
            text: 'Slow-start completed',
            source: '.bot-reply',
            loading: false,
            progress: false,
            completionDetected: true,
            mutationSeq: 4,
            msSinceLastMutation: 500,
          };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
      promptPresubmitTimeoutMs: 2000,
      promptReplyStartTimeoutMs: 400,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const reply = await ctrl.sendPromptAndWait(
        'slow',
        makeProfile({ quietMs: 100, fallbackQuietMs: 150, timeoutMs: 5000 }),
      );
      assert.equal(reply, 'Slow-start completed');
      assert.ok(pollCount >= 4);
    } finally {
      await ctrl.close();
    }
  });

  it('captures reply baseline immediately BEFORE submit (after INJECT_INPUT_FN)', async () => {
    const callOrder: string[] = [];
    const fake = createFakePage({
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('snapshotId' in a) {
          callOrder.push('dispose');
          return {};
        }
        if ('genericSelectors' in a) {
          callOrder.push('inject');
          return { ok: true };
        }
        if ('responseSelectors' in a && !('snapshot' in a)) {
          callOrder.push('snapshot');
          return { snapshotId: 's-order' };
        }
        if ('selectors' in a) {
          callOrder.push('submit');
          return { ok: true };
        }
        if ('snapshot' in a) {
          callOrder.push('poll');
          return {
            text: 'Ordered reply',
            source: '.bot-reply',
            loading: false,
            progress: false,
            completionDetected: true,
            mutationSeq: 1,
            msSinceLastMutation: 300,
          };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const reply = await ctrl.sendPromptAndWait(
        'check order',
        makeProfile({ quietMs: 100, fallbackQuietMs: 100 }),
      );
      assert.equal(reply, 'Ordered reply');
      assert.equal(callOrder[0], 'inject');
      assert.equal(callOrder[1], 'snapshot');
      assert.equal(callOrder[2], 'submit');
      assert.equal(callOrder[3], 'poll');
    } finally {
      await ctrl.close();
    }
  });
});

describe('Fix A: HTTP server error status, progress/SSE phase, busy release, and auth preservation', () => {
  let fixtureServer: http.Server;
  let fixtureUrl: string;
  let bridge: BridgeServerHandle;
  let tmpDir: string;

  before(async () => {
    const fixtureDir = path.join(REPO_ROOT, 'bridge', 'test', 'fixtures');
    fixtureServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/no-input') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><p>Loading shell without any input box</p></body></html>');
        return;
      }
      if (parsed.pathname === '/no-reply') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <div id="log" role="log" aria-live="polite"></div>
          <form id="f"><textarea id="in"></textarea><button type="submit">Send</button></form>
          <script>
            document.getElementById('f').addEventListener('submit', (e) => {
              e.preventDefault();
              document.getElementById('in').value = '';
            });
          </script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(path.join(fixtureDir, 'login.html'), 'utf8'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(fixtureDir, 'chat.html'), 'utf8'));
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fixtureServer.address();
    fixtureUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-followup-'));
    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: DUMMY_TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir: path.join(tmpDir, 'data'),
      headless: true,
      browserAutostart: true,
      sttAdapter: 'mock',
      mockSttText: 'Test voice',
      promptMode: 'detailed',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
      promptPresubmitTimeoutMs: 2000,
      promptReplyStartTimeoutMs: 900,
    });
    const fakeClock: KeepAliveClock = {
      now: () => 1_000_000,
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
    };
    bridge = await createBridgeServer(config, makeTestLogger().logger, { keepAliveClock: fakeClock });
  });

  after(async () => {
    await bridge?.close();
    fixtureServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => fixtureServer?.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(p: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${DUMMY_TOKEN}`);
    return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
  }

  it('returns 503 with clear error and phase=error (progress + SSE) on page without input, then releases busy', async () => {
    const nav = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/no-input` }),
    });
    assert.equal(nav.status, 200);

    const sseCtrl = new AbortController();
    const sseChunks: string[] = [];
    const sseRes = await fetch(`http://127.0.0.1:${bridge.port}/api/events?token=${DUMMY_TOKEN}`, {
      signal: sseCtrl.signal,
    });
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const ssePump = (async () => {
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      const res = await api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello' }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string; code: string };
      assert.equal(body.code, 'page_not_ready');
      assert.match(body.error, /Page not ready or login required/i);

      // Give SSE pump a moment to flush the error event.
      await new Promise((r) => setTimeout(r, 80));
      const sseText = sseChunks.join('');
      assert.match(sseText, /"phase":"error"/);

      const progress = (await (await api('/api/prompt/progress')).json()) as { phase: string; done: boolean };
      assert.equal(progress.phase, 'error');
      assert.equal(progress.done, true);

      const status = (await (await api('/api/status')).json()) as { phase: string };
      assert.equal(status.phase, 'error');
      assert.equal(bridge.browser.hasAnyBusySession(), false);
    } finally {
      sseCtrl.abort();
      await ssePump.catch(() => {});
    }
  });

  it('returns 504 within reply-start bound when submit never starts reply, then succeeds on chat page', async () => {
    await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/no-reply` }),
    });

    const t0 = Date.now();
    const res = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'No reply please' }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 504);
    assert.ok(elapsed < 4000, `expected reply-start timeout quickly, got ${elapsed}ms`);
    const body = (await res.json()) as { error: string; code: string; stage: string };
    assert.equal(body.code, 'prompt_reply_start_timeout');
    assert.equal(body.stage, 'reply_start');
    assert.match(body.error, /Page not ready or login required/i);

    const progress = (await (await api('/api/prompt/progress')).json()) as { phase: string; done: boolean };
    assert.equal(progress.phase, 'error');
    assert.equal(progress.done, true);
    assert.equal(bridge.browser.hasAnyBusySession(), false);

    // Next prompt on a normal chat page succeeds cleanly.
    await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    const okRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Works after timeout' }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { answer: string };
    assert.ok(okBody.answer.includes('Works after timeout'));
  });

  it('preserves auth_required response on login page', async () => {
    await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/login` }),
    });
    const res = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check login path' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { authRequired: boolean };
    assert.equal(body.authRequired, true);
  });
});

describe('Fix B: new-chat verification & fallback', () => {
  it('evaluates isFreshConversationVerified accurately for generic conversation transitions', () => {
    const withMessages: NewChatVerificationState = {
      url: 'https://example.test/c/abc',
      specificCount: 2,
      totalCount: 3,
      lastText: 'Old answer',
      textLength: 40,
      allTexts: ['First answer', 'Old answer'],
      inputFound: true,
      inputEmpty: false,
    };
    const cleared: NewChatVerificationState = {
      url: 'https://example.test/c/abc',
      specificCount: 0,
      totalCount: 0,
      lastText: '',
      textLength: 0,
      allTexts: [],
      inputFound: true,
      inputEmpty: true,
    };
    assert.equal(isFreshConversationVerified(withMessages, cleared), true);
    assert.equal(isFreshConversationVerified(withMessages, { ...withMessages }), false);
    assert.equal(
      isFreshConversationVerified(withMessages, {
        ...withMessages,
        specificCount: 1,
        lastText: 'New greeting',
        allTexts: ['New greeting'],
      }),
      true,
    );
    assert.equal(
      isFreshConversationVerified(withMessages, {
        ...withMessages,
        url: 'https://example.test/c/new-id',
        lastText: 'Welcome back',
        allTexts: ['Welcome back'],
      }),
      true,
    );
    assert.equal(
      isFreshConversationVerified(cleared, { ...cleared, inputEmpty: true }),
      true,
    );
  });

  it('falls back to profile.startUrl when new-chat click fails to reset conversation', async () => {
    let cleared = false;
    const gotoCalls: string[] = [];
    let reloadCalls = 0;

    const fake = createFakePage({
      url: 'https://example.test/c/existing',
      onGoto: async (u) => {
        gotoCalls.push(u);
        if (u === 'https://example.test/home') {
          cleared = true;
        }
      },
      onReload: async () => {
        reloadCalls += 1;
      },
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('genericInputSelectors' in a) {
          return cleared
            ? { specificCount: 0, totalCount: 0, lastText: '', textLength: 0, allTexts: [], inputFound: true, inputEmpty: true }
            : { specificCount: 2, totalCount: 2, lastText: 'Old answer', textLength: 20, allTexts: ['Old answer'], inputFound: true, inputEmpty: false };
        }
        if ('selectors' in a) {
          return { ok: true, selector: '#new-chat-btn' };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      newChatVerifyTimeoutMs: 300,
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const result = await ctrl.newChat(makeProfile({ startUrl: 'https://example.test/home' }));
      assert.equal(result.method, 'fallback-goto');
      assert.equal(result.verified, true);
      assert.deepEqual(gotoCalls, ['https://example.test/home']);
      assert.equal(reloadCalls, 0);
    } finally {
      await ctrl.close();
    }
  });

  it('falls back to page.reload when click fails to reset and no distinct startUrl exists', async () => {
    let cleared = false;
    let reloadCalls = 0;

    const fake = createFakePage({
      url: 'https://example.test/chat',
      onReload: async () => {
        reloadCalls += 1;
        cleared = true;
      },
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('genericInputSelectors' in a) {
          return cleared
            ? { specificCount: 0, totalCount: 0, lastText: '', textLength: 0, allTexts: [], inputFound: true, inputEmpty: true }
            : { specificCount: 1, totalCount: 1, lastText: 'Existing reply', textLength: 14, allTexts: ['Existing reply'], inputFound: true, inputEmpty: false };
        }
        if ('selectors' in a) {
          return { ok: true, selector: '#new-chat-btn' };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      newChatVerifyTimeoutMs: 300,
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const result = await ctrl.newChat(makeProfile({ startUrl: null }));
      assert.equal(result.method, 'fallback-reload');
      assert.equal(result.verified, true);
      assert.equal(reloadCalls, 1);
    } finally {
      await ctrl.close();
    }
  });

  it('verifies working new-chat click without reloading and keeps URL-based newChat', async () => {
    let cleared = false;
    let reloadCalls = 0;
    const gotoCalls: string[] = [];

    const fake = createFakePage({
      url: 'https://example.test/chat/old',
      onGoto: async (u) => {
        gotoCalls.push(u);
        cleared = true;
      },
      onReload: async () => {
        reloadCalls += 1;
      },
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('genericInputSelectors' in a) {
          return cleared
            ? { specificCount: 0, totalCount: 0, lastText: '', textLength: 0, allTexts: [], inputFound: true, inputEmpty: true }
            : { specificCount: 1, totalCount: 1, lastText: 'Old turn', textLength: 8, allTexts: ['Old turn'], inputFound: true, inputEmpty: false };
        }
        if ('selectors' in a) {
          cleared = true;
          return { ok: true, selector: '#new-chat-btn' };
        }
        return {};
      },
    });
    const config = loadConfig({
      browserMode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
      browserAutostart: false,
      suppressPairingBanner: true,
    });
    const { logger } = makeTestLogger();
    const ctrl = new BrowserController(config, logger, {
      newChatVerifyTimeoutMs: 300,
      deps: { connectOverCDP: async () => createFakeBrowser(fake.page) },
    });

    try {
      await ctrl.ensureStarted();
      const clickRes = await ctrl.newChat(makeProfile());
      assert.equal(clickRes.method, 'click');
      assert.equal(clickRes.verified, true);
      assert.equal(reloadCalls, 0);
      assert.equal(gotoCalls.length, 0);

      cleared = false;
      const urlRes = await ctrl.newChat(makeProfile({ newChat: 'https://example.test/new' }));
      assert.equal(urlRes.method, 'url');
      assert.equal(urlRes.verified, true);
      assert.deepEqual(gotoCalls, ['https://example.test/new']);
    } finally {
      await ctrl.close();
    }
  });
});

describe('Fix B: appended reply detection in existing conversation (headless DOM)', () => {
  let browser: Browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    await browser?.close();
  });

  it('detects new reply appended after existing messages', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <main id="thread">
          <div class="user-msg">First question</div>
          <div class="bot-reply">First answer from earlier turn</div>
        </main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.bot-reply'],
        ignoreSelectors: ['button', '.sr-only'],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: ['[aria-busy="true"]'],
      });

      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const u = document.createElement('div');
        u.className = 'user-msg';
        u.textContent = 'Second question';
        const b = document.createElement('div');
        b.className = 'bot-reply';
        b.textContent = 'Second answer appended cleanly';
        thread.append(u, b);
      });

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.bot-reply'],
        streamingSelectors: ['[aria-busy="true"]'],
        ignoreSelectors: ['button', '.sr-only'],
        useShadow: true,
        snapshot,
        promptText: 'Second question',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(polled.text, 'Second answer appended cleanly');
      assert.equal(polled.loading, false);
    } finally {
      await page.close();
    }
  });

  it('detects new reply inserted before a persistent trailing placeholder node', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <main id="thread">
          <div class="bot-reply">Old reply text</div>
          <div id="tail" class="bot-reply">Footer disclaimer</div>
        </main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.bot-reply'],
        ignoreSelectors: [],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: [],
      });

      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const tail = document.getElementById('tail')!;
        const b = document.createElement('div');
        b.className = 'bot-reply';
        b.textContent = 'Inserted brand-new reply';
        thread.insertBefore(b, tail);
      });

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.bot-reply'],
        streamingSelectors: [],
        ignoreSelectors: [],
        useShadow: true,
        snapshot,
        promptText: 'Question',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(polled.text, 'Inserted brand-new reply');
      assert.equal(polled.loading, false);
    } finally {
      await page.close();
    }
  });

  it('extracts newly appended text inside an existing shared container element', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <main id="thread">
          <div class="shared-log">
            <p>Earlier assistant answer</p>
          </div>
        </main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.shared-log'],
        ignoreSelectors: [],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: [],
      });

      await page.evaluate(() => {
        const log = document.querySelector('.shared-log')!;
        const q = document.createElement('p');
        q.textContent = 'Follow-up question';
        const a = document.createElement('p');
        a.textContent = 'New appended answer in shared container';
        log.append(q, a);
      });

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.shared-log'],
        streamingSelectors: [],
        ignoreSelectors: [],
        useShadow: true,
        snapshot,
        promptText: 'Follow-up question',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(polled.text, 'New appended answer in shared container');
    } finally {
      await page.close();
    }
  });

  it('does not stall loading=true on a pre-existing role="status" inside a shared reply root', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <main id="thread">
          <div class="shared-log">
            <div role="status" style="display:block;width:120px;height:20px;">Ready status</div>
            <p>Old message</p>
          </div>
        </main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.shared-log'],
        ignoreSelectors: [],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: [],
      });

      await page.evaluate(() => {
        const log = document.querySelector('.shared-log')!;
        const a = document.createElement('p');
        a.textContent = 'Completed answer with existing status node';
        log.append(a);
      });

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.shared-log'],
        streamingSelectors: [],
        ignoreSelectors: [],
        useShadow: true,
        snapshot,
        promptText: 'Question',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(polled.text, 'Completed answer with existing status node');
      assert.equal(polled.loading, false);
    } finally {
      await page.close();
    }
  });
});
