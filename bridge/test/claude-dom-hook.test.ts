import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'patchright';
import { REPO_ROOT } from '../src/config.js';
import {
  DISPOSE_SNAPSHOT_FN,
  DOM_HELPERS_JS,
  POLL_REPLY_FN,
  TAKE_SNAPSHOT_FN,
} from '../src/dom-hook.js';
import { loadBuiltInProfiles, loadProfiles } from '../src/profiles.js';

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
  throw new Error(
    `Failed to launch headless browser for claude-dom-hook tests: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

describe('Claude DOM hook visibility, loading, and extraction', () => {
  let browser: Browser;
  const profilesDir = path.join(REPO_ROOT, 'profiles');
  const claudeProfile = loadBuiltInProfiles(profilesDir).find((p) => p.name === 'claude')!;

  before(async () => {
    assert.ok(claudeProfile, 'built-in claude profile must exist');
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    await browser?.close();
  });

  it('configures built-in claude.json and custom claude-ai.json (if present) with updated selectors', () => {
    assert.equal(claudeProfile.response[0], '[data-testid="assistant-message"]');
    assert.ok(claudeProfile.response.includes('.font-claude-response'));
    assert.ok(claudeProfile.response.includes('.font-claude-message'));
    assert.ok(claudeProfile.input.includes('[data-testid="chat-input"]'));
    assert.ok(claudeProfile.input.includes('div[contenteditable="true"].ProseMirror'));
    for (const ignored of [
      'button',
      'svg',
      '[data-testid="action-bar"]',
      '.sr-only',
      '[data-testid="TurnStatus"]',
      '.cds-message-actions-outset',
      '[data-testid="response-status-announcer"]',
    ]) {
      assert.ok(claudeProfile.ignore.includes(ignored), `claude.json missing ignore selector ${ignored}`);
    }

    const customPath = path.join(profilesDir, 'custom', 'claude-ai.json');
    if (fs.existsSync(customPath)) {
      const custom = loadProfiles(profilesDir).find((p) => p.name === 'claude-ai');
      assert.ok(custom, 'claude-ai custom profile should load cleanly');
      assert.ok(custom.urlPatterns.length > 0, 'claude-ai urlPatterns must be preserved');
      assert.equal(custom.response[0], '[data-testid="assistant-message"]');
      assert.ok(custom.response.includes('.font-claude-response'));
      assert.ok(custom.response.includes('.font-claude-message'));
      assert.ok(custom.input.includes('[data-testid="chat-input"]'));
      assert.ok(custom.input.includes('div[contenteditable="true"].ProseMirror'));
      for (const ignored of [
        'button',
        'svg',
        '[data-testid="action-bar"]',
        '.sr-only',
        '[data-testid="TurnStatus"]',
        '.cds-message-actions-outset',
        '[data-testid="response-status-announcer"]',
      ]) {
        assert.ok(custom.ignore.includes(ignored), `claude-ai.json missing ignore selector ${ignored}`);
      }
    }
  });

  it('does not stall loading on completed Claude turn with sr-only role=status and excludes noise text', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html>
<html>
<head>
  <style>
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0px, 0px, 0px, 0px);
      white-space: nowrap;
      border-width: 0;
    }
    [data-testid="assistant-message"],
    .standard-markdown,
    [data-testid="TurnStatus"],
    .cds-message-actions-outset {
      display: block;
    }
  </style>
</head>
<body>
  <main id="chat"></main>
  <div data-testid="response-status-announcer" role="status" aria-live="polite" class="sr-only"></div>
</body>
</html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: claudeProfile.response,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
        streamingSelectors: claudeProfile.streamingIndicator,
      });

      await page.evaluate(() => {
        const main = document.getElementById('chat')!;
        main.innerHTML = `
          <div data-testid="assistant-message" data-is-streaming="false">
            <h3 class="sr-only">Claude 응답: 테스트 질문</h3>
            <div data-testid="TurnStatus" data-state="done">
              <span>…답변 준비 중.</span>
              <span class="sr-only" role="status" aria-live="polite"></span>
            </div>
            <div class="standard-markdown">
              <p>실제 클로드 답변 내용입니다.</p>
            </div>
            <div class="cds-message-actions-outset">2분 전 오전 11:09</div>
          </div>
        `;
      });

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: claudeProfile.response,
        streamingSelectors: claudeProfile.streamingIndicator,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        snapshot,
        promptText: '테스트 질문',
        progressPatterns: claudeProfile.progressPatterns,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
      });

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(polled.loading, false);
      assert.equal(polled.streaming, false);
      assert.equal(polled.progress, false);
      assert.equal(polled.source, '[data-testid="assistant-message"]');
      assert.equal(polled.text, '실제 클로드 답변 내용입니다.');
      assert.ok(!polled.text.includes('Claude 응답'));
      assert.ok(!polled.text.includes('답변 준비 중'));
      assert.ok(!polled.text.includes('오전 11:09'));
    } finally {
      await page.close();
    }
  });

  it('keeps loading=true while Claude is actively streaming and clears it when done', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html>
<html>
<head>
  <style>
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0px, 0px, 0px, 0px);
      white-space: nowrap;
    }
    button { display: inline-block; width: 80px; height: 32px; }
  </style>
</head>
<body>
  <main id="chat"></main>
  <div data-testid="response-status-announcer" role="status" aria-live="polite" class="sr-only"></div>
</body>
</html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: claudeProfile.response,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
        streamingSelectors: claudeProfile.streamingIndicator,
      });

      await page.evaluate(() => {
        document.getElementById('chat')!.innerHTML = `
          <div id="turn" data-testid="assistant-message" data-is-streaming="true">
            <div data-testid="TurnStatus" data-state="streaming">
              <span class="sr-only" role="status" aria-live="polite"></span>
            </div>
            <div class="standard-markdown"><p>스트리밍 중...</p></div>
          </div>
          <button id="stop-btn" type="button" aria-label="Stop response">Stop</button>
        `;
      });

      const whileStreaming = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: claudeProfile.response,
        streamingSelectors: claudeProfile.streamingIndicator,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        snapshot,
        promptText: '질문',
        progressPatterns: claudeProfile.progressPatterns,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
      });
      assert.equal(whileStreaming.loading, true);
      assert.equal(whileStreaming.streaming, true);

      await page.evaluate(() => {
        const turn = document.getElementById('turn')!;
        turn.setAttribute('data-is-streaming', 'false');
        turn.querySelector('[data-testid="TurnStatus"]')!.setAttribute('data-state', 'done');
        document.getElementById('stop-btn')?.remove();
      });

      const afterDone = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: claudeProfile.response,
        streamingSelectors: claudeProfile.streamingIndicator,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        snapshot,
        promptText: '질문',
        progressPatterns: claudeProfile.progressPatterns,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
      });

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(afterDone.loading, false);
      assert.equal(afterDone.streaming, false);
    } finally {
      await page.close();
    }
  });

  it('treats visually hidden status elements without .sr-only as not visible and not loading', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html>
<html>
<body>
  <main id="chat"></main>
</body>
</html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: claudeProfile.response,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
        streamingSelectors: claudeProfile.streamingIndicator,
      });

      await page.evaluate(() => {
        document.getElementById('chat')!.innerHTML = `
          <div data-testid="assistant-message" data-is-streaming="false">
            <p>완료된 답변</p>
            <span id="h-clip" role="status" aria-live="polite" style="position:absolute;clip:rect(0px, 0px, 0px, 0px);width:1px;height:1px;"></span>
            <span id="h-clip-path" role="status" aria-live="polite" style="display:block;clip-path:inset(50%);width:20px;height:20px;"></span>
            <span id="h-1x1" role="status" aria-live="polite" style="position:absolute;width:1px;height:1px;overflow:hidden;"></span>
          </div>
        `;
      });

      const checks = await page.evaluate((helpersSrc) => {
        const fn = new Function(`${helpersSrc}
          return ['h-clip', 'h-clip-path', 'h-1x1'].map((id) => {
            const el = document.getElementById(id);
            return {
              id,
              visible: evwtIsVisible(el),
              statusWaiting: evwtIsStatusWaitingElement(el),
            };
          });
        `);
        return fn();
      }, DOM_HELPERS_JS);

      for (const c of checks) {
        assert.equal(c.visible, false, `${c.id} should not be visible`);
        assert.equal(c.statusWaiting, false, `${c.id} should not be active status waiting`);
      }

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: claudeProfile.response,
        streamingSelectors: claudeProfile.streamingIndicator,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        snapshot,
        promptText: '질문',
        progressPatterns: claudeProfile.progressPatterns,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
      assert.equal(polled.loading, false);
      assert.equal(polled.streaming, false);

      // Stub check for clip: rect(0, 0, 0, 0) without px suffix via real DOM_HELPERS_JS
      const stubCheck = new Function(`
        const window = {
          getComputedStyle() {
            return {
              display: 'block',
              visibility: 'visible',
              opacity: '1',
              clip: 'rect(0, 0, 0, 0)',
              clipPath: 'none',
              position: 'absolute',
              overflow: 'visible',
            };
          },
        };
        ${DOM_HELPERS_JS}
        const el = {
          nodeType: 1,
          tagName: 'SPAN',
          classList: { contains: () => false },
          matches: () => false,
          getAttribute: (k) => (k === 'role' ? 'status' : ''),
          hasAttribute: () => false,
          getBoundingClientRect: () => ({ width: 1, height: 1 }),
          parentElement: null,
          getRootNode: () => null,
          textContent: '',
        };
        return {
          visible: evwtIsVisible(el),
          statusWaiting: evwtIsStatusWaitingElement(el),
        };
      `)() as { visible: boolean; statusWaiting: boolean };
      assert.equal(stubCheck.visible, false);
      assert.equal(stubCheck.statusWaiting, false);
    } finally {
      await page.close();
    }
  });

  it('still treats genuinely visible status and progressbar elements as loading', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html>
<html>
<body>
  <main id="chat"></main>
</body>
</html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: claudeProfile.response,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
        streamingSelectors: claudeProfile.streamingIndicator,
      });

      await page.evaluate(() => {
        document.getElementById('chat')!.innerHTML = `
          <div data-testid="assistant-message" data-is-streaming="false">
            <p>처리 중</p>
            <div id="vis-status" role="status" style="display:block;width:200px;height:24px;">Working...</div>
            <div id="vis-progress" role="progressbar" style="display:block;width:20px;height:20px;"></div>
          </div>
        `;
      });

      const visChecks = await page.evaluate((helpersSrc) => {
        const fn = new Function(`${helpersSrc}
          const st = document.getElementById('vis-status');
          const pr = document.getElementById('vis-progress');
          return {
            statusVisible: evwtIsVisible(st),
            statusWaiting: evwtIsStatusWaitingElement(st),
            progressVisible: evwtIsVisible(pr),
          };
        `);
        return fn();
      }, DOM_HELPERS_JS);
      assert.equal(visChecks.statusVisible, true);
      assert.equal(visChecks.statusWaiting, true);
      assert.equal(visChecks.progressVisible, true);

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: claudeProfile.response,
        streamingSelectors: claudeProfile.streamingIndicator,
        ignoreSelectors: claudeProfile.ignore,
        useShadow: claudeProfile.shadow !== false,
        snapshot,
        promptText: '질문',
        progressPatterns: claudeProfile.progressPatterns,
        completionSelectors: claudeProfile.completionSelectors,
        waitingSelectors: claudeProfile.waitingSelectors,
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
      assert.equal(polled.loading, true);
      assert.equal(polled.streaming, true);
    } finally {
      await page.close();
    }
  });

  it('evwtExtractText skips .sr-only even with empty ignore list and respects profile ignores', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html>
<html>
<body>
  <div id="msg" data-testid="assistant-message" data-is-streaming="false">
    <h3 class="sr-only">Claude 응답: 질문 내용</h3>
    <div data-testid="TurnStatus" data-state="done">
      <span>…답변 준비 중.</span>
      <span class="sr-only" role="status" aria-live="polite"></span>
    </div>
    <div class="standard-markdown"><p>핵심 답변 문장입니다.</p></div>
    <div class="cds-message-actions-outset">2분 전 오전 11:09</div>
  </div>
</body>
</html>`);

      const extracted = await page.evaluate(
        ({ helpersSrc, ignores }) => {
          const fn = new Function('ignores', `${helpersSrc}
            const el = document.getElementById('msg');
            return {
              emptyIgnore: evwtExtractText(el, [], []),
              profileIgnore: evwtExtractText(el, ignores, []),
            };
          `);
          return fn(ignores);
        },
        { helpersSrc: DOM_HELPERS_JS, ignores: claudeProfile.ignore },
      );

      assert.ok(!extracted.emptyIgnore.includes('Claude 응답'));
      assert.ok(extracted.emptyIgnore.includes('핵심 답변 문장입니다.'));
      assert.equal(extracted.profileIgnore, '핵심 답변 문장입니다.');
    } finally {
      await page.close();
    }
  });
});
