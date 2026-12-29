import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CLICK_SUBMIT_FN } from '../src/dom-hook.js';
import { loadConfig, REPO_ROOT } from '../src/config.js';
import type { KeepAliveClock } from '../src/keepalive.js';
import { createLogger } from '../src/logger.js';
import type { SiteProfile } from '../src/profiles.js';
import { createBridgeServer, type BridgeServerHandle } from '../src/server.js';
import { pcm16ToWav } from '../src/wav.js';

const DUMMY_TOKEN = 'dummy-followup4-test-token-012345';

function makeFakeClock(): KeepAliveClock {
  return {
    now: () => 1_000_000,
    setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
  };
}

function buildIframeHostHtml(querySuffix: string): string {
  const src = `/iframe-keyup-chat${querySuffix}`;
  return `<!doctype html><html><body>
    <button id="outer-btn" type="button">Outer control</button>
    <iframe id="chat-frame" name="chat-frame" src="${src}" style="width:900px;height:600px;border:1px solid #ccc;"></iframe>
  </body></html>`;
}

function buildKeyupOnlyIframeChatHtml(opts: {
  delayMs: number;
  alwaysFail: boolean;
  noSubmitBtn: boolean;
}): string {
  return `<!doctype html><html><body>
    <div id="thread">
      <div class="user-message">Earlier question</div>
      <div class="bot-reply">Earlier assistant answer</div>
    </div>
    <div class="composer-bar">
      <custom-chat-textarea id="composer" tabindex="0">light-fallback</custom-chat-textarea>
      ${
        opts.noSubmitBtn
          ? ''
          : `<div id="send-div" role="button" class="sendControlDisabled"${opts.alwaysFail ? ' aria-disabled="true"' : ''} style="display:inline-block;width:56px;height:32px;">Send</div>`
      }
    </div>
    <script>
      class CustomChatTextarea extends HTMLElement {
        constructor() {
          super();
          const sr = this.attachShadow({ mode: 'open' });
          const ta = document.createElement('textarea');
          ta.className = 'inner-textarea';
          ta.style.width = '360px';
          ta.style.height = '64px';
          ta.style.display = 'block';
          sr.appendChild(ta);
        }
      }
      customElements.define('custom-chat-textarea', CustomChatTextarea);

      const composer = document.getElementById('composer');
      const innerTa = composer.shadowRoot.querySelector('textarea');
      const sendDiv = document.getElementById('send-div');
      const thread = document.getElementById('thread');
      const delayMs = ${opts.delayMs};
      const alwaysFail = ${opts.alwaysFail};
      const noSubmitBtn = ${opts.noSubmitBtn};

      document.body.dataset.trustedKeyupCount = '0';
      document.body.dataset.untrustedKeyupCount = '0';
      document.body.dataset.inputCount = '0';
      document.body.dataset.submitCount = '0';
      document.body.dataset.lastSubmittedRaw = '';
      const inc = (k) => { document.body.dataset[k] = String((Number(document.body.dataset[k]) || 0) + 1); };

      let enableTimer = null;

      function disableSend() {
        if (!sendDiv) return;
        sendDiv.className = 'sendControlDisabled';
        sendDiv.removeAttribute('tabindex');
        if (alwaysFail) sendDiv.setAttribute('aria-disabled', 'true');
      }

      function enableSend() {
        if (!sendDiv || alwaysFail) return;
        sendDiv.className = 'sendControl';
        sendDiv.setAttribute('tabindex', '0');
        sendDiv.removeAttribute('aria-disabled');
      }

      function appendTurn(exactText) {
        inc('submitCount');
        document.body.dataset.lastSubmittedRaw = exactText;
        const u = document.createElement('div');
        u.className = 'user-message';
        u.textContent = exactText;
        const b = document.createElement('div');
        b.className = 'bot-reply';
        b.textContent = 'Reply to: ' + exactText;
        thread.append(u, b);
        innerTa.value = '';
        if (enableTimer !== null) {
          clearTimeout(enableTimer);
          enableTimer = null;
        }
        disableSend();
      }

      // Intentionally ignore input/change events so only trusted keyup enables send.
      innerTa.addEventListener('input', () => {
        inc('inputCount');
      });

      innerTa.addEventListener('keyup', (e) => {
        if (!e.isTrusted) {
          inc('untrustedKeyupCount');
          return;
        }
        inc('trustedKeyupCount');
        if (alwaysFail || !sendDiv) return;
        if (enableTimer !== null) {
          clearTimeout(enableTimer);
          enableTimer = null;
        }
        if (innerTa.value.trim().length > 0) {
          if (delayMs > 0) {
            enableTimer = setTimeout(() => {
              enableTimer = null;
              if (innerTa.value.trim().length > 0) enableSend();
            }, delayMs);
          } else {
            enableSend();
          }
        } else {
          disableSend();
        }
      });

      innerTa.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && noSubmitBtn && !alwaysFail && innerTa.value.trim().length > 0) {
          e.preventDefault();
          appendTurn(innerTa.value);
        }
      });

      if (sendDiv) {
        sendDiv.addEventListener('click', () => {
          if (alwaysFail) return;
          if (sendDiv.className.toLowerCase().includes('disabled')) return;
          if (sendDiv.getAttribute('aria-disabled') === 'true') return;
          if (innerTa.value.trim().length === 0) return;
          appendTurn(innerTa.value);
        });
      }
    </script>
  </body></html>`;
}

