import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from 'patchright';
import {
  BrowserController,
  PromptCancelledError,
} from '../src/browser.js';
import {
  DEFAULT_PROMPT_CLIENT_IDLE_ABORT_MS,
  DEFAULT_STT_TIMEOUT_MS,
  loadConfig,
  parsePromptClientIdleAbortMs,
  parseSttTimeoutMs,
} from '../src/config.js';
import {
  CLICK_SUBMIT_FN,
  INJECT_INPUT_FN,
} from '../src/dom-hook.js';
import type { KeepAliveClock } from '../src/keepalive.js';
import { createLogger } from '../src/logger.js';
import type { SiteProfile } from '../src/profiles.js';
import { createBridgeServer, type BridgeServerHandle } from '../src/server.js';
import {
  CLOUD_STT_TIMEOUT_MS,
  GeminiSttAdapter,
  GroqSttAdapter,
  OpenAiSttAdapter,
  SttNoResponseError,
} from '../src/stt.js';
import { pcm16ToWav } from '../src/wav.js';

const DUMMY_TOKEN = 'dummy-followup2-test-token-012345';
const DUMMY_CLOUD_KEY = 'TEST_FAKE_CLOUD_KEY_98765';

function makeTestLogger() {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line));
  return { logger, lines };
}

function makeFakeClock(): KeepAliveClock {
  return {
    now: () => 1_000_000,
    setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
  };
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

function makeGenericProfile(overrides: Partial<SiteProfile> = {}): SiteProfile {
  return {
    name: 'generic-webcomponent',
    displayName: 'Generic Web Component',
    urlPatterns: ['http://127.0.0.1*'],
    frame: null,
    shadow: true,
    input: ['custom-chat-textarea#composer', 'textarea'],
    submit: ['#send-div', 'button[type="submit"]'],
    submitKey: 'Enter',
    submitWaitMs: 0,
    newChat: '#new-thread-btn',
    startUrl: null,
    response: ['.bot-reply'],
    ignore: ['button', '.sr-only'],
    auth: [],
    streamingIndicator: ['[aria-busy="true"]'],
    progressPatterns: [],
    completionSelectors: [],
    waitingSelectors: ['.waiting'],
    fallbackQuietMs: 180,
    quietMs: 120,
    timeoutMs: 8000,
    ...overrides,
  };
}

function createFakePage(opts: {
  url?: string;
  onEvaluate?: (fn: unknown, arg?: unknown) => Promise<unknown>;
  onKeyPress?: (key: string) => Promise<void>;
}) {
  let currentUrl = opts.url ?? 'https://example.test/chat';
  let closed = false;
  const listeners = new Map<string, Array<() => void>>();

  const frameObj = {
    url: () => currentUrl,
    name: () => '',
    isDetached: () => closed,
    evaluate: async (fn: unknown, arg?: unknown) => (opts.onEvaluate ? opts.onEvaluate(fn, arg) : {}),
    $: async () => null,
  } as unknown as Frame;

  const pageObj = {
    url: () => currentUrl,
    isClosed: () => closed,
    title: async () => 'Fake Chat',
    screenshot: async () => Buffer.from('fake-png'),
    goto: async (nextUrl: string) => {
      currentUrl = nextUrl;
      return null;
    },
    reload: async () => null,
    waitForTimeout: async () => {},
    bringToFront: async () => {},
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: async (fn: unknown, arg?: unknown) => (opts.onEvaluate ? opts.onEvaluate(fn, arg) : {}),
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

  const contextObj = {
    pages: () => [pageObj],
    newPage: async () => pageObj,
    close: async () => {},
    on: () => contextObj,
  } as unknown as BrowserContext;

  const browserObj = {
    isConnected: () => true,
    contexts: () => [contextObj],
    newContext: async () => contextObj,
    close: async () => {},
    on: () => browserObj,
  } as unknown as Browser;

  return { page: pageObj, browser: browserObj };
}

describe('Follow-up 2 config defaults & parsers', () => {
  it('parses STT_TIMEOUT_MS and PROMPT_CLIENT_IDLE_ABORT_MS with defaults and clamping', () => {
    const prevStt = process.env.STT_TIMEOUT_MS;
    const prevIdle = process.env.PROMPT_CLIENT_IDLE_ABORT_MS;
    try {
      delete process.env.STT_TIMEOUT_MS;
      delete process.env.PROMPT_CLIENT_IDLE_ABORT_MS;
      const defaults = loadConfig({ suppressPairingBanner: true, browserAutostart: false });
      assert.equal(CLOUD_STT_TIMEOUT_MS, 20_000);
      assert.equal(defaults.sttTimeoutMs, DEFAULT_STT_TIMEOUT_MS);
      assert.equal(defaults.promptClientIdleAbortMs, DEFAULT_PROMPT_CLIENT_IDLE_ABORT_MS);

      process.env.STT_TIMEOUT_MS = '12000';
      process.env.PROMPT_CLIENT_IDLE_ABORT_MS = '9000';
      const custom = loadConfig({ suppressPairingBanner: true, browserAutostart: false });
      assert.equal(custom.sttTimeoutMs, 12000);
      assert.equal(custom.promptClientIdleAbortMs, 9000);

      assert.equal(parseSttTimeoutMs('10', 20000), 500);
      assert.equal(parseSttTimeoutMs('999999', 20000), 120000);
      assert.equal(parseSttTimeoutMs('bad', 20000), 20000);
      assert.equal(parsePromptClientIdleAbortMs('10', 15000), 200);
      assert.equal(parsePromptClientIdleAbortMs('999999', 15000), 300000);
      assert.equal(parsePromptClientIdleAbortMs('bad', 15000), 15000);
    } finally {
      if (prevStt === undefined) delete process.env.STT_TIMEOUT_MS;
      else process.env.STT_TIMEOUT_MS = prevStt;
      if (prevIdle === undefined) delete process.env.PROMPT_CLIENT_IDLE_ABORT_MS;
      else process.env.PROMPT_CLIENT_IDLE_ABORT_MS = prevIdle;
    }
  });
});

describe('Task 1: shadow DOM custom-element input fill, DIV submit, and existing conversation append', () => {
  let browser: Browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    await browser?.close();
  });

  function buildCustomElementPageHtml(opts?: { ignoreDivClick?: boolean; respondOnEnter?: boolean }): string {
    const ignoreDivClick = Boolean(opts?.ignoreDivClick);
    const respondOnEnter = Boolean(opts?.respondOnEnter);
    return `<!doctype html><html><body>
      <div id="thread">
        <div class="user-message">Earlier question</div>
        <div class="bot-reply">Earlier assistant answer</div>
      </div>
      <div class="composer-bar">
        <custom-chat-textarea id="composer">light-fallback</custom-chat-textarea>
        <div id="send-div" role="button" class="send-btn send-btn-disabled" style="display:inline-block;width:36px;height:36px;">Send</div>
      </div>
      <script>
        class CustomChatTextarea extends HTMLElement {
          constructor() {
            super();
            const sr = this.attachShadow({ mode: 'open' });
            const ta = document.createElement('textarea');
            ta.className = 'inner-textarea';
            ta.style.width = '300px';
            ta.style.height = '40px';
            ta.style.display = 'block';
            sr.appendChild(ta);
          }
        }
        customElements.define('custom-chat-textarea', CustomChatTextarea);

        const composer = document.getElementById('composer');
        const innerTa = composer.shadowRoot.querySelector('textarea');
        const sendDiv = document.getElementById('send-div');
        const thread = document.getElementById('thread');
        document.body.dataset.inputCount = '0';
        document.body.dataset.pointerDownCount = '0';
        document.body.dataset.clickCount = '0';
        document.body.dataset.enterCount = '0';
        const inc = (k) => { document.body.dataset[k] = String((Number(document.body.dataset[k]) || 0) + 1); };

        function appendTurn(text) {
          const u = document.createElement('div');
          u.className = 'user-message';
          u.textContent = text;
          const b = document.createElement('div');
          b.className = 'bot-reply';
          b.textContent = 'Reply to: ' + text;
          thread.append(u, b);
          innerTa.value = '';
          sendDiv.classList.add('send-btn-disabled');
        }

        innerTa.addEventListener('input', () => {
          inc('inputCount');
          if (innerTa.value.trim().length > 0) {
            sendDiv.classList.remove('send-btn-disabled');
          } else {
            sendDiv.classList.add('send-btn-disabled');
          }
        });
        innerTa.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            inc('enterCount');
            if (${respondOnEnter} && innerTa.value.trim()) {
              appendTurn(innerTa.value.trim());
            }
          }
        });
        sendDiv.addEventListener('pointerdown', () => {
          inc('pointerDownCount');
        });
        sendDiv.addEventListener('click', () => {
          inc('clickCount');
          if (!${ignoreDivClick} && !sendDiv.classList.contains('send-btn-disabled') && innerTa.value.trim()) {
            appendTurn(innerTa.value.trim());
          }
        });
      </script>
    </body></html>`;
  }

  it('fills shadow-DOM inner textarea (not light DOM), enables DIV submit, dispatches composed events, and appends reply', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(buildCustomElementPageHtml());
      const promptText = 'Follow-up in existing thread';
      const injectRes = await page.evaluate(INJECT_INPUT_FN, {
        selectors: ['custom-chat-textarea#composer'],
        genericSelectors: ['textarea'],
        text: promptText,
        useShadow: true,
      });

      assert.equal(injectRes.ok, true);
      assert.equal(injectRes.selector, 'custom-chat-textarea#composer');
      assert.equal(injectRes.matchedTag, 'custom-chat-textarea');
      assert.equal(injectRes.innerTag, 'textarea');
      assert.equal(injectRes.mode, 'shadow-textarea');
      assert.equal(injectRes.valueLength, promptText.length);
      assert.equal(injectRes.valueMatches, true);

      const domAfterFill = await page.evaluate(() => {
        const host = document.getElementById('composer')!;
        const inner = host.shadowRoot!.querySelector('textarea')!;
        const sendDiv = document.getElementById('send-div')!;
        return {
          lightText: host.textContent,
          innerValue: inner.value,
          sendDisabled: sendDiv.classList.contains('send-btn-disabled'),
          events: {
            inputCount: Number(document.body.dataset.inputCount || 0),
            pointerDownCount: Number(document.body.dataset.pointerDownCount || 0),
            clickCount: Number(document.body.dataset.clickCount || 0),
            enterCount: Number(document.body.dataset.enterCount || 0),
          },
        };
      });
      assert.equal(domAfterFill.lightText, 'light-fallback', 'must not overwrite host light DOM');
      assert.equal(domAfterFill.innerValue, promptText);
      assert.equal(domAfterFill.sendDisabled, false, 'input event must enable submit DIV');
      assert.ok(domAfterFill.events.inputCount >= 1);

      const submitRes = await page.evaluate(CLICK_SUBMIT_FN, {
        selectors: ['#send-div'],
        useShadow: true,
      });
      assert.equal(submitRes.ok, true);
      assert.equal(submitRes.matchedTag, 'div');
      assert.equal(submitRes.method, 'composed-click');

      const afterSubmit = await page.evaluate(() => ({
        userCount: document.querySelectorAll('.user-message').length,
        botCount: document.querySelectorAll('.bot-reply').length,
        lastBot: Array.from(document.querySelectorAll('.bot-reply')).at(-1)?.textContent ?? '',
        events: {
          inputCount: Number(document.body.dataset.inputCount || 0),
          pointerDownCount: Number(document.body.dataset.pointerDownCount || 0),
          clickCount: Number(document.body.dataset.clickCount || 0),
          enterCount: Number(document.body.dataset.enterCount || 0),
        },
      }));
      assert.equal(afterSubmit.userCount, 2);
      assert.equal(afterSubmit.botCount, 2);
      assert.equal(afterSubmit.lastBot, 'Reply to: Follow-up in existing thread');
      assert.ok(afterSubmit.events.pointerDownCount >= 1);
      assert.ok(afterSubmit.events.clickCount >= 1);
    } finally {
      await page.close();
    }
  });

  it('sendPromptAndWait appends to existing conversation, logs step diagnostics without prompt text, and falls back to inner-textarea Enter if DIV click is inert', async () => {
    const { logger, lines } = makeTestLogger();
    const secretPrompt = 'UNIQUE_PROMPT_PAYLOAD_DO_NOT_LOG';
    const page1 = await browser.newPage();
    try {
      await page1.setContent(buildCustomElementPageHtml());
      const contextObj = {
        pages: () => [page1],
        newPage: async () => page1,
        close: async () => {},
        on: () => contextObj,
      } as unknown as BrowserContext;
      const fakeBrowser = {
        isConnected: () => true,
        contexts: () => [contextObj],
        newContext: async () => contextObj,
        close: async () => {},
        on: () => fakeBrowser,
      } as unknown as Browser;

      const config = loadConfig({
        browserMode: 'cdp',
        cdpUrl: 'http://127.0.0.1:9222',
        browserAutostart: false,
        suppressPairingBanner: true,
        promptPresubmitTimeoutMs: 4000,
        promptReplyStartTimeoutMs: 4000,
      });
      const ctrl = new BrowserController(config, logger, {
        deps: { connectOverCDP: async () => fakeBrowser },
      });
      await ctrl.ensureStarted();
      const reply = await ctrl.sendPromptAndWait(secretPrompt, makeGenericProfile());
      assert.equal(reply, `Reply to: ${secretPrompt}`);

      const joinedLogs = lines.join('\n');
      assert.ok(joinedLogs.includes('Prompt input filled'));
      assert.ok(joinedLogs.includes('shadow-textarea'));
      assert.ok(joinedLogs.includes('valueMatches'));
      assert.ok(joinedLogs.includes('Prompt submit click attempted'));
      assert.ok(joinedLogs.includes('Reply started'));
      assert.ok(!joinedLogs.includes(secretPrompt), 'debug logs must never include raw prompt text');
      await ctrl.close();
    } finally {
      await page1.close();
    }

    // Second check: DIV click does nothing -> verify loop detects no effect and falls back to focusing inner textarea + Enter
    const page2 = await browser.newPage();
    try {
      await page2.setContent(buildCustomElementPageHtml({ ignoreDivClick: true, respondOnEnter: true }));
      const contextObj = {
        pages: () => [page2],
        newPage: async () => page2,
        close: async () => {},
        on: () => contextObj,
      } as unknown as BrowserContext;
      const fakeBrowser = {
        isConnected: () => true,
        contexts: () => [contextObj],
        newContext: async () => contextObj,
        close: async () => {},
        on: () => fakeBrowser,
      } as unknown as Browser;
      const config = loadConfig({
        browserMode: 'cdp',
        cdpUrl: 'http://127.0.0.1:9222',
        browserAutostart: false,
        suppressPairingBanner: true,
        promptPresubmitTimeoutMs: 4000,
        promptReplyStartTimeoutMs: 4000,
      });
      const log2 = makeTestLogger();
      const ctrl2 = new BrowserController(config, log2.logger, {
        deps: { connectOverCDP: async () => fakeBrowser },
      });
      await ctrl2.ensureStarted();
      const reply2 = await ctrl2.sendPromptAndWait('Enter fallback message', makeGenericProfile());
      assert.equal(reply2, 'Reply to: Enter fallback message');
      const enterCount = await page2.evaluate(
        () => Number(document.body.dataset.enterCount || 0),
      );
      assert.ok(enterCount >= 1);
      assert.ok(log2.lines.join('\n').includes('falling back to keyboard submit'));
      await ctrl2.close();
    } finally {
      await page2.close();
    }
  });
});

