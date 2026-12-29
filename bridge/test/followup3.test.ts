import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig, REPO_ROOT } from '../src/config.js';
import type { KeepAliveClock } from '../src/keepalive.js';
import { createLogger } from '../src/logger.js';
import { createBridgeServer, type BridgeServerHandle } from '../src/server.js';

const DUMMY_TOKEN = 'dummy-followup3-test-token-012345';

function makeFakeClock(): KeepAliveClock {
  return {
    now: () => 1_000_000,
    setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
  };
}

function buildIframeHostHtml(querySuffix: string): string {
  const src = `/iframe-chat${querySuffix}`;
  return `<!doctype html><html><body>
    <button id="outer-btn" type="button">Outer control</button>
    <iframe id="chat-frame" name="chat-frame" src="${src}" style="width:900px;height:600px;border:1px solid #ccc;"></iframe>
  </body></html>`;
}

function buildIframeChatHtml(opts: { inertDiv: boolean; enterSubmit: boolean }): string {
  return `<!doctype html><html><body>
    <div id="thread">
      <div class="user-message">Earlier question</div>
      <div class="bot-reply">Earlier assistant answer</div>
    </div>
    <div class="composer-bar">
      <custom-chat-textarea id="composer" tabindex="0">light-fallback</custom-chat-textarea>
      <div id="send-div" role="button" class="send-btn send-btn-disabled" style="display:inline-block;width:48px;height:32px;">Send</div>
    </div>
    <script>
      class CustomChatTextarea extends HTMLElement {
        constructor() {
          super();
          const sr = this.attachShadow({ mode: 'open' });
          const ta = document.createElement('textarea');
          ta.className = 'inner-textarea';
          ta.style.width = '320px';
          ta.style.height = '44px';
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
          if (${opts.enterSubmit} && innerTa.value.trim()) {
            appendTurn(innerTa.value.trim());
          }
        }
      });

      sendDiv.addEventListener('pointerdown', () => {
        inc('pointerDownCount');
      });

      sendDiv.addEventListener('click', () => {
        inc('clickCount');
        if (!${opts.inertDiv} && !sendDiv.classList.contains('send-btn-disabled') && innerTa.value.trim()) {
          appendTurn(innerTa.value.trim());
        }
      });
    </script>
  </body></html>`;
}

function buildNormalTextareaHtml(): string {
  return `<!doctype html><html><body>
    <textarea id="plain-ta" rows="4" cols="40"></textarea>
    <div id="status">idle</div>
    <script>
      const ta = document.getElementById('plain-ta');
      document.body.dataset.enterCount = '0';
      document.body.dataset.backspaceCount = '0';
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          document.body.dataset.enterCount = String((Number(document.body.dataset.enterCount) || 0) + 1);
        } else if (e.key === 'Backspace') {
          document.body.dataset.backspaceCount = String((Number(document.body.dataset.backspaceCount) || 0) + 1);
        }
      });
    </script>
  </body></html>`;
}