describe('Follow-up 4: keyup-only send enablement, bounded wait, exact text, remote type, and clear submit failure', () => {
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

  async function getPageMatching(urlPart: string) {
    const ctx = bridge.browser['context'];
    assert.ok(ctx, 'browser context must exist');
    const match = ctx.pages().find((p) => !p.isClosed() && p.url().includes(urlPart));
    assert.ok(match, `expected page matching ${urlPart}`);
    return match;
  }

  function makeIframeShadowProfile(overrides: Partial<SiteProfile> = {}): SiteProfile {
    return {
      name: 'generic-keyup-shadow',
      displayName: 'Generic Keyup Shadow',
      urlPatterns: [`${fixtureUrl}/iframe-host*`],
      frame: '#chat-frame',
      shadow: true,
      input: ['custom-chat-textarea#composer'],
      submit: ['#send-div'],
      submitKey: 'Enter',
      submitWaitMs: 0,
      newChat: null,
      startUrl: null,
      response: ['.bot-reply'],
      ignore: ['button', '.sr-only'],
      auth: [],
      streamingIndicator: ['[aria-busy="true"]'],
      progressPatterns: [],
      completionSelectors: [],
      waitingSelectors: [],
      quietMs: 120,
      fallbackQuietMs: 180,
      timeoutMs: 8000,
      ...overrides,
    };
  }

  before(async () => {
    fixtureServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/iframe-host') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildIframeHostHtml(parsed.search));
        return;
      }
      if (parsed.pathname === '/iframe-keyup-chat') {
        const delayMs = Number(parsed.searchParams.get('delayMs') || 0);
        const alwaysFail = parsed.searchParams.get('alwaysFail') === '1';
        const noSubmitBtn = parsed.searchParams.get('noSubmitBtn') === '1';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildKeyupOnlyIframeChatHtml({ delayMs, alwaysFail, noSubmitBtn }));
        return;
      }
      if (parsed.pathname === '/disabled-probe') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <button id="b-attr" disabled style="width:40px;height:24px;">A</button>
          <div id="b-aria" role="button" aria-disabled="true" style="display:inline-block;width:40px;height:24px;">B</div>
          <div id="b-camel" role="button" class="sendControlDisabled" style="display:inline-block;width:40px;height:24px;">C</div>
          <div id="b-sub" role="button" class="btn-disabled-state" style="display:inline-block;width:40px;height:24px;">D</div>
          <div id="b-upper" role="button" class="ISDISABLED" style="display:inline-block;width:40px;height:24px;">E</div>
          <div id="b-enabled" role="button" class="sendControl" style="display:inline-block;width:40px;height:24px;">F</div>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>ok</body></html>');
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const fAddr = fixtureServer.address();
    const fPort = typeof fAddr === 'object' && fAddr ? fAddr.port : 0;
    fixtureUrl = `http://127.0.0.1:${fPort}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-followup4-'));
    const profilesDir = path.join(tmpDir, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'profiles', 'generic.json'), path.join(profilesDir, 'generic.json'));
    fs.writeFileSync(
      path.join(profilesDir, 'generic-keyup-shadow.json'),
      JSON.stringify({
        name: 'generic-keyup-shadow',
        displayName: 'Generic Keyup Shadow',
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
      mockSttText: '음성 테스트 질문 😀',
      promptMode: 'detailed',
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
      promptPresubmitTimeoutMs: 6000,
      promptReplyStartTimeoutMs: 6000,
    });
    const logger = createLogger((line) => logLines.push(line));
    bridge = await createBridgeServer(config, logger, { keepAliveClock: makeFakeClock() });
  });

  after(async () => {
    await bridge?.close();
    fixtureServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POST /api/text-prompt enables keyup-only shadow-DOM submit DIV with trusted key events for ASCII, Korean, emoji, and single chars', async () => {
    const prompts = [
      'Simple ASCII prompt',
      '안녕하세요 오늘 일정 알려줘',
      '테스트 😀🎉 👨‍👩‍👧‍👦',
      'x',
      '가',
      '😀',
    ];

    for (let i = 0; i < prompts.length; i += 1) {
      const prompt = prompts[i]!;
      const tag = `text-case-${i}`;
      const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=${tag}`);
      const page = await getPageMatching(`case=${tag}`);
      const iframe = page.frames().find((f) => f !== page.mainFrame());
      assert.ok(iframe, 'iframe must exist');
      await iframe.waitForSelector('custom-chat-textarea#composer');

      const res = await api('/api/text-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: prompt, mode: 'detailed', sessionId: sid }),
      });
      assert.equal(res.status, 200, `expected 200 for prompt #${i}`);
      const body = (await res.json()) as { authRequired: boolean; answer: string };
      assert.equal(body.authRequired, false);
      assert.equal(body.answer, `Reply to: ${prompt}`);

      const state = await iframe.evaluate(() => ({
        trustedKeyupCount: Number(document.body.dataset.trustedKeyupCount || 0),
        submitCount: Number(document.body.dataset.submitCount || 0),
        lastSubmittedRaw: document.body.dataset.lastSubmittedRaw || '',
        hostLightText: document.getElementById('composer')?.textContent ?? '',
        hostValue: (document.getElementById('composer') as unknown as { value?: unknown })?.value,
        userCount: document.querySelectorAll('.user-message').length,
      }));
      assert.ok(state.trustedKeyupCount >= 1, `expected trusted keyup for prompt #${i}`);
      assert.equal(state.submitCount, 1, `expected exactly 1 submission for prompt #${i}`);
      assert.equal(state.lastSubmittedRaw, prompt, `exact text mismatch for prompt #${i}`);
      assert.equal(state.hostLightText, 'light-fallback');
      assert.equal(state.hostValue, undefined);
      assert.equal(state.userCount, 2);
    }
  });

  it('sendPromptAndWait preserves multiline text ending in a newline without early submission', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=multiline-nl`);
    const page = await getPageMatching('case=multiline-nl');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const multiline = '첫 줄\n둘째 줄\n';
    const reply = await bridge.browser.sendPromptAndWait(
      multiline,
      makeIframeShadowProfile(),
      undefined,
      sid,
    );
    assert.equal(reply, `Reply to: ${multiline.trim()}`);

    const state = await iframe.evaluate(() => ({
      submitCount: Number(document.body.dataset.submitCount || 0),
      lastSubmittedRaw: document.body.dataset.lastSubmittedRaw || '',
      trustedKeyupCount: Number(document.body.dataset.trustedKeyupCount || 0),
    }));
    assert.equal(state.submitCount, 1);
    assert.equal(state.lastSubmittedRaw, multiline);
    assert.ok(state.trustedKeyupCount >= 1);
  });

  it('POST /api/voice-prompt works through the shared sendPromptAndWait path on keyup-only shadow-DOM iframe', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=voice-keyup`);
    const page = await getPageMatching('case=voice-keyup');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const wavBuf = pcm16ToWav(Buffer.alloc(6400, 1), 16000, 1);
    const res = await api(`/api/voice-prompt?mode=detailed&sessionId=${encodeURIComponent(sid)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(wavBuf),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { answer: string; transcript: string };
    assert.equal(body.transcript, '음성 테스트 질문 😀');
    assert.equal(body.answer, 'Reply to: 음성 테스트 질문 😀');

    const submitCount = await iframe.evaluate(() => Number(document.body.dataset.submitCount || 0));
    assert.equal(submitCount, 1);
  });

  it('waits (bounded) until keyup-enabled submit DIV becomes enabled asynchronously without duplicate submission', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=delayed-enable&delayMs=350`);
    const page = await getPageMatching('case=delayed-enable');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const prompt = '지연 활성화 버튼 테스트';
    const res = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: prompt, mode: 'detailed', sessionId: sid }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { answer: string };
    assert.equal(body.answer, `Reply to: ${prompt}`);

    const state = await iframe.evaluate(() => ({
      submitCount: Number(document.body.dataset.submitCount || 0),
      lastSubmittedRaw: document.body.dataset.lastSubmittedRaw || '',
    }));
    assert.equal(state.submitCount, 1);
    assert.equal(state.lastSubmittedRaw, prompt);
  });

  it('keeps profiles without a submit control working via Enter in the inner shadow textarea', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=no-submit&noSubmitBtn=1`);
    const page = await getPageMatching('case=no-submit');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const prompt = 'Enter 전용 프로필 테스트';
    const reply = await bridge.browser.sendPromptAndWait(
      prompt,
      makeIframeShadowProfile({ submit: [] }),
      undefined,
      sid,
    );
    assert.equal(reply, `Reply to: ${prompt}`);

    const state = await iframe.evaluate(() => ({
      submitCount: Number(document.body.dataset.submitCount || 0),
      lastSubmittedRaw: document.body.dataset.lastSubmittedRaw || '',
    }));
    assert.equal(state.submitCount, 1);
    assert.equal(state.lastSubmittedRaw, prompt);
  });

  it('fails clearly with 502 prompt_submit_failed without waiting for reply timeout when submission always fails, then recovers', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=always-fail&alwaysFail=1`);
    const page = await getPageMatching('case=always-fail');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    const t0 = Date.now();
    const failRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '실패 테스트', mode: 'detailed', sessionId: sid }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(failRes.status, 502);
    const failBody = (await failRes.json()) as { code: string; error: string };
    assert.equal(failBody.code, 'prompt_submit_failed');
    assert.match(failBody.error, /Failed to submit prompt/i);
    assert.ok(elapsed < 5500, `expected failure before replyStartTimeout (6000ms), got ${elapsed}ms`);

    const progress = (await (await api(`/api/prompt/progress?sessionId=${encodeURIComponent(sid)}`)).json()) as {
      phase: string;
      done: boolean;
    };
    assert.equal(progress.phase, 'error');
    assert.equal(progress.done, true);
    assert.equal(bridge.browser.hasAnyBusySession(), false);

    // Subsequent prompt on a working page succeeds cleanly.
    const okSid = await openSessionAt(`${fixtureUrl}/iframe-host?case=after-fail`);
    const okPage = await getPageMatching('case=after-fail');
    const okIframe = okPage.frames().find((f) => f !== okPage.mainFrame());
    assert.ok(okIframe);
    await okIframe.waitForSelector('custom-chat-textarea#composer');
    const okRes = await api('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '복구 성공', mode: 'detailed', sessionId: okSid }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { answer: string };
    assert.equal(okBody.answer, 'Reply to: 복구 성공');
  });

  it('remote/type nudges keyup-only shadow-DOM input without submitting, appends exact Korean/emoji/newline text, and remote/key Enter submits once', async () => {
    const sid = await openSessionAt(`${fixtureUrl}/iframe-host?case=remote-keyup&delayMs=250`);
    const page = await getPageMatching('case=remote-keyup');
    const iframe = page.frames().find((f) => f !== page.mainFrame());
    assert.ok(iframe, 'iframe must exist');
    await iframe.waitForSelector('custom-chat-textarea#composer');

    await page.evaluate(() => {
      (document.getElementById('outer-btn') as HTMLButtonElement).focus();
    });

    const part1 = 'REMOTE_SECRET_한글_😀\n';
    const part2 = 'REMOTE_SECRET_둘째줄\n';
    const logStart = logLines.length;

    const r1 = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: part1, sessionId: sid }),
    });
    assert.equal(r1.status, 200);

    const r2 = await api('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: part2, sessionId: sid }),
    });
    assert.equal(r2.status, 200);

    const mid = await iframe.evaluate(() => {
      const inner = document.getElementById('composer')!.shadowRoot!.querySelector('textarea')!;
      return {
        value: inner.value,
        submitCount: Number(document.body.dataset.submitCount || 0),
        trustedKeyupCount: Number(document.body.dataset.trustedKeyupCount || 0),
      };
    });
    assert.equal(mid.value, part1 + part2);
    assert.equal(mid.submitCount, 0, 'remote/type must not submit');
    assert.ok(mid.trustedKeyupCount >= 1);

    const kRes = await api('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'Enter', sessionId: sid }),
    });
    assert.equal(kRes.status, 200);

    const after = await iframe.evaluate(() => ({
      submitCount: Number(document.body.dataset.submitCount || 0),
      lastSubmittedRaw: document.body.dataset.lastSubmittedRaw || '',
      userCount: document.querySelectorAll('.user-message').length,
      botCount: document.querySelectorAll('.bot-reply').length,
    }));
    assert.equal(after.submitCount, 1);
    assert.equal(after.lastSubmittedRaw, part1 + part2);
    assert.equal(after.userCount, 2);
    assert.equal(after.botCount, 2);

    const recentLogs = logLines.slice(logStart).join('\n');
    assert.ok(!recentLogs.includes('REMOTE_SECRET_'), 'remote typed text must never appear in logs');
  });

  it('CLICK_SUBMIT_FN treats disabled attr, aria-disabled, and case-insensitive disabled class substrings as disabled', async () => {
    await openSessionAt(`${fixtureUrl}/disabled-probe?case=disabled-probe`);
    const page = await getPageMatching('disabled-probe');

    for (const sel of ['#b-attr', '#b-aria', '#b-camel', '#b-sub', '#b-upper']) {
      const res = await page.evaluate(CLICK_SUBMIT_FN, { selectors: [sel], useShadow: true });
      assert.equal(res.ok, false, `${sel} must not be clicked`);
      assert.equal(res.disabled, true, `${sel} must be detected as disabled`);
    }

    const enabledRes = await page.evaluate(CLICK_SUBMIT_FN, { selectors: ['#b-enabled'], useShadow: true });
    assert.equal(enabledRes.ok, true);
    assert.equal(enabledRes.selector, '#b-enabled');
  });
});