describe('Task 2: bounded cloud STT timeout (including body read), no whisper fallback, and debug logs', () => {
  it('times out Gemini/OpenAI/Groq when fetch or res.text() never resolves', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-stt-to-'));
    const wavPath = path.join(tmpDir, 'test.wav');
    fs.writeFileSync(wavPath, pcm16ToWav(Buffer.alloc(3200, 1), 16000, 1));
    try {
      const hangFetch: typeof fetch = async () => new Promise<Response>(() => {});
      const hangBodyFetch: typeof fetch = async () =>
        ({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: () => new Promise<string>(() => {}),
        }) as unknown as Response;

      for (const adapter of [
        new GeminiSttAdapter('gemini-transcribe-1', DUMMY_CLOUD_KEY, 180, hangFetch),
        new GeminiSttAdapter('gemini-transcribe-1', DUMMY_CLOUD_KEY, 180, hangBodyFetch),
        new OpenAiSttAdapter('gpt-transcribe', DUMMY_CLOUD_KEY, 180, hangFetch),
        new GroqSttAdapter('whisper-large-v3-turbo', DUMMY_CLOUD_KEY, 180, hangBodyFetch),
      ]) {
        const t0 = Date.now();
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof SttNoResponseError);
            assert.equal(err.code, 'stt_no_response');
            assert.equal(err.httpStatus, 504);
            assert.ok(!err.message.includes(DUMMY_CLOUD_KEY));
            return true;
          },
        );
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 1200, `expected bounded STT timeout for ${adapter.name}, got ${elapsed}ms`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns 504 stt_no_response over HTTP with no whisper fallback, logs start/finish safely, and releases lock', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-stt-http-'));
    const fixtureServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div class="bot-reply">Old</div><textarea id="in"></textarea><button id="send">Send</button></body></html>');
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const fAddr = fixtureServer.address();
    const fixtureUrl = `http://127.0.0.1:${typeof fAddr === 'object' && fAddr ? fAddr.port : 0}`;

    let whisperCalls = 0;
    const whisperServer = http.createServer((_req, res) => {
      whisperCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'SHOULD_NOT_BE_USED' }));
    });
    await new Promise<void>((resolve) => whisperServer.listen(0, '127.0.0.1', () => resolve()));
    const wAddr = whisperServer.address();
    const whisperUrl = `http://127.0.0.1:${typeof wAddr === 'object' && wAddr ? wAddr.port : 0}`;

    const { logger, lines } = makeTestLogger();
    let shouldHang = true;
    const sttFetch: typeof fetch = async () => {
      if (shouldHang) {
        return new Promise<Response>(() => {});
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ audioTranscription: { text: 'SECRET_TRANSCRIPT_TEXT' } }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: DUMMY_TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir: path.join(tmpDir, 'data'),
      headless: true,
      browserAutostart: false,
      sttAdapter: 'http',
      whisperUrl,
      sttProvider: 'gemini',
      geminiApiKey: DUMMY_CLOUD_KEY,
      sttTimeoutMs: 500,
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const bridge = await createBridgeServer(config, logger, {
      keepAliveClock: makeFakeClock(),
      sttFetch,
    });

    try {
      const api = (p: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${DUMMY_TOKEN}`);
        return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
      };
      const wavBuf = pcm16ToWav(Buffer.alloc(6400, 1), 16000, 1);

      const t0 = Date.now();
      const res = await api('/api/voice-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wavBuf),
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.status, 504);
      assert.ok(elapsed < 2500, `expected bounded HTTP STT timeout, got ${elapsed}ms`);
      const body = (await res.json()) as { code: string; error: string; sttProvider: string };
      assert.equal(body.code, 'stt_no_response');
      assert.equal(body.sttProvider, 'gemini');
      assert.equal(whisperCalls, 0, 'must NOT fall back to local whisper');
      assert.ok(!body.error.includes(DUMMY_CLOUD_KEY));

      // Lock must be released: a subsequent request on chat succeeds
      shouldHang = false;
      const okRes = await api('/api/voice-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wavBuf),
      });
      // Voice prompt gets transcript and then fails page-not-ready (no browser started) — proves STT lock released and ran again
      assert.notEqual(okRes.status, 409);

      const logText = lines.join('\n');
      assert.ok(logText.includes('STT started'));
      assert.ok(logText.includes('STT finished'));
      assert.ok(logText.includes('no_response'));
      assert.ok(!logText.includes(DUMMY_CLOUD_KEY));
      assert.ok(!logText.includes('SECRET_TRANSCRIPT_TEXT'), 'STT logs must not contain transcript text');
      void fixtureUrl;
    } finally {
      await bridge.close();
      fixtureServer.closeAllConnections?.();
      whisperServer.closeAllConnections?.();
      await new Promise<void>((r) => fixtureServer.close(() => r()));
      await new Promise<void>((r) => whisperServer.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Task 3: abort in-flight prompt and release locks on all triggers', () => {
  it('aborts sendPromptAndWait reply-wait loop promptly when AbortSignal fires', async () => {
    const fake = createFakePage({
      onEvaluate: async (_fn, arg) => {
        const a = (arg ?? {}) as Record<string, unknown>;
        if ('snapshotId' in a && !('inputSelectors' in a)) return {};
        if ('genericSelectors' in a) return { ok: true, mode: 'textarea', valueLength: 5, valueMatches: true };
        if ('responseSelectors' in a && !('snapshot' in a)) return { snapshotId: 's-abort', userMessageCount: 1 };
        if ('selectors' in a) return { ok: true, selector: '#send', method: 'button-click' };
        if ('inputSelectors' in a) return { inputFound: true, inputLength: 0, userMessageCount: 2, mutationSeq: 1 };
        if ('snapshot' in a) {
          return { text: '', source: 'none', loading: true, progress: false, completionDetected: false, mutationSeq: 1, msSinceLastMutation: 50 };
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
    const ctrl = new BrowserController(config, makeTestLogger().logger, {
      deps: { connectOverCDP: async () => fake.browser },
    });
    const ac = new AbortController();
    try {
      await ctrl.ensureStarted();
      const timer = setTimeout(() => ac.abort(), 180);
      const t0 = Date.now();
      await assert.rejects(
        () => ctrl.sendPromptAndWait('hang forever', makeGenericProfile({ timeoutMs: 30_000 }), undefined, undefined, undefined, { signal: ac.signal }),
        (err: unknown) => err instanceof PromptCancelledError,
      );
      clearTimeout(timer);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `expected prompt abort quickly, got ${elapsed}ms`);
      assert.equal(ctrl.hasAnyBusySession(), false);
    } finally {
      await ctrl.close();
    }
  });

  describe('HTTP server abort triggers', () => {
    let fixtureServer: http.Server;
    let fixtureUrl: string;
    let bridge: BridgeServerHandle;
    let tmpDir: string;

    before(async () => {
      fixtureServer = http.createServer((req, res) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        const mode = parsed.searchParams.get('mode') || 'slow';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <div id="log" role="log" aria-live="polite"></div>
          <form id="f"><textarea id="in"></textarea><button id="send" type="submit">Send</button></form>
          <script>
            const ta = document.getElementById('in');
            const form = document.getElementById('f');
            const log = document.getElementById('log');
            let pendingTimer = null;
            form.addEventListener('submit', (e) => {
              e.preventDefault();
              if (pendingTimer !== null) {
                clearTimeout(pendingTimer);
                pendingTimer = null;
              }
              log.querySelectorAll('.waiting').forEach((el) => el.remove());
              const text = ta.value.trim();
              ta.value = '';
              const u = document.createElement('div');
              u.className = 'user-message';
              u.textContent = text;
              log.appendChild(u);
              if (${JSON.stringify(mode)} === 'fast' || text.includes('FAST')) {
                pendingTimer = setTimeout(() => {
                  pendingTimer = null;
                  const b = document.createElement('div');
                  b.className = 'bot-reply';
                  b.textContent = 'Fast reply: ' + text;
                  log.appendChild(b);
                }, 60);
              } else {
                const w = document.createElement('div');
                w.className = 'waiting';
                w.textContent = 'Thinking...';
                w.setAttribute('aria-busy', 'true');
                log.appendChild(w);
                pendingTimer = setTimeout(() => {
                  pendingTimer = null;
                  w.remove();
                  const b = document.createElement('div');
                  b.className = 'bot-reply';
                  b.textContent = 'Delayed reply: ' + text;
                  log.appendChild(b);
                }, 1000);
              }
            });
          </script>
        </body></html>`);
      });
      await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
      const addr = fixtureServer.address();
      fixtureUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-abort-srv-'));
      const profilesDir = path.join(tmpDir, 'profiles');
      fs.mkdirSync(path.join(profilesDir, 'custom'), { recursive: true });
      fs.writeFileSync(
        path.join(profilesDir, 'custom', 'abort-fixture.json'),
        JSON.stringify({
          name: 'abort-fixture',
          displayName: 'Abort Fixture',
          urlPatterns: [`${fixtureUrl}/*`],
          shadow: true,
          input: ['textarea'],
          submit: ['#send', 'button[type="submit"]'],
          response: ['.bot-reply'],
          ignore: ['.user-message'],
          waitingSelectors: ['.waiting'],
          streamingIndicator: ['[aria-busy="true"]'],
          quietMs: 120,
          fallbackQuietMs: 180,
          timeoutMs: 10000,
        }),
      );
      const config = loadConfig({
        host: '127.0.0.1',
        port: 0,
        pairingToken: DUMMY_TOKEN,
        pairingTokenFile: path.join(tmpDir, '.pairing-token'),
        browserMode: 'persistent',
        browserProfileDir: path.join(tmpDir, 'profile'),
        dataDir: path.join(tmpDir, 'data'),
        profilesDir,
        headless: true,
        browserAutostart: true,
        sttAdapter: 'mock',
        mockSttText: 'FAST voice',
        promptMode: 'detailed',
        suppressPairingBanner: true,
        authScanIntervalMs: 60_000,
        promptPresubmitTimeoutMs: 4000,
        promptReplyStartTimeoutMs: 4000,
        promptClientIdleAbortMs: 450,
      });
      bridge = await createBridgeServer(config, makeTestLogger().logger, {
        keepAliveClock: makeFakeClock(),
        sseDisconnectGraceMs: 250,
        promptClientIdleAbortMs: 450,
        promptCancelWaitMs: 1500,
      });
    });

    after(async () => {
      await bridge?.close();
      fixtureServer?.closeAllConnections?.();
      await new Promise<void>((r) => fixtureServer?.close(() => r()));
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function api(p: string, init: RequestInit = {}): Promise<Response> {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${DUMMY_TOKEN}`);
      return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
    }

    async function waitMs(ms: number) {
      await new Promise((r) => setTimeout(r, ms));
    }

    async function openSlowPage(): Promise<string> {
      const nav = await api('/api/navigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/slow?mode=slow` }),
      });
      const body = (await nav.json()) as { sessionId: string };
      return body.sessionId;
    }

    it('cancels prompt on last SSE disconnect after grace, and lets next prompt succeed', async () => {
      await openSlowPage();
      const sseCtrl = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${bridge.port}/api/events?token=${DUMMY_TOKEN}`, {
        signal: sseCtrl.signal,
      });
      await sseRes.body!.getReader().read();

      const promptPromise = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'wait-sse' }),
      });
      await waitMs(150);
      sseCtrl.abort();

      const promptRes = await promptPromise;
      assert.equal(promptRes.status, 409);
      const body = (await promptRes.json()) as { code: string; cancelled: boolean };
      assert.equal(body.code, 'prompt_cancelled');
      assert.equal(body.cancelled, true);
      assert.equal(bridge.browser.hasAnyBusySession(), false);

      const nextRes = await api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'FAST after sse' }),
      });
      assert.equal(nextRes.status, 200);
    });

    it('aborts prompt when progress-polling client goes idle, but NOT a non-polling client', async () => {
      await openSlowPage();
      // Polling client: calls progress once then stops -> aborted after ~450ms
      const polledPromise = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'wait-poll' }),
      });
      await waitMs(120);
      const prog = await api('/api/prompt/progress');
      assert.equal(prog.status, 200);

      const polledRes = await polledPromise;
      assert.equal(polledRes.status, 409);
      assert.equal(bridge.browser.hasAnyBusySession(), false);

      // Non-polling client: no SSE, no progress polling -> completes normally past 450ms!
      await openSlowPage();
      const nonPolledRes = await api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'wait-no-poll' }),
      });
      assert.equal(nonPolledRes.status, 200);
      const nonPolledBody = (await nonPolledRes.json()) as { answer: string };
      assert.ok(nonPolledBody.answer.includes('Delayed reply: wait-no-poll'));
    });

    it('cancels stale prompt when newer prompt arrives, on new-chat, navigate, session open/switch/activate, and DELETE /api/sessions/:id', async () => {
      // 1. Newer prompt cancels stale prompt
      await openSlowPage();
      const stale = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'stale-one' }),
      });
      await waitMs(150);
      const newer = await api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'FAST newer-one' }),
      });
      assert.equal((await stale).status, 409);
      assert.equal(newer.status, 200);
      assert.ok(((await newer.json()) as { answer: string }).answer.includes('FAST newer-one'));

      // 2. POST /api/new-chat aborts in-flight prompt
      await openSlowPage();
      const pNewChat = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'abort-by-newchat' }),
      });
      await waitMs(150);
      const ncRes = await api('/api/new-chat', { method: 'POST' });
      assert.equal((await pNewChat).status, 409);
      assert.ok([200, 502].includes(ncRes.status));
      assert.equal(bridge.browser.hasAnyBusySession(), false);

      // 3. POST /api/navigate aborts in-flight prompt
      await openSlowPage();
      const pNav = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'abort-by-nav' }),
      });
      await waitMs(150);
      const navRes = await api('/api/navigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/fast?mode=fast` }),
      });
      assert.equal((await pNav).status, 409);
      assert.equal(navRes.status, 200);

      // 4. POST /api/sessions (activate: true) aborts in-flight prompt
      const slowSessionId = await openSlowPage();
      const pOpen = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'abort-by-open', sessionId: slowSessionId }),
      });
      await waitMs(150);
      const openRes = await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/other?mode=fast`, forceNew: true }),
      });
      assert.equal((await pOpen).status, 409);
      assert.equal(openRes.status, 200);
      const opened = (await openRes.json()) as { session: { sessionId: string } };
      const otherSessionId = opened.session.sessionId;
      assert.notEqual(slowSessionId, otherSessionId);

      // 5. POST /api/sessions/switch aborts in-flight prompt on other tab
      await api(`/api/sessions/${encodeURIComponent(slowSessionId)}/activate`, { method: 'POST' });
      await api('/api/navigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/slow?mode=slow`, sessionId: slowSessionId }),
      });
      const pSwitch = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'abort-by-switch', sessionId: slowSessionId }),
      });
      await waitMs(150);
      const swRes = await api('/api/sessions/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: otherSessionId }),
      });
      assert.equal((await pSwitch).status, 409);
      assert.equal(swRes.status, 200);

      // 6. POST /api/sessions/:id/activate aborts in-flight prompt
      await api(`/api/sessions/${encodeURIComponent(slowSessionId)}/activate`, { method: 'POST' });
      const pAct = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'abort-by-activate', sessionId: slowSessionId }),
      });
      await waitMs(150);
      const actRes = await api(`/api/sessions/${encodeURIComponent(otherSessionId)}/activate`, { method: 'POST' });
      assert.equal((await pAct).status, 409);
      assert.equal(actRes.status, 200);

      // 7. DELETE /api/sessions/:id aborts in-flight prompt on that session
      await api('/api/navigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/other-slow?mode=slow`, sessionId: otherSessionId }),
      });
      const pDel = api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'abort-by-delete', sessionId: otherSessionId }),
      });
      await waitMs(150);
      const delRes = await api(`/api/sessions/${encodeURIComponent(otherSessionId)}`, { method: 'DELETE' });
      assert.equal((await pDel).status, 409);
      assert.equal(delRes.status, 200);
      assert.equal(bridge.browser.hasAnyBusySession(), false);
    });
  });
});

