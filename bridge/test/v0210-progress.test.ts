import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type BrowserContext } from 'patchright';
import { BrowserController } from '../src/browser.js';
import { loadConfig } from '../src/config.js';
import { DISPOSE_SNAPSHOT_FN, POLL_REPLY_FN, TAKE_SNAPSHOT_FN } from '../src/dom-hook.js';
import { createLogger } from '../src/logger.js';
import {
  loadProfiles,
  ProfileValidationError,
  saveCustomProfile,
  type SiteProfile,
} from '../src/profiles.js';
import { PromptProgressTracker } from '../src/prompt-progress.js';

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
    `Failed to launch headless browser: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

function makeProfile(overrides: Partial<SiteProfile> = {}): SiteProfile {
  return {
    name: 'generic-progress-test',
    displayName: 'Generic Progress Test',
    urlPatterns: ['https://example.test/*'],
    frame: null,
    shadow: true,
    input: ['#prompt-input', 'textarea'],
    submit: ['#send-btn'],
    submitKey: 'Enter',
    submitWaitMs: 0,
    newChat: null,
    startUrl: null,
    response: ['.reply-bubble'],
    progressSelectors: [],
    streamingIndicator: ['.spinner', '[role="progressbar"]'],
    ignore: ['button', '.user-msg', '.timestamp', '.actions'],
    progressPatterns: [],
    completionSelectors: ['.done-btn'],
    waitingSelectors: ['.spinner', '[role="progressbar"]'],
    quietMs: 120,
    fallbackQuietMs: 10000,
    timeoutMs: 8000,
    auth: [],
    ...overrides,
  };
}

describe('v0.2.10 live progress extraction and progressSelectors', () => {
  let browser: Browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    await browser?.close();
  });

  it('preserves progressSelectors in loadProfiles and saveCustomProfile, defaults to [], and rejects invalid values', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-v0210-prof-'));
    try {
      const customDir = path.join(tmpDir, 'custom');
      fs.mkdirSync(customDir, { recursive: true });
      fs.writeFileSync(
        path.join(customDir, 'alpha.json'),
        JSON.stringify({
          name: 'alpha',
          urlPatterns: ['*://alpha.example.test/*'],
          response: ['.answer-body'],
          progressSelectors: ['.status-panel', '.step-loading'],
          ignore: ['.status-panel', '.user-msg'],
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(customDir, 'beta.json'),
        JSON.stringify({
          name: 'beta',
          urlPatterns: ['*://beta.example.test/*'],
          response: ['.answer-body'],
        }),
        'utf8',
      );

      const loaded = loadProfiles(tmpDir);
      const alpha = loaded.find((p) => p.name === 'alpha');
      const beta = loaded.find((p) => p.name === 'beta');
      assert.ok(alpha);
      assert.ok(beta);
      assert.deepEqual(alpha.progressSelectors, ['.status-panel', '.step-loading']);
      assert.deepEqual(beta.progressSelectors, []);

      // saveCustomProfile accepts progressSelectors and preserves them on later partial update
      const saved1 = saveCustomProfile(tmpDir, {
        host: 'gamma.example.test',
        response: ['.reply-bubble'],
        progressSelectors: ['.progress-box', '.progress-line'],
      });
      assert.deepEqual(saved1.profile.progressSelectors, ['.progress-box', '.progress-line']);

      const saved2 = saveCustomProfile(tmpDir, {
        host: 'gamma.example.test',
        response: ['.reply-bubble-v2'],
      });
      assert.deepEqual(saved2.profile.progressSelectors, ['.progress-box', '.progress-line']);

      // Empty array clears explicitly
      const saved3 = saveCustomProfile(tmpDir, {
        host: 'gamma.example.test',
        response: ['.reply-bubble-v2'],
        progressSelectors: [],
      });
      assert.deepEqual(saved3.profile.progressSelectors, []);

      // Invalid progressSelectors rejected
      assert.throws(
        () =>
          saveCustomProfile(tmpDir, {
            host: 'bad.example.test',
            response: ['.reply-bubble'],
            progressSelectors: 'not-an-array',
          }),
        ProfileValidationError,
      );
      assert.throws(
        () =>
          saveCustomProfile(tmpDir, {
            host: 'bad.example.test',
            response: ['.reply-bubble'],
            progressSelectors: ['   '],
          }),
        ProfileValidationError,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks updateProgress before streaming and never overwrites streaming partial text', () => {
    const tracker = new PromptProgressTracker();
    const id = tracker.begin('s-1', 'sending');

    assert.equal(tracker.updateProgress(id, 'Analyzing request...'), true);
    const s1 = tracker.getSnapshot('s-1');
    assert.equal(s1.active, true);
    assert.equal(s1.done, false);
    assert.equal(s1.phase, 'waiting');
    assert.equal(s1.text, 'Analyzing request...');
    assert.equal(s1.seq, 1);

    // Duplicate progress does not bump seq
    assert.equal(tracker.updateProgress(id, 'Analyzing request...'), false);
    assert.equal(tracker.getSnapshot('s-1').seq, 1);

    // Updated progress replaces previous status
    assert.equal(tracker.updateProgress(id, 'Retrieving details...'), true);
    assert.equal(tracker.getSnapshot('s-1').text, 'Retrieving details...');
    assert.equal(tracker.getSnapshot('s-1').seq, 2);

    // Once real partial reply starts streaming, updateProgress must not overwrite it
    assert.equal(tracker.updatePartial(id, 'Partial final answer.'), true);
    assert.equal(tracker.getSnapshot('s-1').phase, 'streaming');
    assert.equal(tracker.getSnapshot('s-1').text, 'Partial final answer.');

    assert.equal(tracker.updateProgress(id, 'Late stale status'), false);
    assert.equal(tracker.getSnapshot('s-1').text, 'Partial final answer.');

    tracker.finish(id, { phase: 'done', finalText: 'Final answer.' });
    assert.equal(tracker.getSnapshot('s-1').done, true);
    assert.equal(tracker.getSnapshot('s-1').text, 'Final answer.');
  });

  it('extracts explicit progressSelectors even when ignored for replies, keeps final reply bubble-only, and does not block completion when panel persists', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><head><style>
        div, p, table, td, th, button { display: block; }
        button { width: 40px; height: 24px; }
      </style></head><body>
        <main id="thread">
          <div class="turn" id="t1">
            <div class="user-msg">Earlier prompt</div>
            <div class="status-panel" id="old-status">
              <div class="status-text">Earlier step completed</div>
            </div>
            <div class="reply-bubble">Earlier answer</div>
            <div class="actions"><button type="button" class="done-btn">OK</button></div>
          </div>
        </main>
      </body></html>`);

      const responseSelectors = ['.reply-bubble'];
      const progressSelectors = ['.status-panel', '.status-loading-text'];
      const ignoreSelectors = ['button', '.user-msg', '.timestamp', '.actions', '.status-panel', '.status-loading-text'];
      const completionSelectors = ['.done-btn'];
      const waitingSelectors = ['.spinner', '.status-loading-text'];

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors,
        progressSelectors,
        ignoreSelectors,
        useShadow: true,
        completionSelectors,
        waitingSelectors,
        streamingSelectors: waitingSelectors,
      });

      const pollArgs = {
        responseSelectors,
        progressSelectors,
        streamingSelectors: waitingSelectors,
        ignoreSelectors,
        useShadow: true,
        snapshot,
        promptText: 'Run quarterly check',
        progressPatterns: [],
        completionSelectors,
        waitingSelectors,
      };

      // Step 1: immediately after snapshot, stale turn-1 progress panel must NOT be shown
      const initial = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(initial.text, '');
      assert.equal(initial.progressText, '');
      assert.equal(initial.loading, false);

      // Step 2: turn-2 starts with timestamp banner, user message, and a brand-new progress panel (no reply bubble yet)
      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const t2 = document.createElement('div');
        t2.id = 't2';
        t2.setAttribute('aria-live', 'polite');
        t2.innerHTML = `
          <div class="timestamp">오늘 오전 11:10</div>
          <div class="user-msg">Run quarterly check</div>
          <div class="status-panel" id="new-status">
            <div class="timestamp">Today 11:10</div>
            <div>1/1</div>
            <div class="status-loading-text">Analyzing request...</div>
          </div>
        `;
        thread.appendChild(t2);
      });

      const phase1 = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(phase1.text, '');
      assert.equal(phase1.progressText, 'Analyzing request...');
      assert.equal(phase1.progressSource, '.status-panel');
      assert.equal(phase1.loading, true);
      assert.equal(phase1.completionDetected, false);

      // Step 3: progress text updates in-place (even with same status prefix changed to next step)
      await page.evaluate(() => {
        document.querySelector('#new-status .status-loading-text')!.textContent = 'Retrieving information on report';
      });
      const phase2 = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(phase2.text, '');
      assert.equal(phase2.progressText, 'Retrieving information on report');
      assert.ok(!phase2.progressText?.includes('11:10'));
      assert.ok(!phase2.progressText?.includes('1/1'));
      assert.ok(!phase2.progressText?.includes('Run quarterly check'));

      // Step 4: reply bubble with table + completion action renders while persistent .status-panel stays visible
      await page.evaluate(() => {
        const loading = document.querySelector('#new-status .status-loading-text')!;
        loading.className = 'status-text';
        loading.textContent = 'Finished 2 steps';
        const t2 = document.getElementById('t2')!;
        const bubble = document.createElement('div');
        bubble.className = 'reply-bubble';
        bubble.innerHTML =
          '<p>Quarterly result:</p><table><thead><tr><th>Metric</th><th>Val</th></tr></thead><tbody><tr><td>Score</td><td>98</td></tr></tbody></table>';
        const actions = document.createElement('div');
        actions.className = 'actions';
        actions.innerHTML = '<button type="button" class="done-btn">OK</button>';
        t2.appendChild(bubble);
        t2.appendChild(actions);
      });

      const done = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(done.source, '.reply-bubble');
      assert.equal(done.loading, false);
      assert.equal(done.completionDetected, true);
      assert.ok(done.text.includes('Quarterly result:'));
      assert.ok(done.text.includes('Metric | Val'));
      assert.ok(done.text.includes('Score | 98'));
      assert.ok(!done.text.includes('Finished 2 steps'));
      assert.ok(!done.text.includes('Analyzing request'));
      assert.ok(!done.text.includes('11:10'));

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('filters timestamp banners, counters, and user messages out of both explicit and generic progress', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body><main id="thread"></main></body></html>`);

      // Explicit progressSelectors containing only noise/timestamps/user message
      const snapExplicit = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: ['.status-panel'],
        ignoreSelectors: ['.user-msg', '.timestamp'],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: [],
      });

      await page.evaluate(() => {
        const el = document.createElement('div');
        el.className = 'status-panel';
        el.innerHTML = `
          <div>오늘 오전 11:10</div>
          <div>Today 11:10</div>
          <div>2026-12-30 11:10</div>
          <div>1/1</div>
          <div>2 of 3</div>
          <div data-message-role="user">User question text</div>
          <div>User question text</div>
        `;
        document.getElementById('thread')!.appendChild(el);
      });

      const resExplicit = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: ['.status-panel'],
        streamingSelectors: [],
        ignoreSelectors: ['.user-msg', '.timestamp'],
        useShadow: true,
        snapshot: snapExplicit,
        promptText: 'User question text',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      });
      assert.equal(resExplicit.progressText, '');
      assert.equal(resExplicit.text, '');
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapExplicit.snapshotId });

      // Generic fallback (no progressSelectors) must also filter timestamps/counters and ignore excluded nodes
      const snapGeneric = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: [],
        ignoreSelectors: ['.user-msg', '.timestamp'],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: ['.spinner'],
        streamingSelectors: ['.spinner'],
      });

      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const live = document.createElement('div');
        live.id = 'live-noise';
        live.setAttribute('aria-live', 'polite');
        live.innerHTML = '<div class="timestamp">오늘 오전 11:10</div><div>1/1</div>';
        thread.appendChild(live);

        const status = document.createElement('div');
        status.id = 'live-status';
        status.setAttribute('role', 'status');
        status.textContent = 'Today 11:10';
        thread.appendChild(status);
      });

      const noiseGeneric = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: [],
        streamingSelectors: ['.spinner'],
        ignoreSelectors: ['.user-msg', '.timestamp'],
        useShadow: true,
        snapshot: snapGeneric,
        promptText: 'User question text',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: ['.spinner'],
      });
      assert.equal(noiseGeneric.progressText, '');
      assert.equal(noiseGeneric.text, '');

      // Now update role="status" with real status text: generic progress reads it without leaking into final reply
      await page.evaluate(() => {
        document.getElementById('live-status')!.textContent = 'Searching knowledge base...';
      });
      const realGeneric = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: [],
        streamingSelectors: ['.spinner'],
        ignoreSelectors: ['.user-msg', '.timestamp'],
        useShadow: true,
        snapshot: snapGeneric,
        promptText: 'User question text',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: ['.spinner'],
      });
      assert.equal(realGeneric.progressText, 'Searching knowledge base...');
      assert.equal(realGeneric.progressSource, '[role="status"]');
      assert.equal(realGeneric.text, '');

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapGeneric.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('does not show stale previous-turn progress when a new turn starts with identical status text in a new node', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <main id="thread">
          <div class="turn" id="t1">
            <div class="status-panel" id="old-panel">Analyzing request...</div>
            <div class="reply-bubble">Turn 1 reply</div>
          </div>
        </main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: ['.status-panel'],
        ignoreSelectors: ['.status-panel'],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: [],
      });

      const pollArgs = {
        responseSelectors: ['.reply-bubble'],
        progressSelectors: ['.status-panel'],
        streamingSelectors: [],
        ignoreSelectors: ['.status-panel'],
        useShadow: true,
        snapshot,
        promptText: 'Turn 2 question',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      };

      // Stale panel from turn 1 is ignored
      const beforeNewTurn = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(beforeNewTurn.progressText, '');

      // Brand-new panel in turn 2 IS shown even though it uses the same phrase
      await page.evaluate(() => {
        const t2 = document.createElement('div');
        t2.id = 't2';
        t2.innerHTML = '<div class="status-panel" id="new-panel">Analyzing request...</div>';
        document.getElementById('thread')!.appendChild(t2);
      });

      const afterNewTurn = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterNewTurn.progressText, 'Analyzing request...');
      assert.equal(afterNewTurn.text, '');

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('streams onProgressText then onPartialText through sendPromptAndWait and finishes cleanly when progress panel persists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-v0210-e2e-'));
    const context: BrowserContext = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.setContent(`<!doctype html><html><head><style>
        div, button, textarea { display: block; }
        button { width: 48px; height: 28px; }
      </style></head><body>
        <main id="thread">
          <div class="turn" id="t1">
            <div class="status-panel">Old stale progress</div>
            <div class="reply-bubble">Old answer</div>
            <div class="actions"><button type="button" class="done-btn">Done</button></div>
          </div>
        </main>
        <textarea id="prompt-input"></textarea>
        <button id="send-btn" type="button">Send</button>
        <script>
          document.getElementById('send-btn').addEventListener('click', () => {
            const input = document.getElementById('prompt-input');
            const q = input.value.trim();
            input.value = '';
            const thread = document.getElementById('thread');
            const t2 = document.createElement('div');
            t2.id = 't2';
            const ts = document.createElement('div');
            ts.className = 'timestamp';
            ts.textContent = '오늘 오전 11:10';
            const u = document.createElement('div');
            u.className = 'user-msg';
            u.textContent = q;
            const p = document.createElement('div');
            p.className = 'status-panel';
            p.textContent = 'Analyzing request...';
            t2.appendChild(ts);
            t2.appendChild(u);
            t2.appendChild(p);
            thread.appendChild(t2);

            setTimeout(() => {
              p.textContent = 'Retrieving metrics...';
            }, 650);

            setTimeout(() => {
              p.textContent = 'Completed 2 steps';
              const b = document.createElement('div');
              b.className = 'reply-bubble';
              b.textContent = 'Final verified answer.';
              const act = document.createElement('div');
              act.className = 'actions';
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'done-btn';
              btn.textContent = 'Done';
              act.appendChild(btn);
              t2.appendChild(b);
              t2.appendChild(act);
            }, 1300);
          });
        </script>
      </body></html>`);

      const cfg = loadConfig({
        dataDir: tmpDir,
        browserProfileDir: path.join(tmpDir, 'profile'),
        pairingTokenFile: path.join(tmpDir, '.token'),
        browserMode: 'persistent',
        headless: true,
        browserAutostart: false,
      });
      const logger = createLogger(() => {});
      const controller = new BrowserController(cfg, logger, {
        promptPresubmitTimeoutMs: 5000,
        promptReplyStartTimeoutMs: 5000,
      });
      const ctrl = controller as unknown as Record<string, unknown>;
      ctrl.context = context;
      ctrl.started = true;
      ctrl.sessions = new Map([
        [
          's-1',
          {
            sessionId: 's-1',
            page,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
            lastAuthFrame: null,
            authState: { required: false, kind: null, fields: [] },
            inFlightNav: null,
            navSeq: 0,
            screenshotInFlight: null,
            busy: false,
            requestedUrl: 'https://example.test/',
          },
        ],
      ]);
      ctrl.activeSessionId = 's-1';

      const profile = makeProfile({
        progressSelectors: ['.status-panel'],
        ignore: ['button', '.user-msg', '.timestamp', '.actions', '.status-panel'],
        waitingSelectors: [],
        streamingIndicator: [],
        quietMs: 120,
        fallbackQuietMs: 10000,
        timeoutMs: 8000,
      });

      const progressEvents: string[] = [];
      const partialEvents: string[] = [];
      const tracker = new PromptProgressTracker();
      const reqId = tracker.begin('s-1', 'sending');

      const reply = await controller.sendPromptAndWait(
        'Check status',
        profile,
        (phase) => {
          tracker.setPhase(reqId, phase);
        },
        's-1',
        (partial) => {
          partialEvents.push(partial);
          tracker.updatePartial(reqId, partial);
        },
        {
          onProgressText: (progressText) => {
            progressEvents.push(progressText);
            tracker.updateProgress(reqId, progressText);
          },
        },
      );
      tracker.finish(reqId, { phase: 'done', finalText: reply });

      assert.equal(reply, 'Final verified answer.');
      assert.ok(progressEvents.includes('Analyzing request...'), `got progressEvents=${JSON.stringify(progressEvents)}`);
      assert.ok(progressEvents.includes('Retrieving metrics...'), `got progressEvents=${JSON.stringify(progressEvents)}`);
      assert.ok(!progressEvents.some((p) => p.includes('Old stale progress')));
      assert.ok(!progressEvents.some((p) => p.includes('11:10')));
      assert.ok(partialEvents.includes('Final verified answer.'));
      assert.equal(tracker.getSnapshot('s-1').text, 'Final verified answer.');
    } finally {
      await context.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
