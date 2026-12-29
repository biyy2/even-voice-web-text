import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type BrowserContext } from 'patchright';
import { BrowserController } from '../src/browser.js';
import { loadConfig } from '../src/config.js';
import {
  DISPOSE_SNAPSHOT_FN,
  POLL_REPLY_FN,
  TAKE_SNAPSHOT_FN,
} from '../src/dom-hook.js';
import { createLogger } from '../src/logger.js';
import type { SiteProfile } from '../src/profiles.js';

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
    `Failed to launch headless browser for completion-detection tests: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

function makeTestProfile(overrides: Partial<SiteProfile> = {}): SiteProfile {
  return {
    name: 'generic-action-bar',
    displayName: 'Generic Action Bar',
    urlPatterns: ['https://example.test/*'],
    frame: null,
    shadow: true,
    input: ['#prompt-input', 'textarea'],
    submit: ['#send-btn'],
    submitKey: 'Enter',
    submitWaitMs: 0,
    newChat: null,
    startUrl: null,
    response: ['.reply-body', '.reply-text'],
    ignore: ['button', '.action-bar', '.user-turn', '.sr-only'],
    auth: [],
    streamingIndicator: ['[aria-busy="true"]', '[role="progressbar"]', 'button[aria-label*="Stop" i]'],
    progressPatterns: [],
    completionSelectors: ['.action-btn', '.copy-btn', '.retry-btn'],
    waitingSelectors: ['.typing-dots', '[role="progressbar"]'],
    quietMs: 150,
    fallbackQuietMs: 10000,
    timeoutMs: 12000,
    ...overrides,
  };
}

function buildSiblingWrapperHtml(): string {
  return `<!doctype html><html><head><style>
    div, span, button { display: block; }
    button { width: 48px; height: 28px; }
  </style></head><body>
    <main id="app">
      <div id="thread">
        <div class="turn-group" id="group-1">
          <div class="user-turn">First question</div>
          <div class="bot-turn-group">
            <div class="turn-shell">
              <div class="turn-card">
                <div class="reply-outer">
                  <div class="reply-content-wrap">
                    <div class="reply-body">
                      <span class="reply-text">First completed answer.</span>
                    </div>
                  </div>
                </div>
                <div class="widgets-wrapper">
                  <div class="widgets-inner" id="action-bar">
                    <button type="button" class="action-btn copy-btn">Copy</button>
                    <button type="button" class="action-btn retry-btn">Retry</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="composer">
        <textarea id="prompt-input"></textarea>
        <button id="send-btn" type="button">Send</button>
      </div>
    </main>
  </body></html>`;
}

describe('Completion detection for moved, recreated, and sibling action bars', () => {
  let browser: Browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    await browser?.close();
  });

  it('detects completion when a reused action-bar node moves to the newest reply in a 3-level-up sibling wrapper', async () => {
    const page = await browser.newPage();
    const profile = makeTestProfile();
    try {
      await page.setContent(buildSiblingWrapperHtml());

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: profile.response,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
        streamingSelectors: profile.streamingIndicator,
      });

      const pollArgs = {
        responseSelectors: profile.response,
        streamingSelectors: profile.streamingIndicator,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        snapshot,
        promptText: 'Second question',
        progressPatterns: profile.progressPatterns,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
      };

      // Before new reply appears, old action bar on Turn 1 must not complete anything
      const beforeReply = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(beforeReply.text, '');
      assert.equal(beforeReply.completionDetected, false);

      // Append Turn 2 while leaving the old action bar on Turn 1
      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const g2 = document.createElement('div');
        g2.className = 'turn-group';
        g2.id = 'group-2';
        g2.innerHTML = `
          <div class="user-turn">Second question</div>
          <div class="bot-turn-group">
            <div class="turn-shell">
              <div class="turn-card" id="card-2">
                <div class="reply-outer">
                  <div class="reply-content-wrap">
                    <div class="reply-body">
                      <span class="reply-text">Second answer still streaming...</span>
                    </div>
                  </div>
                </div>
                <div class="widgets-wrapper" id="widgets-2"></div>
              </div>
            </div>
          </div>
        `;
        thread.appendChild(g2);
      });

      const whileGenerating = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(whileGenerating.text, 'Second answer still streaming...');
      assert.equal(whileGenerating.completionDetected, false);

      // Move the EXACT SAME action-bar DOM node to Turn 2 (total button count remains 2)
      const nodeStats = await page.evaluate(() => {
        const bar = document.getElementById('action-bar')!;
        const firstBtn = bar.querySelector('.copy-btn')!;
        (window as unknown as Record<string, unknown>).__origBtn = firstBtn;
        document.getElementById('widgets-2')!.appendChild(bar);
        document.querySelector('#group-2 .reply-text')!.textContent = 'Second answer finished cleanly.';
        return {
          totalButtons: document.querySelectorAll('.action-btn').length,
          sameNode: document.querySelector('.copy-btn') === (window as unknown as Record<string, unknown>).__origBtn,
        };
      });
      assert.equal(nodeStats.totalButtons, 2);
      assert.equal(nodeStats.sameNode, true);

      const afterMove = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterMove.text, 'Second answer finished cleanly.');
      assert.equal(afterMove.loading, false);
      assert.equal(afterMove.completionDetected, true);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('detects completion when the action-bar node is recreated on the newest reply with unchanged total count', async () => {
    const page = await browser.newPage();
    const profile = makeTestProfile();
    try {
      await page.setContent(buildSiblingWrapperHtml());

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: profile.response,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
        streamingSelectors: profile.streamingIndicator,
      });

      const pollArgs = {
        responseSelectors: profile.response,
        streamingSelectors: profile.streamingIndicator,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        snapshot,
        promptText: 'Second question',
        progressPatterns: profile.progressPatterns,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
      };

      // Turn 2 appears while Turn 1 still holds the old action bar
      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const g2 = document.createElement('div');
        g2.className = 'turn-group';
        g2.id = 'group-2';
        g2.innerHTML = `
          <div class="user-turn">Second question</div>
          <div class="bot-turn-group">
            <div class="turn-shell">
              <div class="turn-card">
                <div class="reply-outer">
                  <div class="reply-content-wrap">
                    <div class="reply-body">
                      <span class="reply-text">Recreated bar test reply.</span>
                    </div>
                  </div>
                </div>
                <div class="widgets-wrapper" id="widgets-2"></div>
              </div>
            </div>
          </div>
        `;
        thread.appendChild(g2);
      });

      const beforeRecreate = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(beforeRecreate.text, 'Recreated bar test reply.');
      assert.equal(beforeRecreate.completionDetected, false);

      // Remove Turn 1 action bar and create a brand-new action bar in Turn 2 (total count unchanged)
      const countStats = await page.evaluate(() => {
        const oldBar = document.getElementById('action-bar')!;
        const oldBtn = oldBar.querySelector('.copy-btn')!;
        (window as unknown as Record<string, unknown>).__oldBtn = oldBtn;
        oldBar.remove();
        const newBar = document.createElement('div');
        newBar.className = 'widgets-inner';
        newBar.innerHTML = `
          <button type="button" class="action-btn copy-btn">Copy</button>
          <button type="button" class="action-btn retry-btn">Retry</button>
        `;
        document.getElementById('widgets-2')!.appendChild(newBar);
        return {
          totalButtons: document.querySelectorAll('.action-btn').length,
          sameNode: document.querySelector('.copy-btn') === (window as unknown as Record<string, unknown>).__oldBtn,
        };
      });
      assert.equal(countStats.totalButtons, 2);
      assert.equal(countStats.sameNode, false);

      const afterRecreate = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterRecreate.loading, false);
      assert.equal(afterRecreate.completionDetected, true);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('detects completion controls placed as adjacent following siblings for both reused and recreated nodes', async () => {
    const page = await browser.newPage();
    const profile = makeTestProfile({ response: ['.reply-item'], completionSelectors: ['.footer-bar .action-btn', '.direct-copy-btn'] });
    try {
      await page.setContent(`<!doctype html><html><head><style>
        div, button { display: block; }
        button { width: 48px; height: 24px; }
      </style></head><body>
        <main id="thread">
          <div class="reply-item" id="r1">First answer</div>
          <div class="footer-bar" id="shared-footer"><button type="button" class="action-btn">Copy</button></div>
        </main>
        <textarea id="prompt-input"></textarea>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: profile.response,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
        streamingSelectors: profile.streamingIndicator,
      });

      const pollArgs = {
        responseSelectors: profile.response,
        streamingSelectors: profile.streamingIndicator,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        snapshot,
        promptText: 'Next question',
        progressPatterns: [],
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
      };

      // Append Turn 2 after the old footer bar (old footer remains between r1 and r2)
      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const r2 = document.createElement('div');
        r2.className = 'reply-item';
        r2.id = 'r2';
        r2.textContent = 'Second answer generating';
        thread.appendChild(r2);
      });

      const whileOldBetween = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(whileOldBetween.text, 'Second answer generating');
      assert.equal(whileOldBetween.completionDetected, false);

      // Move reused footer bar to become nextElementSibling of r2
      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const footer = document.getElementById('shared-footer')!;
        thread.appendChild(footer);
      });

      const afterSiblingMove = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterSiblingMove.completionDetected, true);

      // Replace footer with a direct button completion control right after r2
      await page.evaluate(() => {
        document.getElementById('shared-footer')!.remove();
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'direct-copy-btn';
        btn.textContent = 'Copy';
        document.getElementById('thread')!.appendChild(btn);
      });

      const afterDirectBtn = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterDirectBtn.completionDetected, true);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('respects active loading and streaming indicators even when a completion control is present', async () => {
    const page = await browser.newPage();
    const profile = makeTestProfile();
    try {
      await page.setContent(buildSiblingWrapperHtml());

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: profile.response,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
        streamingSelectors: profile.streamingIndicator,
      });

      const pollArgs = {
        responseSelectors: profile.response,
        streamingSelectors: profile.streamingIndicator,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        snapshot,
        promptText: 'Q2',
        progressPatterns: [],
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
      };

      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const g2 = document.createElement('div');
        g2.className = 'turn-group';
        g2.innerHTML = `
          <div class="bot-turn-group">
            <div class="turn-shell">
              <div class="turn-card">
                <div class="reply-outer">
                  <div class="reply-body" aria-busy="true">
                    <span class="reply-text">Streaming with action bar visible</span>
                  </div>
                </div>
                <div class="widgets-wrapper" id="w2"></div>
                <div id="spinner" role="progressbar" style="width:16px;height:16px;"></div>
              </div>
            </div>
          </div>
          <button id="stop-btn" type="button" aria-label="Stop generating">Stop</button>
        `;
        thread.appendChild(g2);
        document.getElementById('w2')!.appendChild(document.getElementById('action-bar')!);
      });

      const whileBusy = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(whileBusy.loading, true);
      assert.equal(whileBusy.completionDetected, false);

      // Remove spinner and stop button, leave aria-busy="true"
      await page.evaluate(() => {
        document.getElementById('spinner')?.remove();
        document.getElementById('stop-btn')?.remove();
      });
      const stillAriaBusy = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(stillAriaBusy.loading, true);
      assert.equal(stillAriaBusy.completionDetected, false);

      // Clear aria-busy="true"
      await page.evaluate(() => {
        document.querySelector('#thread .reply-body[aria-busy]')?.setAttribute('aria-busy', 'false');
      });
      const afterClear = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterClear.loading, false);
      assert.equal(afterClear.completionDetected, true);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('does not complete prematurely on a reused shared container until its action bar moves or is recreated', async () => {
    const page = await browser.newPage();
    const profile = makeTestProfile({ response: ['[aria-live="polite"]'], completionSelectors: ['.action-btn'] });
    try {
      await page.setContent(`<!doctype html><html><head><style>
        div, button { display: block; }
        button { width: 48px; height: 24px; }
      </style></head><body>
        <main id="app">
          <div id="live-log" aria-live="polite">
            <div class="msg-row" id="row-1">
              <p class="msg-text">Turn 1 reply</p>
              <div class="row-actions" id="shared-actions">
                <button type="button" class="action-btn">Copy</button>
              </div>
            </div>
          </div>
          <textarea id="prompt-input"></textarea>
        </main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: profile.response,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
        streamingSelectors: profile.streamingIndicator,
      });

      const pollArgs = {
        responseSelectors: profile.response,
        streamingSelectors: profile.streamingIndicator,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        snapshot,
        promptText: 'Turn 2 prompt',
        progressPatterns: [],
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
      };

      // Append Turn 2 inside existing shared container while old action bar stays on Turn 1
      await page.evaluate(() => {
        const log = document.getElementById('live-log')!;
        const row2 = document.createElement('div');
        row2.className = 'msg-row';
        row2.id = 'row-2';
        row2.innerHTML = '<p class="msg-text">Turn 2 streaming text</p>';
        log.appendChild(row2);
      });

      const beforeMove = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(beforeMove.text, 'Turn 2 streaming text');
      assert.equal(beforeMove.completionDetected, false);

      // Move the reused action bar into Turn 2
      await page.evaluate(() => {
        document.getElementById('row-2')!.appendChild(document.getElementById('shared-actions')!);
      });

      const afterMove = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterMove.completionDetected, true);

      // Test recreated action bar inside Turn 2 as well
      await page.evaluate(() => {
        document.getElementById('shared-actions')!.remove();
        const fresh = document.createElement('div');
        fresh.className = 'row-actions';
        fresh.innerHTML = '<button type="button" class="action-btn">Copy</button>';
        document.getElementById('row-2')!.appendChild(fresh);
      });

      const afterRecreate = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterRecreate.completionDetected, true);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('preserves detection for sites that add a separate completion control per reply', async () => {
    const page = await browser.newPage();
    const profile = makeTestProfile();
    try {
      await page.setContent(buildSiblingWrapperHtml());

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: profile.response,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
        streamingSelectors: profile.streamingIndicator,
      });

      const pollArgs = {
        responseSelectors: profile.response,
        streamingSelectors: profile.streamingIndicator,
        ignoreSelectors: profile.ignore,
        useShadow: true,
        snapshot,
        promptText: 'Q2',
        progressPatterns: [],
        completionSelectors: profile.completionSelectors,
        waitingSelectors: profile.waitingSelectors,
      };

      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const g2 = document.createElement('div');
        g2.className = 'turn-group';
        g2.innerHTML = `
          <div class="bot-turn-group">
            <div class="turn-shell">
              <div class="turn-card">
                <div class="reply-outer">
                  <div class="reply-body">
                    <span class="reply-text">Per-reply bar test</span>
                  </div>
                </div>
                <div class="widgets-wrapper" id="w2"></div>
              </div>
            </div>
          </div>
        `;
        thread.appendChild(g2);
      });

      const beforeAdd = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(beforeAdd.completionDetected, false);

      await page.evaluate(() => {
        const bar2 = document.createElement('div');
        bar2.className = 'widgets-inner';
        bar2.innerHTML = '<button type="button" class="action-btn copy-btn">Copy</button>';
        document.getElementById('w2')!.appendChild(bar2);
      });

      const afterAdd = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterAdd.completionDetected, true);
      const count = await page.evaluate(() => document.querySelectorAll('.action-btn').length);
      assert.equal(count, 3);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('sendPromptAndWait completes promptly via quietMs instead of fallbackQuietMs when a single reused action bar moves', async () => {
    const logLines: string[] = [];
    const logger = createLogger((line) => logLines.push(line));
    const page = await browser.newPage();
    try {
      await page.setContent(buildSiblingWrapperHtml());
      await page.evaluate(() => {
        const input = document.getElementById('prompt-input') as HTMLTextAreaElement;
        const send = document.getElementById('send-btn')!;
        send.addEventListener('click', () => {
          const q = input.value.trim();
          if (!q) return;
          input.value = '';
          const thread = document.getElementById('thread')!;
          const g2 = document.createElement('div');
          g2.className = 'turn-group';
          g2.innerHTML = `
            <div class="user-turn">${q}</div>
            <div class="bot-turn-group">
              <div class="turn-shell">
                <div class="turn-card">
                  <div class="reply-outer">
                    <div class="reply-content-wrap">
                      <div class="reply-body">
                        <span class="reply-text" id="r2-text">Working on answer...</span>
                      </div>
                    </div>
                  </div>
                  <div class="widgets-wrapper" id="widgets-2"></div>
                </div>
              </div>
            </div>
          `;
          thread.appendChild(g2);

          setTimeout(() => {
            document.getElementById('r2-text')!.textContent = 'Fast completed reply: ' + q;
            const reusedBar = document.getElementById('action-bar')!;
            document.getElementById('widgets-2')!.appendChild(reusedBar);
          }, 300);
        });
      });

      const contextObj = {
        pages: () => [page],
        newPage: async () => page,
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
      const t0 = Date.now();
      const reply = await ctrl.sendPromptAndWait(
        'Check completion speed',
        makeTestProfile({ quietMs: 150, fallbackQuietMs: 10000, timeoutMs: 12000 }),
      );
      const elapsed = Date.now() - t0;

      assert.equal(reply, 'Fast completed reply: Check completion speed');
      assert.ok(elapsed < 3500, `expected completion well below fallbackQuietMs (10000ms), got ${elapsed}ms`);
      assert.ok(
        logLines.some((line) => line.includes('Reply extracted') && line.includes('"completionDetected":true')),
        `expected completionDetected:true in logs, got:\n${logLines.join('\n')}`,
      );

      await ctrl.close();
    } finally {
      await page.close();
    }
  });
});