describe('Task 4: newChat outer-frame lookup and explicit failure reporting', () => {
  let fixtureServer: http.Server;
  let fixtureUrl: string;
  let bridge: BridgeServerHandle;
  let tmpDir: string;

  before(async () => {
    fixtureServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/outer') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <button id="outer-new-chat" type="button">New Chat</button>
          <iframe id="chat-frame" src="/inner"></iframe>
          <script>
            document.getElementById('outer-new-chat').addEventListener('click', () => {
              const f = document.getElementById('chat-frame');
              f.contentWindow.postMessage('reset', '*');
            });
          </script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === '/inner') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <div id="msgs"><div class="bot-reply">Existing inner reply</div></div>
          <textarea id="in"></textarea>
          <script>
            window.addEventListener('message', (e) => {
              if (e.data === 'reset') document.getElementById('msgs').innerHTML = '';
            });
          </script>
        </body></html>`);
        return;
      }
      // /stuck: persistent reply survives reload AND no matching new-chat button
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <div id="msgs"><div class="bot-reply">Persistent reply from server</div></div>
        <textarea id="in"></textarea>
      </body></html>`);
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fixtureServer.address();
    fixtureUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-nc-fail-'));
    const profilesDir = path.join(tmpDir, 'profiles');
    fs.mkdirSync(path.join(profilesDir, 'custom'), { recursive: true });
    fs.writeFileSync(
      path.join(profilesDir, 'custom', 'outer-newchat.json'),
      JSON.stringify({
        name: 'outer-newchat',
        displayName: 'Outer NewChat',
        urlPatterns: [`${fixtureUrl}/outer*`],
        frame: '#chat-frame',
        shadow: true,
        input: ['textarea'],
        submit: ['button[type="submit"]'],
        newChat: '#outer-new-chat',
        response: ['.bot-reply'],
        ignore: [],
      }),
    );
    fs.writeFileSync(
      path.join(profilesDir, 'custom', 'stuck-newchat.json'),
      JSON.stringify({
        name: 'stuck-newchat',
        displayName: 'Stuck NewChat',
        urlPatterns: [`${fixtureUrl}/stuck*`],
        shadow: true,
        input: ['textarea'],
        submit: ['button[type="submit"]'],
        newChat: '#does-not-exist',
        response: ['.bot-reply'],
        ignore: [],
      }),
    );

    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: DUMMY_TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir: path.join(tmpDir, 'data'),
      profilesDir,
      headless: true,
      browserAutostart: true,
      sttAdapter: 'mock',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    bridge = await createBridgeServer(config, makeTestLogger().logger, { keepAliveClock: makeFakeClock() });
  });

  after(async () => {
    await bridge?.close();
    fixtureServer?.closeAllConnections?.();
    await new Promise<void>((r) => fixtureServer?.close(() => r()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function api(p: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${DUMMY_TOKEN}`);
    return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
  }

  it('finds newChat control in outer main frame when profile targets an iframe', async () => {
    await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/outer` }),
    });
    const res = await api('/api/new-chat', { method: 'POST' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; verified: boolean; method: string; selectorMatched: boolean };
    assert.equal(body.ok, true);
    assert.equal(body.verified, true);
    assert.equal(body.method, 'click');
    assert.equal(body.selectorMatched, true);
  });

  it('reports explicit failure (HTTP 502, verified: false, warning) when newChat selector matches nothing and fallback fails to reset', async () => {
    await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/stuck` }),
    });
    const res = await api('/api/new-chat', { method: 'POST' });
    assert.equal(res.status, 502);
    const body = (await res.json()) as { ok: boolean; verified: boolean; selectorMatched: boolean; warning: string; error: string; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.verified, false);
    assert.equal(body.selectorMatched, false);
    assert.equal(body.code, 'new_chat_failed');
    assert.ok(body.warning && body.warning.length > 0);
    assert.equal(body.error, body.warning);
  });
});