describe('Follow-up 3: remote input (remote/type, remote/key) and text-prompt with shadow-DOM iframe custom inputs', () => {
  let fixtureServer: http.Server;
  let fixtureUrl: string;
  let bridge: BridgeServerHandle;
  let tmpDir: string;
  const logLines: string[] = [];

  async function api(route: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${DUMMY_TOKEN}`);
    return fetch(`http://127.0.0.1:${bridge.port}${route}`, { ...init, headers });
  }

  async function openSessionAt(url: string): Promise<string> {
    const res = await api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, activate: true, forceNew: true }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { session: { sessionId: string } };
    return body.session.sessionId;
  }

  async function getPageForActiveOrUrl(urlPart: string) {
    const ctx = bridge.browser['context'];
    assert.ok(ctx, 'browser context must exist');
    const match = ctx.pages().find((p) => !p.isClosed() && p.url().includes(urlPart));
    assert.ok(match, `expected page matching ${urlPart}`);
    return match;
  }

  before(async () => {
    fixtureServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/iframe-host') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildIframeHostHtml(parsed.search));
        return;
      }
      if (parsed.pathname === '/iframe-chat') {
        const inertDiv = parsed.searchParams.get('inertDiv') === '1';
        const enterSubmit = parsed.searchParams.get('enterSubmit') === '1';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildIframeChatHtml({ inertDiv, enterSubmit }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildNormalTextareaHtml());
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const fAddr = fixtureServer.address();
    const fPort = typeof fAddr === 'object' && fAddr ? fAddr.port : 0;
    fixtureUrl = `http://127.0.0.1:${fPort}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-followup3-'));
    const profilesDir = path.join(tmpDir, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'profiles', 'generic.json'), path.join(profilesDir, 'generic.json'));
    fs.writeFileSync(
      path.join(profilesDir, 'generic-iframe-shadow.json'),
      JSON.stringify({
        name: 'generic-iframe-shadow',
        displayName: 'Generic Iframe Shadow',
        urlPatterns: [`${fixtureUrl}/iframe-host*`],
        frame: '#chat-frame',
        shadow: true,
        input: ['custom-chat-textarea#composer'],
        submit: ['#send-div'],
        submitKey: 'Enter',
        submitWaitMs: 0,
        newChat: null,
        response: ['.bot-reply'],
        ignore: ['button', '.sr-only'],
        auth: [],
        streamingIndicator: ['[aria-busy="true"]'],
        quietMs: 120,
        fallbackQuietMs: 180,
        timeoutMs: 8000,
      }),
      'utf8',
    );

    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: DUMMY_TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'browser-profile'),
      dataDir: path.join(tmpDir, 'data'),
      profilesDir,
      headless: true,
      browserAutostart: true,
      sttAdapter: 'mock',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
      promptPresubmitTimeoutMs: 4000,
      promptReplyStartTimeoutMs: 4000,
    });
    const logger = createLogger((line) => logLines.push(line));
    bridge = await createBridgeServer(config, logger, { keepAliveClock: makeFakeClock() });
  });

  after(async () => {
    await bridge?.close();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('remoteType inserts text into shadow inner textarea inside iframe when focus is on the custom-element host', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=host-focus`);
    const page = await getPageForActiveOrUrl('case=host-focus');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    // Focus the custom-element host itself, NOT the inner shadow textarea
    await iframe.evaluate(() => {
      const host = document.getElementById('composer') as HTMLElement;
      host.focus();
    });

    const sentinel = 'REMOTE_TYPE_HOST_FOCUS_SECRET_111';
    const logStart = logLines.length;
    const typeRes = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: sentinel, sessionId: sid }),
    });
    assert.equal(typeRes.status, 200);

    const state = await iframe.evaluate(() => {
      const host = document.getElementById('composer')!;
      const inner = host.shadowRoot!.querySelector('textarea')!;
      const sendDiv = document.getElementById('send-div')!;
      return {
        lightText: host.textContent,
        innerValue: inner.value,
        sendDisabled: sendDiv.classList.contains('send-btn-disabled'),
        inputCount: Number(document.body.dataset.inputCount || 0),
      };
    });
    assert.equal(state.lightText, 'light-fallback', 'must not overwrite light DOM');
    assert.equal(state.innerValue, sentinel);
    assert.equal(state.sendDisabled, false, 'composed input event must enable DIV submit');
    assert.ok(state.inputCount >= 1);

    const recentLogs = logLines.slice(logStart).join('\n');
    assert.ok(recentLogs.includes('/api/remote/type'));
    assert.ok(recentLogs.includes('readBackLength'));
    assert.ok(!recentLogs.includes(sentinel), 'typed text must never appear in debug logs');
  });

  it('remoteType when outer button or nothing is focused retargets to iframe shadow input, appends sequentially, and remoteKey Enter submits to existing conversation', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=blur-and-submit`);
    const page = await getPageForActiveOrUrl('case=blur-and-submit');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    // Focus outer page button (nothing editable focused inside iframe)
    await page.evaluate(() => {
      (document.getElementById('outer-btn') as HTMLButtonElement).focus();
    });

    const part1 = 'REMOTE_SEQ_ONE_';
    const part2 = 'TWO_SECRET_222';
    const logStart = logLines.length;

    const type1 = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: part1, sessionId: sid }),
    });
    assert.equal(type1.status, 200);

    const type2 = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: part2, sessionId: sid }),
    });
    assert.equal(type2.status, 200);

    const midState = await iframe.evaluate(() => {
      const inner = document.getElementById('composer')!.shadowRoot!.querySelector('textarea')!;
      return { value: inner.value };
    });
    assert.equal(midState.value, part1 + part2);

    // Blur everything on outer page before pressing Enter
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });

    const keyRes = await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Enter', sessionId: sid }),
    });
    assert.equal(keyRes.status, 200);

    const afterState = await iframe.evaluate(() => ({
      userCount: document.querySelectorAll('.user-message').length,
      botCount: document.querySelectorAll('.bot-reply').length,
      lastUser: Array.from(document.querySelectorAll('.user-message')).at(-1)?.textContent ?? '',
      lastBot: Array.from(document.querySelectorAll('.bot-reply')).at(-1)?.textContent ?? '',
      innerValue: document.getElementById('composer')!.shadowRoot!.querySelector('textarea')!.value,
      pointerDownCount: Number(document.body.dataset.pointerDownCount || 0),
      clickCount: Number(document.body.dataset.clickCount || 0),
    }));
    assert.equal(afterState.userCount, 2);
    assert.equal(afterState.botCount, 2);
    assert.equal(afterState.lastUser, part1 + part2);
    assert.equal(afterState.lastBot, `Reply to: ${part1 + part2}`);
    assert.equal(afterState.innerValue, '');
    assert.ok(afterState.pointerDownCount >= 1);
    assert.ok(afterState.clickCount >= 1);

    const recentLogs = logLines.slice(logStart).join('\n');
    assert.ok(recentLogs.includes('/api/remote/type'));
    assert.ok(recentLogs.includes('/api/remote/key'));
    assert.ok(recentLogs.includes('submitMethod'));
    assert.ok(!recentLogs.includes(part1), 'typed text part 1 must never appear in debug logs');
    assert.ok(!recentLogs.includes(part2), 'typed text part 2 must never appear in debug logs');
  });

  it('remoteKey Enter falls back to inner shadow textarea Enter when DIV submit click is inert', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=inert&inertDiv=1&enterSubmit=1`);
    const page = await getPageForActiveOrUrl('case=inert');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const prompt = 'REMOTE_KEY_FALLBACK_333';
    const typeRes = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: prompt, sessionId: sid }),
    });
    assert.equal(typeRes.status, 200);

    const logStart = logLines.length;
    const keyRes = await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Enter', sessionId: sid }),
    });
    assert.equal(keyRes.status, 200);

    const afterState = await iframe.evaluate(() => ({
      userCount: document.querySelectorAll('.user-message').length,
      lastUser: Array.from(document.querySelectorAll('.user-message')).at(-1)?.textContent ?? '',
      enterCount: Number(document.body.dataset.enterCount || 0),
    }));
    assert.equal(afterState.userCount, 2);
    assert.equal(afterState.lastUser, prompt);
    assert.ok(afterState.enterCount >= 1);

    const recentLogs = logLines.slice(logStart).join('\n');
    assert.ok(recentLogs.includes('keyboard-fallback:Enter'));
    assert.ok(!recentLogs.includes(prompt));
  });

  it('POST /api/text-prompt appends to an existing conversation on the iframe custom-element fixture', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=text-prompt`);
    const page = await getPageForActiveOrUrl('case=text-prompt');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const text = 'Text prompt follow-up message';
    const res = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, mode: 'detailed', sessionId: sid }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { authRequired: boolean; answer: string };
    assert.equal(body.authRequired, false);
    assert.equal(body.answer, `Reply to: ${text}`);

    const counts = await iframe.evaluate(() => ({
      userCount: document.querySelectorAll('.user-message').length,
      botCount: document.querySelectorAll('.bot-reply').length,
    }));
    assert.equal(counts.userCount, 2);
    assert.equal(counts.botCount, 2);
  });

  it('preserves existing remoteType and remoteKey behavior on ordinary textarea pages', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/normal-textarea?case=plain`);
    const page = await getPageForActiveOrUrl('/normal-textarea');
    await page.waitForSelector('#plain-ta');

    // Focus nothing -> remoteType focuses textarea and inserts text
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });
    const res1 = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', sessionId: sid }),
    });
    assert.equal(res1.status, 200);

    // Focused ordinary textarea -> Enter inserts newline, Backspace deletes it, type appends
    await page.evaluate(() => {
      (document.getElementById('plain-ta') as HTMLTextAreaElement).focus();
    });
    await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Enter', sessionId: sid }),
    });
    const afterEnter = await page.evaluate(() => ({
      value: (document.getElementById('plain-ta') as HTMLTextAreaElement).value,
      enterCount: Number(document.body.dataset.enterCount || 0),
    }));
    assert.equal(afterEnter.value, 'hello\n');
    assert.equal(afterEnter.enterCount, 1);

    await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Backspace', sessionId: sid }),
    });
    await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '!', sessionId: sid }),
    });
    const finalState = await page.evaluate(() => ({
      value: (document.getElementById('plain-ta') as HTMLTextAreaElement).value,
      backspaceCount: Number(document.body.dataset.backspaceCount || 0),
    }));
    assert.equal(finalState.value, 'hello!');
    assert.equal(finalState.backspaceCount, 1);
  });
});
