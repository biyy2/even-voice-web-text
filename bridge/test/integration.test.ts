import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig, REPO_ROOT } from '../src/config.js';
import type { KeepAliveClock } from '../src/keepalive.js';
import { createLogger } from '../src/logger.js';
import { computeScreenshotEtag, createBridgeServer, type BridgeServerHandle } from '../src/server.js';
import { pcm16ToWav } from '../src/wav.js';

const DUMMY_TOKEN = 'dummy-integration-test-token-012345';

describe('Bridge integration (mock STT + headless browser + fixtures)', () => {
  let fixtureServer: http.Server;
  let fixtureUrl: string;
  let bridge: BridgeServerHandle;
  let tmpDir: string;
  let clockNowMs = 1_000_000;
  let chatDocRequests = 0;
  let chatPingRequests = 0;
  let loginDocRequests = 0;
  let nextMockOpenAiTranscript = 'OpenAI test voice';
  let lastMockOpenAiLanguage: string | null = null;
  const chatgptSubmitEvents: string[] = [];
  const logLines: string[] = [];

  before(async () => {
    const fixtureDir = path.join(REPO_ROOT, 'bridge', 'test', 'fixtures');
    fixtureServer = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;
      const fetchDest = String(req.headers['sec-fetch-dest'] || '');
      if (pathname === '/chatgpt-guest-submit') {
        chatgptSubmitEvents.push(parsedUrl.searchParams.get('method') || 'unknown');
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname === '/chat') {
        if (fetchDest === 'document') chatDocRequests += 1;
        else chatPingRequests += 1;
      } else if (pathname === '/login' && fetchDest === 'document') {
        loginDocRequests += 1;
      }
      let target = 'chat.html';
      if (pathname === '/login') target = 'login.html';
      else if (pathname === '/generic-progress') target = 'generic-progress.html';
      else if (pathname === '/generic-fallback') target = 'generic-fallback.html';
      else if (pathname === '/chatgpt-guest') target = 'chatgpt-guest.html';
      else if (pathname === '/streaming-claude') target = 'streaming-claude.html';
      const content = fs.readFileSync(path.join(fixtureDir, target), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fixtureServer.address();
    const fPort = typeof addr === 'object' && addr ? addr.port : 0;
    fixtureUrl = `http://127.0.0.1:${fPort}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-int-'));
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
      mockSttText: 'Mock voice question',
      sttProvider: 'local',
      geminiSttModel: 'gemini-transcribe-1',
      openaiSttModel: 'gpt-transcribe',
      geminiApiKey: '',
      openaiApiKey: '',
      showSttTime: false,
      promptMode: 'detailed',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const fakeClock: KeepAliveClock = {
      now: () => clockNowMs,
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
    };
    const sttFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ audioTranscription: { text: 'Gemini test voice' } }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.openai.com')) {
        const form = init?.body;
        if (form instanceof FormData) {
          const langVal = form.get('language') ?? form.get('languages[]');
          lastMockOpenAiLanguage = typeof langVal === 'string' ? langVal : null;
        }
        return new Response(JSON.stringify({ text: nextMockOpenAiTranscript }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('api.groq.com')) {
        const form = init?.body;
        if (form instanceof FormData) {
          const langVal = form.get('language');
          lastMockOpenAiLanguage = typeof langVal === 'string' ? langVal : null;
        }
        return new Response(JSON.stringify({ text: nextMockOpenAiTranscript }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected sttFetch URL: ${url}`);
    };
    const logger = createLogger((line) => logLines.push(line));
    bridge = await createBridgeServer(config, logger, { keepAliveClock: fakeClock, sttFetch });
  });

  after(async () => {
    await bridge?.close();
    fixtureServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => fixtureServer?.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(p: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${DUMMY_TOKEN}`);
    }
    return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
  }

  it('allows /api/health without auth and rejects /api/status without/wrong token', async () => {
    const health = await fetch(`http://127.0.0.1:${bridge.port}/api/health`);
    assert.equal(health.status, 200);
    const hJson = (await health.json()) as { ok: boolean };
    assert.equal(hJson.ok, true);

    const noAuth = await fetch(`http://127.0.0.1:${bridge.port}/api/status`);
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`http://127.0.0.1:${bridge.port}/api/status`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(badAuth.status, 401);

    const okAuth = await api('/api/status');
    assert.equal(okAuth.status, 200);
  });

  it('navigates to chat fixture, sends text-prompt and voice-prompt, returns cleaned pages', async () => {
    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    assert.equal(navRes.status, 200);
    const navJson = (await navRes.json()) as { ok: boolean; authRequired: boolean };
    assert.equal(navJson.ok, true);
    assert.equal(navJson.authRequired, false);

    const promptRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello bridge', mode: 'detailed' }),
    });
    assert.equal(promptRes.status, 200);
    const promptJson = (await promptRes.json()) as {
      transcript: string;
      answer: string;
      pages: string[];
      sources: number | null;
    };
    assert.equal(promptJson.transcript, 'Hello bridge');
    assert.ok(promptJson.answer.includes('Bold reply to: Hello bridge'));
    assert.ok(!promptJson.answer.includes('**'));
    assert.ok(!promptJson.answer.includes('[1]'));
    assert.ok(!promptJson.answer.includes('Copy'));
    assert.equal(promptJson.sources, 3);
    assert.ok(promptJson.pages.length >= 1);
    assert.ok(promptJson.pages[0].includes('Sources: 3'));

    // Test voice-prompt with WAV body via mock STT
    const wav = pcm16ToWav(Buffer.alloc(3200, 0), 16000, 1);
    const voiceRes = await api('/api/voice-prompt?mode=detailed', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(wav),
    });
    assert.equal(voiceRes.status, 200);
    const voiceJson = (await voiceRes.json()) as {
      transcript: string;
      answer: string;
      sttDurationMs: number;
      sttProvider: string;
    };
    assert.equal(voiceJson.transcript, 'Mock voice question');
    assert.ok(voiceJson.answer.includes('Mock voice question'));
    assert.equal(voiceJson.sttProvider, 'local');
    assert.equal(typeof voiceJson.sttDurationMs, 'number');
    assert.ok(voiceJson.sttDurationMs >= 0);

    const statusAfterVoice = (await (await api('/api/status')).json()) as {
      lastSttDurationMs: number | null;
      lastSttProvider: string | null;
      sttProvider: string;
    };
    assert.equal(statusAfterVoice.sttProvider, 'local');
    assert.equal(statusAfterVoice.lastSttProvider, 'local');
    assert.equal(typeof statusAfterVoice.lastSttDurationMs, 'number');

    const histRes = await api('/api/history');
    const histJson = (await histRes.json()) as { items: Array<{ prompt: string }> };
    assert.ok(histJson.items.length >= 2);

    const initHistSettings = (await (await api('/api/settings')).json()) as { historyLimit: number };
    assert.equal(initHistSettings.historyLimit, 20);
    const putHistLimit = await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ historyLimit: 50 }),
    });
    assert.equal(putHistLimit.status, 200);
    const updatedHistSettings = (await putHistLimit.json()) as { settings: { historyLimit: number } };
    assert.equal(updatedHistSettings.settings.historyLimit, 50);
    const hist50Res = await api('/api/history?limit=50');
    assert.equal(hist50Res.status, 200);
    const hist50Json = (await hist50Res.json()) as { items: Array<{ prompt: string }> };
    assert.ok(hist50Json.items.length >= 2);
    // Restore default
    await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ historyLimit: 20 }),
    });
  });

  it('detects login/OTP fixture, relays submit without logging secrets, and clears auth_required', async () => {
    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/login` }),
    });
    assert.equal(navRes.status, 200);
    const navJson = (await navRes.json()) as {
      authRequired: boolean;
      auth: { kind: string; fields: Array<{ id: string; type: string }> };
    };
    assert.equal(navJson.authRequired, true);
    assert.equal(navJson.auth.kind, 'login');
    assert.ok(navJson.auth.fields.length >= 3);

    const stateRes = await api('/api/auth/state');
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      required: boolean;
      screenshot: string | null;
      fields: Array<{ id: string; type: string }>;
    };
    assert.equal(stateJson.required, true);
    assert.ok(stateJson.screenshot?.startsWith('data:image/png;base64,'));

    const values: Record<string, string> = {};
    for (const f of stateJson.fields) {
      if (f.type === 'email' || f.type === 'text') values[f.id] = 'test@example.com';
      else if (f.type === 'password') values[f.id] = 'dummy-secret-pass-xyz';
      else if (f.type === 'otp') values[f.id] = '123456';
    }
    const submitRes = await api('/api/auth/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values, action: 'submit' }),
    });
    assert.equal(submitRes.status, 200);
    const submitJson = (await submitRes.json()) as { ok: boolean; auth: { required: boolean } };
    assert.equal(submitJson.ok, true);
    assert.equal(submitJson.auth.required, false);

    // Ensure auth values never appeared in logs or history
    const joinedLogs = logLines.join('\n');
    assert.ok(!joinedLogs.includes('dummy-secret-pass-xyz'));
    assert.ok(!joinedLogs.includes('123456'));

    const histText = await (await api('/api/history')).text();
    assert.ok(!histText.includes('dummy-secret-pass-xyz'));
    assert.ok(!histText.includes('123456'));
  });

  it('waits past structural progress-only state in generic fallback without completion buttons', async () => {
    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/generic-fallback` }),
    });
    assert.equal(navRes.status, 200);
    const navJson = (await navRes.json()) as { ok: boolean; activeProfile: string };
    assert.equal(navJson.ok, true);
    assert.equal(navJson.activeProfile, 'generic');

    const promptRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Run fallback table query', mode: 'detailed' }),
    });
    assert.equal(promptRes.status, 200);
    const json = (await promptRes.json()) as { answer: string };
    const lines = json.answer.split('\n');
    assert.ok(!json.answer.includes('Consulting external index'), json.answer);
    assert.ok(!json.answer.includes('Earlier fallback answer'), json.answer);
    assert.ok(!json.answer.includes('Run fallback table query'), json.answer);
    assert.ok(!json.answer.includes('| |'), json.answer);
    assert.ok(lines.includes('Generic fallback final answer.'), json.answer);
    assert.ok(lines.includes('Item | Note | Count'), json.answer);
    assert.ok(lines.includes('Alpha Batch | Ready | 5'), json.answer);
    assert.ok(lines.includes('Beta | 9'), json.answer);
  });

  it('waits past Korean progress status in generic shadow DOM fallback', async () => {
    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/generic-progress` }),
    });
    assert.equal(navRes.status, 200);
    const navJson = (await navRes.json()) as {
      ok: boolean;
      activeProfile: string;
    };
    assert.equal(navJson.ok, true);
    assert.equal(navJson.activeProfile, 'generic');

    const promptRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check shadow dom progress', mode: 'detailed' }),
    });
    assert.equal(promptRes.status, 200);
    const json = (await promptRes.json()) as { answer: string };
    assert.ok(json.answer.includes('Shadow DOM final reply confirmed with details.'), json.answer);
    assert.ok(!json.answer.includes('요청을 분석하고 있습니다'), json.answer);
    assert.ok(!json.answer.includes('Earlier generic answer'), json.answer);
    assert.ok(!json.answer.includes('Check shadow dom progress'), json.answer);
    assert.ok(!json.answer.includes('.shadow-only-style'), json.answer);
  });

  it('exposes keep-alive settings, runs lightweight ping without reload, reloads when enabled, and skips auth screen', async () => {
    const initialSettings = (await (await api('/api/settings')).json()) as {
      keepAliveIntervalMin: number;
      keepAliveReload: boolean;
      keepAliveReloadHours: number;
    };
    assert.equal(initialSettings.keepAliveIntervalMin, 60);
    assert.equal(initialSettings.keepAliveReload, false);
    assert.equal(initialSettings.keepAliveReloadHours, 1);

    // PUT /api/settings clamps and updates live status immediately
    const putRes = await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepAliveIntervalMin: 5, keepAliveReload: false, keepAliveReloadHours: 99 }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as {
      settings: { keepAliveIntervalMin: number; keepAliveReload: boolean; keepAliveReloadHours: number };
    };
    assert.equal(putJson.settings.keepAliveIntervalMin, 5);
    assert.equal(putJson.settings.keepAliveReload, false);
    assert.equal(putJson.settings.keepAliveReloadHours, 24);

    // Navigate to chat page and advance idle clock past 5 minutes -> lightweight GET ping only (no reload)
    const navChat = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    assert.equal(navChat.status, 200);

    const docsBeforePing = chatDocRequests;
    const pingsBeforePing = chatPingRequests;
    clockNowMs += 5 * 60_000;
    await bridge.keepAlive.runDue();

    assert.equal(chatDocRequests, docsBeforePing, 'ping must not reload document');
    assert.ok(chatPingRequests > pingsBeforePing, 'ping must send lightweight GET request');

    const statusAfterPing = (await (await api('/api/status')).json()) as {
      keepAlive: {
        intervalMin: number;
        reload: boolean;
        reloadHours: number;
        lastPingAt: number | null;
        lastPingResult: string | null;
        lastReloadAt: number | null;
        lastReloadResult: string | null;
      };
    };
    assert.equal(statusAfterPing.keepAlive.intervalMin, 5);
    assert.equal(statusAfterPing.keepAlive.lastPingResult, 'ok');
    assert.equal(statusAfterPing.keepAlive.lastReloadAt, null);

    // POST /api/settings enables 1-hour hard refresh without restart
    const postRes = await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepAliveIntervalMin: 0, keepAliveReload: true, keepAliveReloadHours: 1 }),
    });
    assert.equal(postRes.status, 200);
    clockNowMs += 60 * 60_000;
    await bridge.keepAlive.runDue();
    assert.ok(chatDocRequests > docsBeforePing, 'reload must refresh document when enabled');
    const statusAfterReload = (await (await api('/api/status')).json()) as {
      keepAlive: { lastReloadResult: string | null };
    };
    assert.equal(statusAfterReload.keepAlive.lastReloadResult, 'ok');

    // On login screen (authRequired: true), reload must NEVER happen
    const navLogin = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/login` }),
    });
    assert.equal(navLogin.status, 200);
    const loginDocsBefore = loginDocRequests;
    clockNowMs += 60 * 60_000;
    await bridge.keepAlive.runDue();
    assert.equal(loginDocRequests, loginDocsBefore, 'must never reload auth screen');
    const statusOnAuth = (await (await api('/api/status')).json()) as {
      keepAlive: { lastReloadResult: string | null };
    };
    assert.equal(statusOnAuth.keepAlive.lastReloadResult, 'skipped:auth-required');
  });

  it('serves screenshot ETag/304 on /api/screenshot and /api/browser/screenshot with CORS and without resetting keep-alive', async () => {
    const noAuth1 = await fetch(`http://127.0.0.1:${bridge.port}/api/screenshot`);
    assert.equal(noAuth1.status, 401);
    const noAuth2 = await fetch(`http://127.0.0.1:${bridge.port}/api/browser/screenshot`);
    assert.equal(noAuth2.status, 401);

    const preflight = await fetch(`http://127.0.0.1:${bridge.port}/api/screenshot`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://webview.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, If-None-Match',
      },
    });
    assert.equal(preflight.status, 204);
    const allowHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
    const exposeHeaders = preflight.headers.get('access-control-expose-headers') ?? '';
    assert.ok(/if-none-match/i.test(allowHeaders), `missing If-None-Match in ${allowHeaders}`);
    assert.ok(/etag/i.test(exposeHeaders), `missing ETag in ${exposeHeaders}`);

    const navChat = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    assert.equal(navChat.status, 200);

    const activityBefore = bridge.keepAlive.getStatus().lastActivityAt;
    clockNowMs += 30_000;

    const firstRes = await api('/api/screenshot', {
      headers: { Origin: 'https://webview.example' },
    });
    assert.equal(firstRes.status, 200);
    assert.equal(firstRes.headers.get('content-type'), 'image/png');
    assert.ok(/if-none-match/i.test(firstRes.headers.get('access-control-allow-headers') ?? ''));
    assert.ok(/etag/i.test(firstRes.headers.get('access-control-expose-headers') ?? ''));
    const chatEtag = firstRes.headers.get('etag');
    assert.ok(chatEtag && /^"[0-9a-f]{40}"$/.test(chatEtag));
    const chatBytes = Buffer.from(await firstRes.arrayBuffer());
    assert.ok(chatBytes.byteLength > 0);
    assert.equal(chatEtag, computeScreenshotEtag(chatBytes));

    const notModifiedRes = await api('/api/screenshot', {
      headers: { 'If-None-Match': chatEtag },
    });
    assert.equal(notModifiedRes.status, 304);
    assert.equal(notModifiedRes.headers.get('etag'), chatEtag);
    assert.equal((await notModifiedRes.arrayBuffer()).byteLength, 0);

    const aliasRes = await api('/api/browser/screenshot');
    assert.equal(aliasRes.status, 200);
    assert.equal(aliasRes.headers.get('content-type'), 'image/png');
    assert.equal(aliasRes.headers.get('etag'), chatEtag);
    assert.ok((await aliasRes.arrayBuffer()).byteLength > 0);

    const alias304 = await api('/api/browser/screenshot', {
      headers: { 'If-None-Match': chatEtag },
    });
    assert.equal(alias304.status, 304);
    assert.equal(alias304.headers.get('etag'), chatEtag);
    assert.equal((await alias304.arrayBuffer()).byteLength, 0);

    assert.equal(
      bridge.keepAlive.getStatus().lastActivityAt,
      activityBefore,
      'screenshot polling must not reset keep-alive idle timer',
    );

    const navLogin = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/login` }),
    });
    assert.equal(navLogin.status, 200);

    const changedRes = await api('/api/screenshot', {
      headers: { 'If-None-Match': chatEtag },
    });
    assert.equal(changedRes.status, 200);
    const loginEtag = changedRes.headers.get('etag');
    assert.ok(loginEtag && /^"[0-9a-f]{40}"$/.test(loginEtag));
    assert.notEqual(loginEtag, chatEtag);
    assert.ok((await changedRes.arrayBuffer()).byteLength > 0);

    const aliasLogin304 = await api('/api/browser/screenshot', {
      headers: { 'If-None-Match': loginEtag },
    });
    assert.equal(aliasLogin304.status, 304);
    assert.equal((await aliasLogin304.arrayBuffer()).byteLength, 0);
  });

  it('switches STT provider live without restarting and reports sttDurationMs and sttProvider', async () => {
    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    assert.equal(navRes.status, 200);

    const wav = pcm16ToWav(Buffer.alloc(3200, 0), 16000, 1);

    // Switch live to Gemini
    const gemSetRes = await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sttProvider: 'gemini',
        geminiSttModel: 'gemini-transcribe-1',
        geminiApiKey: 'TEST_FAKE_GEMINI_INT_KEY_123',
        showSttTime: true,
      }),
    });
    assert.equal(gemSetRes.status, 200);
    const gemText = await gemSetRes.text();
    assert.ok(!gemText.includes('TEST_FAKE_GEMINI_INT_KEY_123'));

    const gemVoice = (await (await api('/api/voice-prompt?mode=detailed', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(wav),
    })).json()) as { transcript: string; sttProvider: string; sttDurationMs: number };
    assert.equal(gemVoice.transcript, 'Gemini test voice');
    assert.equal(gemVoice.sttProvider, 'gemini');
    assert.equal(typeof gemVoice.sttDurationMs, 'number');

    const statusGem = (await (await api('/api/status')).json()) as {
      sttProvider: string;
      showSttTime: boolean;
      lastSttProvider: string | null;
      lastSttDurationMs: number | null;
    };
    assert.equal(statusGem.sttProvider, 'gemini');
    assert.equal(statusGem.showSttTime, true);
    assert.equal(statusGem.lastSttProvider, 'gemini');
    assert.equal(typeof statusGem.lastSttDurationMs, 'number');

    // Switch live to OpenAI
    const oaiSetRes = await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sttProvider: 'openai',
        openaiSttModel: 'gpt-transcribe',
        openaiApiKey: 'TEST_FAKE_OPENAI_INT_KEY_456',
      }),
    });
    assert.equal(oaiSetRes.status, 200);
    const oaiVoice = (await (await api('/api/voice-prompt?mode=detailed', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(wav),
    })).json()) as { transcript: string; sttProvider: string; sttDurationMs: number };
    assert.equal(oaiVoice.transcript, 'OpenAI test voice');
    assert.equal(oaiVoice.sttProvider, 'openai');
    assert.equal(typeof oaiVoice.sttDurationMs, 'number');

    // Restore local provider & clean keys
    await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sttProvider: 'local',
        showSttTime: false,
        clearGeminiApiKey: true,
        clearOpenaiApiKey: true,
      }),
    });
  });

  it('persists lastUrl, preserves it on unrelated settings updates, validates invalid URLs, and keeps tab open on SSE disconnect', async () => {
    const targetUrl = `${fixtureUrl}/chat`;
    const initialSettings = (await (await api('/api/settings')).json()) as {
      keepSiteConnected: boolean;
      lastUrl: string;
    };
    assert.equal(initialSettings.keepSiteConnected, true);

    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: targetUrl }),
    });
    assert.equal(navRes.status, 200);

    const afterNav = (await (await api('/api/settings')).json()) as {
      keepSiteConnected: boolean;
      lastUrl: string;
    };
    assert.equal(afterNav.lastUrl, targetUrl);

    // Unrelated settings update must not overwrite lastUrl
    const unrelatedRes = await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptMode: 'concise' }),
    });
    assert.equal(unrelatedRes.status, 200);
    const afterUnrelated = (await (await api('/api/settings')).json()) as { lastUrl: string };
    assert.equal(afterUnrelated.lastUrl, targetUrl);

    // Invalid lastUrl returns 400 and preserves previous value
    for (const badUrl of ['about:blank', 'javascript:alert(1)']) {
      const badSet = await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepSiteConnected: false, lastUrl: badUrl }),
      });
      assert.equal(badSet.status, 400);
      const check = (await (await api('/api/settings')).json()) as {
        keepSiteConnected: boolean;
        lastUrl: string;
      };
      assert.equal(check.keepSiteConnected, true);
      assert.equal(check.lastUrl, targetUrl);
    }

    // Invalid navigate URL returns 400
    const badNav = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'about:blank' }),
    });
    assert.equal(badNav.status, 400);

    // Auto-restore when already on a real page skips without reloading
    const docsBeforeSkip = chatDocRequests;
    const skipRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: targetUrl, autoRestore: true }),
    });
    assert.equal(skipRes.status, 200);
    const skipJson = (await skipRes.json()) as { ok: boolean; skipped?: boolean; url: string };
    assert.equal(skipJson.ok, true);
    assert.equal(skipJson.skipped, true);
    assert.equal(skipJson.url, targetUrl);
    assert.equal(chatDocRequests, docsBeforeSkip, 'autoRestore on active site must not reload');

    // Open SSE connection and abruptly close it -> browser tab remains open on same URL
    const sseAbort = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${bridge.port}/api/events?token=${encodeURIComponent(DUMMY_TOKEN)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body?.getReader();
    await reader?.read();
    sseAbort.abort();
    await new Promise((r) => setTimeout(r, 100));

    const statusAfterClose = (await (await api('/api/status')).json()) as {
      browserReady: boolean;
      url: string;
      keepSiteConnected: boolean;
      lastUrl: string;
    };
    assert.equal(statusAfterClose.browserReady, true);
    assert.equal(statusAfterClose.url, targetUrl);
    assert.equal(statusAfterClose.keepSiteConnected, true);
    assert.equal(statusAfterClose.lastUrl, targetUrl);
  });

  it('auto-restores saved lastUrl in background on startup without duplicate navigation when keepSiteConnected is true', async () => {
    const restoreTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-restore-on-'));
    const dataDir = path.join(restoreTmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const targetUrl = `${fixtureUrl}/chat`;
    fs.writeFileSync(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({ keepSiteConnected: true, lastUrl: targetUrl }, null, 2),
      'utf8',
    );
    const docsBefore = chatDocRequests;
    const cfg = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: DUMMY_TOKEN,
      pairingTokenFile: path.join(restoreTmp, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(restoreTmp, 'profile'),
      dataDir,
      headless: true,
      browserAutostart: true,
      sttAdapter: 'mock',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const b2 = await createBridgeServer(cfg, createLogger(() => {}));
    try {
      // Trigger concurrent autoRestore while startup restore is running -> joins in-flight nav
      const navPromise = fetch(`http://127.0.0.1:${b2.port}/api/navigate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${DUMMY_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: targetUrl, autoRestore: true }),
      });
      await b2.waitForStartupRestore();
      const navRes = await navPromise;
      assert.equal(navRes.status, 200);
      const navJson = (await navRes.json()) as { ok: boolean; url: string };
      assert.equal(navJson.ok, true);
      assert.equal(navJson.url, targetUrl);
      assert.equal(chatDocRequests - docsBefore, 1, 'startup restore and concurrent autoRestore must share one navigation');
    } finally {
      await b2.close();
      fs.rmSync(restoreTmp, { recursive: true, force: true });
    }
  });

  it('does not auto-restore on startup when keepSiteConnected is false', async () => {
    const restoreTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-restore-off-'));
    const dataDir = path.join(restoreTmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const targetUrl = `${fixtureUrl}/chat`;
    fs.writeFileSync(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({ keepSiteConnected: false, lastUrl: targetUrl }, null, 2),
      'utf8',
    );
    const docsBefore = chatDocRequests;
    const cfg = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: DUMMY_TOKEN,
      pairingTokenFile: path.join(restoreTmp, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(restoreTmp, 'profile'),
      dataDir,
      headless: true,
      browserAutostart: true,
      sttAdapter: 'mock',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const b2 = await createBridgeServer(cfg, createLogger(() => {}));
    try {
      await b2.waitForStartupRestore();
      const st = (await (
        await fetch(`http://127.0.0.1:${b2.port}/api/status`, {
          headers: { Authorization: `Bearer ${DUMMY_TOKEN}` },
        })
      ).json()) as { url: string; keepSiteConnected: boolean; lastUrl: string };
      assert.equal(st.keepSiteConnected, false);
      assert.equal(st.lastUrl, targetUrl);
      assert.equal(st.url, 'about:blank');
      assert.equal(chatDocRequests, docsBefore, 'must not auto-navigate when keepSiteConnected is false');
    } finally {
      await b2.close();
      fs.rmSync(restoreTmp, { recursive: true, force: true });
    }
  });

  it('retries delayed chatgpt submit button once without Enter fallback and ignores empty message-action status announcers', async () => {
    chatgptSubmitEvents.length = 0;
    const logStart = logLines.length;

    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chatgpt-guest` }),
    });
    assert.equal(navRes.status, 200);

    const t0 = Date.now();
    const promptRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Say OK', mode: 'detailed', profile: 'chatgpt' }),
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(promptRes.status, 200);
    const json = (await promptRes.json()) as { answer: string };
    assert.equal(json.answer, 'OK');
    assert.ok(elapsedMs < 15000, `expected normal quiet-window completion, took ${elapsedMs}ms`);
    assert.deepEqual(chatgptSubmitEvents, ['button']);

    const newLogs = logLines.slice(logStart).join('\n');
    assert.ok(!newLogs.includes('Reply timed out'), `unexpected timeout log: ${newLogs}`);
  });

  it('exposes If-None-Match and ETag CORS headers on screenshot preflight and responses', async () => {
    const preflight = await fetch(`http://127.0.0.1:${bridge.port}/api/screenshot`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, If-None-Match',
      },
    });
    assert.equal(preflight.status, 204);
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase();
    const exposeHeaders = (preflight.headers.get('access-control-expose-headers') || '').toLowerCase();
    assert.ok(allowHeaders.includes('if-none-match'), `missing If-None-Match in ${allowHeaders}`);
    assert.ok(exposeHeaders.includes('etag'), `missing ETag in ${exposeHeaders}`);

    const shot = await api('/api/screenshot', { headers: { Origin: 'http://localhost' } });
    assert.equal(shot.status, 200);
    assert.ok((shot.headers.get('access-control-expose-headers') || '').toLowerCase().includes('etag'));
    const etag = shot.headers.get('etag');
    assert.ok(etag);
    const notMod = await api('/api/screenshot', {
      headers: { Origin: 'http://localhost', 'If-None-Match': etag },
    });
    assert.equal(notMod.status, 304);
    assert.ok((notMod.headers.get('access-control-expose-headers') || '').toLowerCase().includes('etag'));
  });

  it('blocks non-speech transcripts from reaching the site, honors saved whisperLang over auto, and emits transcript before done', async () => {
    const navRes = await api('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    assert.equal(navRes.status, 200);

    await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sttProvider: 'openai',
        openaiSttModel: 'gpt-transcribe',
        openaiApiKey: 'TEST_FAKE_OPENAI_GUARD_KEY_789',
        whisperLang: 'ko',
      }),
    });

    const sseAbort = new AbortController();
    const sseEvents: Array<{ phase: string; message: string; transcript?: string }> = [];
    const sseRes = await fetch(`http://127.0.0.1:${bridge.port}/api/events?token=${encodeURIComponent(DUMMY_TOKEN)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const pumpPromise = (async () => {
      let buf = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            sseEvents.push(JSON.parse(dataLine.slice(6)) as { phase: string; message: string; transcript?: string });
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      const beforeHist = ((await (await api('/api/history')).json()) as { items: unknown[] }).items.length;
      const wav = pcm16ToWav(Buffer.alloc(3200, 0), 16000, 1);

      for (const badTranscript of ['[BLANK_AUDIO]', '(silence)', '[두 번째 영상은?]', '...', '   ']) {
        nextMockOpenAiTranscript = badTranscript;
        lastMockOpenAiLanguage = null;
        const badRes = await api('/api/voice-prompt?lang=auto&mode=detailed', {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: new Uint8Array(wav),
        });
        assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badTranscript)}`);
        assert.equal(lastMockOpenAiLanguage, 'ko', 'query lang=auto must not clobber saved whisperLang=ko');
        const badJson = (await badRes.json()) as { code?: string; emptySpeech?: boolean; error?: string };
        assert.equal(badJson.code, 'empty_speech');
        assert.equal(badJson.emptySpeech, true);
      }

      const afterBadHist = ((await (await api('/api/history')).json()) as { items: unknown[] }).items.length;
      assert.equal(afterBadHist, beforeHist, 'blocked non-speech must never be sent or added to history');

      // Now send legitimate Korean speech with ?lang=auto and confirm SSE emits transcript before done
      sseEvents.length = 0;
      nextMockOpenAiTranscript = '오늘 일정 알려줘';
      lastMockOpenAiLanguage = null;
      const okRes = await api('/api/voice-prompt?lang=auto&mode=detailed', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wav),
      });
      assert.equal(okRes.status, 200);
      assert.equal(lastMockOpenAiLanguage, 'ko');
      const okJson = (await okRes.json()) as { transcript: string; answer: string };
      assert.equal(okJson.transcript, '오늘 일정 알려줘');
      assert.ok(okJson.answer.includes('오늘 일정 알려줘'));

      await new Promise((r) => setTimeout(r, 50));
      const sendingIdx = sseEvents.findIndex(
        (e) => e.phase === 'sending' && e.transcript === '오늘 일정 알려줘',
      );
      const doneIdx = sseEvents.findIndex((e) => e.phase === 'done');
      assert.ok(sendingIdx >= 0, `expected SSE sending event with transcript, got ${JSON.stringify(sseEvents)}`);
      assert.ok(doneIdx > sendingIdx, 'expected SSE sending event with transcript BEFORE done event');
    } finally {
      sseAbort.abort();
      await pumpPromise;
      nextMockOpenAiTranscript = 'OpenAI test voice';
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sttProvider: 'local',
          whisperLang: 'auto',
          clearOpenaiApiKey: true,
        }),
      });
    }
  });

  it('manages up to 4 concurrent sessions with LRU eviction, instant switching without reload, and explicit close', async () => {
    // Close any leftover session(s) first so we start cleanly
    const existingList = (await (await api('/api/sessions')).json()) as {
      sessions: Array<{ sessionId: string }>;
    };
    for (const s of existingList.sessions) {
      await api(`/api/sessions/${encodeURIComponent(s.sessionId)}`, { method: 'DELETE' });
    }

    const open1 = (await (
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
      })
    ).json()) as { session: { sessionId: string; url: string }; sessions: Array<{ sessionId: string }>; maxSessions: number };
    assert.equal(open1.maxSessions, 4);
    assert.equal(open1.sessions.length, 1);

    const open2 = (await (
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/streaming-claude` }),
      })
    ).json()) as { session: { sessionId: string }; sessions: Array<{ sessionId: string }> };
    assert.equal(open2.sessions.length, 2);

    const open3 = (await (
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/generic-fallback` }),
      })
    ).json()) as { session: { sessionId: string }; sessions: Array<{ sessionId: string }> };
    assert.equal(open3.sessions.length, 3);

    const open4 = (await (
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/generic-progress` }),
      })
    ).json()) as { session: { sessionId: string }; sessions: Array<{ sessionId: string }> };
    assert.equal(open4.sessions.length, 4);

    // Switching back to open1 must reuse without reloading
    const docsBeforeSwitch = chatDocRequests;
    const reuseRes = (await (
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
      })
    ).json()) as { reused: boolean; session: { sessionId: string }; activeSessionId: string };
    assert.equal(reuseRes.reused, true);
    assert.equal(reuseRes.session.sessionId, open1.session.sessionId);
    assert.equal(reuseRes.activeSessionId, open1.session.sessionId);
    assert.equal(chatDocRequests, docsBeforeSwitch, 'switching to existing session must not reload');

    // Opening a 5th site evicts the LRU inactive tab (open2 = /streaming-claude, since open1 was just touched)
    const open5 = (await (
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/login` }),
      })
    ).json()) as {
      evictedSessionId: string | null;
      sessions: Array<{ sessionId: string; url: string }>;
    };
    assert.equal(open5.sessions.length, 4);
    assert.equal(open5.evictedSessionId, open2.session.sessionId);
    assert.ok(!open5.sessions.some((s) => s.sessionId === open2.session.sessionId));

    // Session-targeted screenshot & text-prompt hit open1 even while open5 is active
    const shot1 = await api(`/api/screenshot?sessionId=${encodeURIComponent(open1.session.sessionId)}`);
    assert.equal(shot1.status, 200);
    const prompt1 = (await (
      await api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Tab 1 ping', mode: 'detailed', sessionId: open1.session.sessionId }),
      })
    ).json()) as { sessionId: string; answer: string };
    assert.equal(prompt1.sessionId, open1.session.sessionId);
    assert.ok(prompt1.answer.includes('Tab 1 ping'));

    // Activate open3 explicitly and confirm
    const act3 = (await (
      await api(`/api/sessions/${encodeURIComponent(open3.session.sessionId)}/activate`, {
        method: 'POST',
      })
    ).json()) as { activeSessionId: string };
    assert.equal(act3.activeSessionId, open3.session.sessionId);

    // Unknown session returns 404
    assert.equal((await api('/api/sessions/does-not-exist', { method: 'DELETE' })).status, 404);

    // Explicit close on open1 removes it
    const close1 = (await (
      await api(`/api/sessions/${encodeURIComponent(open1.session.sessionId)}`, {
        method: 'DELETE',
      })
    ).json()) as { closedSessionId: string; sessions: Array<{ sessionId: string }> };
    assert.equal(close1.closedSessionId, open1.session.sessionId);
    assert.equal(close1.sessions.length, 3);
  });

  it('supports authenticated remote click (editable detection), type (never logged), key, and scroll', async () => {
    const navRes = await api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    assert.equal(navRes.status, 200);
    const { session } = (await navRes.json()) as { session: { sessionId: string } };
    const sid = session.sessionId;

    // Click empty background area -> not editable
    const missClick = (await (
      await api('/api/remote/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 900, y: 600, sessionId: sid }),
      })
    ).json()) as { ok: boolean; editable: boolean; sessionId: string };
    assert.equal(missClick.ok, true);
    assert.equal(missClick.sessionId, sid);
    assert.equal(missClick.editable, false);

    // Click inside textarea at top-left of chat fixture -> editable: true
    const hitClick = (await (
      await api('/api/remote/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 20, y: 20, sessionId: sid }),
      })
    ).json()) as { ok: boolean; editable: boolean; elementTag: string; sessionId: string };
    assert.equal(hitClick.ok, true);
    assert.equal(hitClick.sessionId, sid);
    assert.equal(hitClick.editable, true);
    assert.equal(hitClick.elementTag, 'textarea');

    // Invalid remote key returns 400
    const badKey = await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Control+Alt+Delete', sessionId: sid }),
    });
    assert.equal(badKey.status, 400);

    // Scroll, type secret sentinel (must NOT be logged), and press Backspace
    const secretTyped = 'REMOTE_SECRET_VALUE_987654';
    const scrollRes = (await (
      await api('/api/remote/scroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deltaY: 240, sessionId: sid }),
      })
    ).json()) as { ok: boolean; deltaY: number };
    assert.equal(scrollRes.ok, true);
    assert.equal(scrollRes.deltaY, 240);

    const typeRes = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: secretTyped, sessionId: sid }),
    });
    assert.equal(typeRes.status, 200);

    const keyRes = await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Backspace', sessionId: sid }),
    });
    assert.equal(keyRes.status, 200);

    assert.ok(!logLines.join('\n').includes(secretTyped), 'remote/type text must never be logged');
  });

  it('supports Groq voice-prompt with language override and non-speech guard', async () => {
    await api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/chat` }),
    });
    await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sttProvider: 'groq',
        groqSttModel: 'whisper-large-v3-turbo',
        groqApiKey: 'TEST_FAKE_GROQ_INT_KEY_456',
        whisperLang: 'ko',
      }),
    });
    try {
      const wav = pcm16ToWav(Buffer.alloc(3200, 0), 16000, 1);
      nextMockOpenAiTranscript = '[BLANK_AUDIO]';
      lastMockOpenAiLanguage = null;
      const blocked = await api('/api/voice-prompt?lang=auto&mode=detailed', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wav),
      });
      assert.equal(blocked.status, 400);
      assert.equal(lastMockOpenAiLanguage, 'ko');

      nextMockOpenAiTranscript = '그록 테스트 질문';
      lastMockOpenAiLanguage = null;
      const okRes = await api('/api/voice-prompt?lang=auto&mode=detailed', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wav),
      });
      assert.equal(okRes.status, 200);
      assert.equal(lastMockOpenAiLanguage, 'ko');
      const okJson = (await okRes.json()) as {
        transcript: string;
        sttProvider: string;
        sttDurationMs: number;
      };
      assert.equal(okJson.transcript, '그록 테스트 질문');
      assert.equal(okJson.sttProvider, 'groq');
      assert.equal(typeof okJson.sttDurationMs, 'number');
    } finally {
      nextMockOpenAiTranscript = 'OpenAI test voice';
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sttProvider: 'local',
          whisperLang: 'auto',
          clearGroqApiKey: true,
        }),
      });
    }
  });

  it('requires auth on GET /api/prompt/progress and streams partial chunks while skipping progress-only text', async () => {
    const noAuth = await fetch(`http://127.0.0.1:${bridge.port}/api/prompt/progress`);
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(`http://127.0.0.1:${bridge.port}/api/prompt/progress`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(badAuth.status, 401);

    const openRes = await api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/streaming-claude` }),
    });
    assert.equal(openRes.status, 200);
    const { session } = (await openRes.json()) as { session: { sessionId: string } };
    const sid = session.sessionId;

    const observed: Array<{
      active: boolean;
      requestId: number;
      seq: number;
      text: string;
      done: boolean;
      phase: string;
      sessionId: string | null;
    }> = [];

    let promptDone = false;
    const promptPromise = api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Stream test', mode: 'detailed', profile: 'claude', sessionId: sid }),
    }).finally(() => {
      promptDone = true;
    });

    while (!promptDone) {
      const pRes = await api(`/api/prompt/progress?sessionId=${encodeURIComponent(sid)}`);
      assert.equal(pRes.status, 200);
      const snap = (await pRes.json()) as (typeof observed)[number];
      observed.push(snap);
      await new Promise((r) => setTimeout(r, 120));
    }

    const promptRes = await promptPromise;
    assert.equal(promptRes.status, 200);
    const promptJson = (await promptRes.json()) as {
      authRequired: boolean;
      sessionId: string;
      transcript: string;
      answer: string;
      pages: string[];
      sources: number | null;
      profile: string;
    };
    assert.equal(promptJson.authRequired, false);
    assert.equal(promptJson.transcript, 'Stream test');
    assert.ok(promptJson.answer.includes('Chunk one for Stream test. Chunk two arrives. Final word.'));
    assert.ok(Array.isArray(promptJson.pages) && promptJson.pages.length >= 1);

    // Must never leak progress-only status text ("답변 준비 중.") into partial snapshots
    for (const snap of observed) {
      assert.ok(!snap.text.includes('답변 준비 중'), `leaked progress text: ${snap.text}`);
    }

    // Must observe at least one active streaming partial with seq >= 1 before completion
    const activePartials = observed.filter((s) => s.active && !s.done && s.text.length > 0 && s.seq >= 1);
    assert.ok(
      activePartials.length >= 1,
      `expected active streaming partials, got: ${JSON.stringify(observed)}`,
    );
    const firstReqId = activePartials[0]!.requestId;

    // After completion, progress endpoint reports done=true, active=false with final text
    const afterRes = await api(`/api/prompt/progress?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(afterRes.status, 200);
    const afterSnap = (await afterRes.json()) as (typeof observed)[number];
    assert.equal(afterSnap.active, false);
    assert.equal(afterSnap.done, true);
    assert.equal(afterSnap.phase, 'done');
    assert.equal(afterSnap.requestId, firstReqId);
    assert.ok(afterSnap.text.includes('Final word.'));

    // Second request resets seq/text cleanly with incremented requestId (no leakage)
    const secondObserved: Array<(typeof observed)[number]> = [];
    let secondDone = false;
    const secondPromise = api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Second turn', mode: 'detailed', profile: 'claude', sessionId: sid }),
    }).finally(() => {
      secondDone = true;
    });
    while (!secondDone) {
      const pRes = await api(`/api/prompt/progress?sessionId=${encodeURIComponent(sid)}`);
      if (pRes.status === 200) {
        secondObserved.push((await pRes.json()) as (typeof observed)[number]);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const secondRes = await secondPromise;
    assert.equal(secondRes.status, 200);
    const secondActive = secondObserved.filter((s) => s.requestId > firstReqId);
    assert.ok(secondActive.length >= 1, 'second request must increment requestId');
    for (const s of secondActive) {
      assert.ok(!s.text.includes('Stream test'), `leaked previous turn text into second request: ${s.text}`);
    }
  });

  it('persists history deletions and per-site filtering via REST API', async () => {
    const before = (await (await api('/api/history?limit=50')).json()) as {
      items: Array<{ id: string; url: string }>;
    };
    assert.ok(before.items.length >= 2);
    const victimId = before.items[0]!.id;

    const delRes = await api(`/api/history/${encodeURIComponent(victimId)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await api(`/api/history/${encodeURIComponent(victimId)}`, { method: 'DELETE' })).status, 404);

    const afterDel = (await (await api('/api/history?limit=50')).json()) as {
      items: Array<{ id: string }>;
    };
    assert.ok(!afterDel.items.some((it) => it.id === victimId));

    const clearRes = (await (
      await api('/api/history/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ site: `${fixtureUrl}/chat` }),
      })
    ).json()) as { ok: boolean; deletedCount: number };
    assert.equal(clearRes.ok, true);
    assert.ok(clearRes.deletedCount >= 1);

    const afterClear = (await (await api(`/api/history?limit=50&site=${encodeURIComponent(fixtureUrl)}`)).json()) as {
      items: Array<{ id: string }>;
    };
    assert.equal(afterClear.items.length, 0);
  });
});

describe('Bridge site switching to a bookmarked portal (SSO redirect, failed and stalled navigation)', () => {
  const TOKEN = 'dummy-site-switch-test-token-6789';
  let fixtureServer: http.Server;
  let fixturePort = 0;
  let bridge: BridgeServerHandle;
  let tmpDir: string;
  const stalledResponses = new Set<http.ServerResponse>();

  interface SessionsPayload {
    sessions: Array<{ sessionId: string; url: string; active: boolean; profile: string; profileDisplay: string }>;
    activeSessionId: string | null;
  }
  interface OpenPayload extends SessionsPayload {
    session: { sessionId: string; url: string; profile: string; profileDisplay: string };
    reused: boolean;
    navigationWarning: string | null;
  }

  before(async () => {
    fixtureServer = http.createServer((req, res) => {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      if (pathname === '/portal-sso') {
        // Cross-host redirect, like an enterprise app -> external SSO/IdP host
        res.writeHead(302, { Location: `http://localhost:${fixturePort}/sso-idp?sp=tenant` });
        res.end();
        return;
      }
      if (pathname === '/portal-abort') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (pathname === '/portal-stall') {
        stalledResponses.add(res);
        res.write('<!doctype html><title>Work Portal loading</title><p>loading');
        return;
      }
      if (pathname === '/sso-idp') {
        res.end('<!doctype html><title>SSO Sign In</title><form><input name="j_username"><input name="j_password" type="password"></form>');
        return;
      }
      res.end('<!doctype html><title>Claude</title><p>claude-like</p>');
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fixtureServer.address();
    fixturePort = typeof addr === 'object' && addr ? addr.port : 0;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-switch-'));
    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir: path.join(tmpDir, 'data'),
      headless: true,
      browserAutostart: true,
      sttAdapter: 'mock',
      mockSttText: 'Mock voice question',
      sttProvider: 'local',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const fakeClock: KeepAliveClock = {
      now: () => 1_000_000,
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
    };
    bridge = await createBridgeServer(config, createLogger(() => {}), {
      keepAliveClock: fakeClock,
      navigationTimeoutMs: 2500,
    });

    const bmRes = await api('/api/bookmarks', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookmarks: [
          { id: 'portal-sso', name: 'Work Portal', url: `http://127.0.0.1:${fixturePort}/portal-sso`, profile: 'auto' },
          { id: 'portal-stall', name: 'Work Portal Stall', url: `http://127.0.0.1:${fixturePort}/portal-stall`, profile: 'auto' },
        ],
      }),
    });
    assert.equal(bmRes.status, 200);
  });

  after(async () => {
    await bridge?.close();
    for (const res of stalledResponses) res.destroy();
    fixtureServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => fixtureServer?.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(p: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${TOKEN}`);
    return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
  }

  async function openSession(url: string): Promise<Response> {
    return api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, activate: true }),
    });
  }

  async function resetToClaudeTab(): Promise<OpenPayload> {
    const list = (await (await api('/api/sessions')).json()) as SessionsPayload;
    for (const s of list.sessions) {
      await api(`/api/sessions/${encodeURIComponent(s.sessionId)}`, { method: 'DELETE' });
    }
    const res = await openSession(`http://127.0.0.1:${fixturePort}/claude`);
    assert.equal(res.status, 200);
    const claude = (await res.json()) as OpenPayload;
    assert.equal(claude.activeSessionId, claude.session.sessionId);
    return claude;
  }

  it('activates the new tab and labels it Work Portal when it redirects to an SSO host, and reuses it on re-select', async () => {
    const claude = await resetToClaudeTab();
    const portalUrl = `http://127.0.0.1:${fixturePort}/portal-sso`;
    const res = await openSession(portalUrl);
    assert.equal(res.status, 200);
    const opened = (await res.json()) as OpenPayload;
    assert.notEqual(opened.session.sessionId, claude.session.sessionId);
    assert.equal(opened.activeSessionId, opened.session.sessionId);
    assert.ok(opened.session.url.startsWith(`http://localhost:${fixturePort}/sso-idp`), opened.session.url);
    assert.equal(opened.session.profile, 'generic');
    assert.equal(opened.session.profileDisplay, 'Work Portal');
    const claudeRow = opened.sessions.find((s) => s.sessionId === claude.session.sessionId)!;
    assert.equal(claudeRow.active, false);
    assert.notEqual(claudeRow.profileDisplay, 'Work Portal');

    // Switch back to Claude, then pick the portal bookmark again: the parked SSO tab must be reused.
    await api(`/api/sessions/${encodeURIComponent(claude.session.sessionId)}/activate`, { method: 'POST' });
    const again = (await (await openSession(portalUrl)).json()) as OpenPayload;
    assert.equal(again.reused, true);
    assert.equal(again.session.sessionId, opened.session.sessionId);
    assert.equal(again.activeSessionId, opened.session.sessionId);
    assert.equal(again.sessions.length, 2);
  });

  it('returns 500, restores the Claude tab, and broadcasts sessions when portal navigation fails', async () => {
    const claude = await resetToClaudeTab();
    const ctrl = new AbortController();
    const sse = await fetch(`http://127.0.0.1:${bridge.port}/api/events?token=${encodeURIComponent(TOKEN)}`, {
      signal: ctrl.signal,
    });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    const sessionsEvents = () => sseText.split('event: sessions').length - 1;
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sseText += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();
    try {
      const deadline = Date.now() + 5000;
      while (sessionsEvents() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      const baseline = sessionsEvents();

      const res = await openSession(`http://127.0.0.1:${fixturePort}/portal-abort`);
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: string };
      assert.match(body.error, /ERR_ABORTED/);

      const list = (await (await api('/api/sessions')).json()) as SessionsPayload;
      assert.equal(list.activeSessionId, claude.session.sessionId);
      assert.equal(list.sessions.length, 1, 'failed blank tab must not linger');

      const waitUntil = Date.now() + 5000;
      while (sessionsEvents() <= baseline && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 25));
      assert.ok(sessionsEvents() > baseline, 'bridge must broadcast sessions after a failed open so clients resync');
      const lastEvent = sseText.slice(sseText.lastIndexOf('event: sessions'));
      const data = JSON.parse(lastEvent.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as SessionsPayload;
      assert.equal(data.activeSessionId, claude.session.sessionId);
    } finally {
      ctrl.abort();
      await pump;
    }
  });

  it('keeps a committed-but-stalled portal page as the active tab and reports success with a warning', async () => {
    const claude = await resetToClaudeTab();
    const res = await openSession(`http://127.0.0.1:${fixturePort}/portal-stall`);
    assert.equal(res.status, 200, 'bridge and client must agree on the active tab instead of 500 + silent switch');
    const opened = (await res.json()) as OpenPayload;
    assert.match(opened.navigationWarning ?? '', /Timeout/);
    assert.notEqual(opened.session.sessionId, claude.session.sessionId);
    assert.equal(opened.activeSessionId, opened.session.sessionId);
    assert.equal(opened.session.profileDisplay, 'Work Portal Stall');
    const status = (await (await api('/api/status')).json()) as { activeSessionId: string };
    assert.equal(status.activeSessionId, opened.session.sessionId);
  });
});
