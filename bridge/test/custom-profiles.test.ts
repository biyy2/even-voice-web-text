import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import {
  buildHostUrlPatterns,
  deleteCustomProfile,
  hostToProfileSlug,
  loadBuiltInProfiles,
  loadProfiles,
  normalizeCustomProfileHost,
  ProfileValidationError,
  resolveCustomProfilePath,
  saveCustomProfile,
  selectProfile,
  validateCustomProfileName,
  validateSelectorList,
} from '../src/profiles.js';
import { createBridgeServer, type BridgeServerHandle } from '../src/server.js';

const DUMMY_TOKEN = 'dummy-custom-profiles-test-token-01234';
const PREFERRED_TMP_BASE = 'D:\\dev\\even-voice-018-work';

function createTempDir(prefix: string): string {
  const base = fs.existsSync(PREFERRED_TMP_BASE) ? PREFERRED_TMP_BASE : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function makeConfig(tmpDir: string, profilesDir: string, browserAutostart: boolean) {
  return loadConfig({
    host: '127.0.0.1',
    port: 0,
    pairingToken: DUMMY_TOKEN,
    pairingTokenFile: path.join(tmpDir, '.pairing-token'),
    profilesDir,
    browserMode: 'persistent',
    browserProfileDir: path.join(tmpDir, 'browser-profile'),
    dataDir: path.join(tmpDir, 'data'),
    headless: true,
    browserAutostart,
    sttAdapter: 'mock',
    mockSttText: 'Mock question',
    suppressPairingBanner: true,
    authScanIntervalMs: 60_000,
  });
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${DUMMY_TOKEN}`,
    ...(extra ?? {}),
  };
}

describe('Custom profile pure helpers', () => {
  it('normalizes hosts and URLs and rejects invalid inputs', () => {
    assert.deepEqual(normalizeCustomProfileHost('WWW.Example.COM'), { host: 'example.com', port: '' });
    assert.deepEqual(normalizeCustomProfileHost('https://www.Example.com:8443/chat/123?foo=bar'), {
      host: 'example.com',
      port: '8443',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: '  api.example.org  ', url: 'https://ignored.example' }), {
      host: 'api.example.org',
      port: '',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: '', url: 'http://127.0.0.1:4321/path' }), {
      host: '127.0.0.1',
      port: '4321',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: 'localhost', url: 'http://localhost:3000/chat' }), {
      host: 'localhost',
      port: '3000',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: 'example.com', url: 'https://www.example.com:8443/chat' }), {
      host: 'example.com',
      port: '8443',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: '127.0.0.1', url: 'http://127.0.0.1:4321/page' }), {
      host: '127.0.0.1',
      port: '4321',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: 'localhost', url: 'http://localhost:80/chat' }), {
      host: 'localhost',
      port: '',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: 'example.com', url: 'https://example.com:443/chat' }), {
      host: 'example.com',
      port: '',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: 'api.example.org', url: 'https://ignored.example:8443/path' }), {
      host: 'api.example.org',
      port: '',
    });
    assert.deepEqual(normalizeCustomProfileHost({ host: 'localhost:8080', url: 'http://localhost:3000/chat' }), {
      host: 'localhost',
      port: '8080',
    });
    assert.deepEqual(normalizeCustomProfileHost('localhost:3000'), { host: 'localhost', port: '3000' });
    assert.deepEqual(normalizeCustomProfileHost('www.com'), { host: 'www.com', port: '' });

    const badInputs = [
      '',
      '   ',
      'about:blank',
      'chrome://settings',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com',
      'example.com/path',
      'bad host.com',
      'example..com',
      'example.com\\foo',
      'bad\x00host.com',
    ];
    for (const bad of badInputs) {
      assert.throws(() => normalizeCustomProfileHost(bad), ProfileValidationError, `Expected rejection for "${bad}"`);
    }
  });

  it('derives stable slugs from hosts and rejects reserved names', () => {
    assert.equal(hostToProfileSlug('WWW.Example.COM'), 'example-com');
    assert.equal(hostToProfileSlug('example.com'), 'example-com');
    assert.equal(hostToProfileSlug('127.0.0.1:8080'), '127-0-0-1');
    assert.equal(hostToProfileSlug('sub.my-app.io'), 'sub-my-app-io');
    assert.throws(() => hostToProfileSlug('sub_domain.my-app.io'), ProfileValidationError);

    const longHost = `${'a'.repeat(40)}.${'b'.repeat(40)}.example.com`;
    const slug = hostToProfileSlug(longHost);
    assert.ok(slug.length <= 64);
    assert.ok(!slug.endsWith('-'));

    assert.throws(() => hostToProfileSlug('generic'), ProfileValidationError);
    assert.throws(() => hostToProfileSlug('auto'), ProfileValidationError);
  });

  it('validates custom profile names and prevents path traversal', () => {
    assert.equal(validateCustomProfileName('  My-Site_1.0  '), 'my-site_1.0');
    const badNames = ['', 'generic', 'auto', '../evil', 'a/b', 'a\\b', 'foo..bar', 'bad name', 'foo\x00bar', '.hidden'];
    for (const bad of badNames) {
      assert.throws(() => validateCustomProfileName(bad), ProfileValidationError, `Expected rejection for "${bad}"`);
    }

    const fakeProfilesDir = path.join(PREFERRED_TMP_BASE, 'profiles-check');
    const resolved = resolveCustomProfilePath(fakeProfilesDir, 'my-site');
    assert.equal(resolved, path.resolve(fakeProfilesDir, 'custom', 'my-site.json'));
    assert.throws(() => resolveCustomProfilePath(fakeProfilesDir, '../escape'), ProfileValidationError);
    assert.throws(() => resolveCustomProfilePath(fakeProfilesDir, 'sub/escape'), ProfileValidationError);
    assert.throws(() => resolveCustomProfilePath(fakeProfilesDir, 'generic'), ProfileValidationError);
    assert.throws(() => resolveCustomProfilePath(fakeProfilesDir, 'auto'), ProfileValidationError);
  });

  it('builds URL patterns for domains, localhost, and IPv4 with optional ports', () => {
    assert.deepEqual(buildHostUrlPatterns('example.com'), [
      '*://example.com/*',
      '*://www.example.com/*',
      '*://example.com',
      '*://www.example.com',
    ]);
    assert.deepEqual(buildHostUrlPatterns('example.com', '8443'), [
      '*://example.com/*',
      '*://www.example.com/*',
      '*://example.com',
      '*://www.example.com',
      '*://example.com:8443/*',
      '*://www.example.com:8443/*',
    ]);
    assert.deepEqual(buildHostUrlPatterns('127.0.0.1', '9000'), [
      '*://127.0.0.1/*',
      '*://127.0.0.1',
      '*://127.0.0.1:9000/*',
      '*://127.0.0.1:9000',
    ]);
    assert.deepEqual(buildHostUrlPatterns('localhost:3000'), [
      '*://localhost/*',
      '*://localhost',
      '*://localhost:3000/*',
      '*://localhost:3000',
    ]);
  });

  it('validates selector lists strictly', () => {
    assert.deepEqual(validateSelectorList(['  .prose  ', '.prose', '[data-role="assistant"]'], 'response'), [
      '.prose',
      '[data-role="assistant"]',
    ]);
    assert.throws(() => validateSelectorList('not-array', 'response'), ProfileValidationError);
    assert.throws(() => validateSelectorList([], 'response'), /response must contain at least one non-empty selector/);
    assert.throws(() => validateSelectorList(['   '], 'input'), ProfileValidationError);
    assert.throws(() => validateSelectorList([123], 'input'), ProfileValidationError);
    assert.throws(() => validateSelectorList(['.a\x00b'], 'input'), ProfileValidationError);
    assert.throws(() => validateSelectorList([`.${'x'.repeat(500)}`], 'input'), ProfileValidationError);
    assert.throws(
      () => validateSelectorList(Array.from({ length: 26 }, (_, i) => `.sel-${i}`), 'response'),
      ProfileValidationError,
    );
  });
});

describe('Custom profile file persistence', () => {
  let tmpDir: string;
  let profilesDir: string;

  before(() => {
    tmpDir = createTempDir('tmp-evwt-prof-');
    profilesDir = path.join(tmpDir, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    // Seed a built-in profile simulating chatgpt.com
    fs.writeFileSync(
      path.join(profilesDir, 'chatgpt.json'),
      JSON.stringify(
        {
          name: 'chatgpt',
          displayName: 'ChatGPT',
          urlPatterns: ['*://chatgpt.com/*', '*://chat.openai.com/*'],
          input: ['#prompt-textarea'],
          submit: ['button[data-testid="send-button"]'],
          submitKey: 'Enter',
          response: ['[data-message-author-role="assistant"] .markdown'],
          streamingIndicator: ['.result-streaming'],
          ignore: ['button', 'svg'],
          quietMs: 1200,
          timeoutMs: 90000,
          auth: ['#login-form'],
        },
        null,
        2,
      ),
      'utf8',
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('saves, merges response+input updates, inherits built-in fields, and prioritizes custom profiles', () => {
    // 1. Save response only for new generic host
    const first = saveCustomProfile(profilesDir, {
      host: 'www.my-bot.example',
      response: ['.answer-area'],
      frame: 'iframe#app',
    });
    assert.equal(first.created, true);
    assert.equal(first.profile.name, 'my-bot-example');
    assert.equal(first.profile.isCustom, true);
    assert.deepEqual(first.profile.response, ['.answer-area']);
    assert.equal(first.profile.frame, 'iframe#app');
    assert.ok(first.profile.input.includes('textarea'));
    assert.ok(first.profile.urlPatterns.includes('*://my-bot.example/*'));

    // Disk JSON must omit isCustom
    const rawOnDisk = JSON.parse(fs.readFileSync(first.filePath, 'utf8')) as Record<string, unknown>;
    assert.equal('isCustom' in rawOnDisk, false);

    // 2. Merge input update -> preserves response & frame
    const second = saveCustomProfile(profilesDir, {
      host: 'my-bot.example',
      input: ['textarea.composer'],
    });
    assert.equal(second.created, false);
    assert.deepEqual(second.profile.response, ['.answer-area']);
    assert.deepEqual(second.profile.input, ['textarea.composer']);
    assert.equal(second.profile.frame, 'iframe#app');

    // 3. Update response -> preserves input
    const third = saveCustomProfile(profilesDir, {
      host: 'my-bot.example',
      response: ['.prose'],
      displayName: 'My Bot',
    });
    assert.equal(third.created, false);
    assert.deepEqual(third.profile.response, ['.prose']);
    assert.deepEqual(third.profile.input, ['textarea.composer']);
    assert.equal(third.profile.displayName, 'My Bot');

    // 4. Inherit built-in fields for chatgpt.com and override precedence
    const cg = saveCustomProfile(profilesDir, {
      url: 'https://chatgpt.com/c/abc',
      response: ['.custom-cg-answer'],
    });
    assert.equal(cg.profile.name, 'chatgpt-com');
    assert.equal(cg.profile.displayName, 'ChatGPT');
    assert.deepEqual(cg.profile.input, ['#prompt-textarea']);
    assert.deepEqual(cg.profile.submit, ['button[data-testid="send-button"]']);
    assert.deepEqual(cg.profile.response, ['.custom-cg-answer']);
    assert.equal(cg.profile.quietMs, 1200);
    assert.equal(cg.profile.timeoutMs, 90000);

    const allProfiles = loadProfiles(profilesDir);
    const matchedCg = selectProfile(allProfiles, 'https://chatgpt.com/c/xyz', 'auto');
    assert.equal(matchedCg.name, 'chatgpt-com');
    assert.equal(matchedCg.isCustom, true);

    const matchedGeneric = selectProfile(allProfiles, 'https://my-bot.example/chat', 'auto');
    assert.equal(matchedGeneric.name, 'my-bot-example');
    assert.equal(matchedGeneric.isCustom, true);

    // loadBuiltInProfiles excludes custom/
    const builtIns = loadBuiltInProfiles(profilesDir);
    assert.equal(builtIns.some((p) => p.name === 'my-bot-example'), false);
    assert.equal(builtIns.some((p) => p.name === 'chatgpt'), true);

    // 5. Corrupt custom JSON resilience
    const corruptPath = path.join(profilesDir, 'custom', 'broken.json');
    fs.writeFileSync(corruptPath, '{ not valid json', 'utf8');
    const afterCorrupt = loadProfiles(profilesDir);
    assert.equal(afterCorrupt.some((p) => p.name === 'my-bot-example'), true);
    assert.equal(afterCorrupt.some((p) => p.name === 'chatgpt'), true);
    fs.unlinkSync(corruptPath);

    // 6. Delete custom profiles; never delete built-ins
    assert.deepEqual(deleteCustomProfile(profilesDir, 'my-bot-example'), { deleted: true, name: 'my-bot-example' });
    assert.deepEqual(deleteCustomProfile(profilesDir, 'my-bot-example'), { deleted: false, name: 'my-bot-example' });
    assert.deepEqual(deleteCustomProfile(profilesDir, 'chatgpt'), { deleted: false, name: 'chatgpt' });
    assert.equal(fs.existsSync(path.join(profilesDir, 'chatgpt.json')), true);

    // Reject saving with neither response nor input
    assert.throws(() => saveCustomProfile(profilesDir, { host: 'empty.example' }), ProfileValidationError);
  });

  it('preserves non-default port when saving app payload shape with both host and url', () => {
    const localSaved = saveCustomProfile(profilesDir, {
      host: 'localhost',
      url: 'http://localhost:3000/chat',
      response: ['.local-answer'],
      frame: null,
    });
    assert.ok(localSaved.profile.urlPatterns.includes('*://localhost:3000/*'));
    assert.ok(localSaved.profile.urlPatterns.includes('*://localhost:3000'));
    const matchedLocal = selectProfile(loadProfiles(profilesDir), 'http://localhost:3000/chat', 'auto');
    assert.equal(matchedLocal.name, 'localhost');
    assert.equal(matchedLocal.isCustom, true);

    const appSaved = saveCustomProfile(profilesDir, {
      host: 'my-app.example',
      url: 'https://www.my-app.example:8443/chat/1',
      response: ['.app-answer'],
      frame: null,
    });
    assert.ok(appSaved.profile.urlPatterns.includes('*://my-app.example:8443/*'));
    assert.ok(appSaved.profile.urlPatterns.includes('*://www.my-app.example:8443/*'));
    const matchedApp = selectProfile(loadProfiles(profilesDir), 'https://www.my-app.example:8443/chat/2', 'auto');
    assert.equal(matchedApp.name, 'my-app-example');
    assert.equal(matchedApp.isCustom, true);
  });
});

describe('HTTP custom profile API and hot-reload (no browser autostart)', () => {
  let tmpDir: string;
  let profilesDir: string;
  let bridge: BridgeServerHandle;
  let baseUrl: string;

  before(async () => {
    tmpDir = createTempDir('tmp-evwt-http-');
    profilesDir = path.join(tmpDir, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    bridge = await createBridgeServer(makeConfig(tmpDir, profilesDir, false), createLogger(() => {}));
    baseUrl = `http://127.0.0.1:${bridge.port}`;
  });

  after(async () => {
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('requires auth on all new endpoints', async () => {
    const r1 = await fetch(`${baseUrl}/api/profiles/custom`);
    assert.equal(r1.status, 401);
    const r2 = await fetch(`${baseUrl}/api/profiles/custom`, { method: 'POST', body: '{}' });
    assert.equal(r2.status, 401);
    const r3 = await fetch(`${baseUrl}/api/profiles/custom/foo`, { method: 'DELETE' });
    assert.equal(r3.status, 401);
    const r4 = await fetch(`${baseUrl}/api/profiles/pick-element`, { method: 'POST', body: '{}' });
    assert.equal(r4.status, 401);
  });

  it('validates bad inputs with 400 and missing/built-in deletes with 404', async () => {
    const badPick1 = await fetch(`${baseUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: -1, y: 10, target: 'response' }),
    });
    assert.equal(badPick1.status, 400);

    const badPick2 = await fetch(`${baseUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: 10, y: 10, target: 'invalid' }),
    });
    assert.equal(badPick2.status, 400);

    const badSave = await fetch(`${baseUrl}/api/profiles/custom`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ host: 'about:blank', response: ['.prose'] }),
    });
    assert.equal(badSave.status, 400);

    const badDeleteTraversal = await fetch(`${baseUrl}/api/profiles/custom/..%2Fsecret`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(badDeleteTraversal.status, 400);

    const badDeleteGeneric = await fetch(`${baseUrl}/api/profiles/custom/generic`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(badDeleteGeneric.status, 400);

    const badDeleteEncoding = await fetch(`${baseUrl}/api/profiles/custom/%E0%A4%A`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(badDeleteEncoding.status, 400);

    const missingDelete = await fetch(`${baseUrl}/api/profiles/custom/does-not-exist`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(missingDelete.status, 404);
  });

  it('hot-reloads custom profiles on POST and DELETE without restart', async () => {
    const initList = await fetch(`${baseUrl}/api/profiles/custom`, { headers: authHeaders() });
    assert.equal(initList.status, 200);
    const initJson = (await initList.json()) as { profiles: unknown[] };
    assert.equal(initJson.profiles.length, 0);

    const createRes = await fetch(`${baseUrl}/api/profiles/custom`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        host: 'demo.example.org',
        response: ['.demo-answer'],
        input: ['.demo-input'],
      }),
    });
    assert.equal(createRes.status, 200);
    const createJson = (await createRes.json()) as {
      ok: boolean;
      created: boolean;
      profile: { name: string; isCustom: boolean };
    };
    assert.equal(createJson.ok, true);
    assert.equal(createJson.created, true);
    assert.equal(createJson.profile.name, 'demo-example-org');
    assert.equal(createJson.profile.isCustom, true);

    // Hot-reloaded immediately in memory and /api/profiles
    assert.equal(bridge.getProfiles().some((p) => p.name === 'demo-example-org' && p.isCustom), true);
    const profRes = await fetch(`${baseUrl}/api/profiles`, { headers: authHeaders() });
    const profJson = (await profRes.json()) as { profiles: Array<{ name: string; isCustom: boolean }> };
    assert.equal(profJson.profiles.some((p) => p.name === 'demo-example-org' && p.isCustom), true);

    const delRes = await fetch(`${baseUrl}/api/profiles/custom/demo-example-org`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(delRes.status, 200);
    assert.equal(bridge.getProfiles().some((p) => p.name === 'demo-example-org'), false);
  });
});

describe('Headless browser pick-element & hot-reload integration', () => {
  let tmpDir: string;
  let profilesDir: string;
  let fixtureServer: http.Server;
  let fixtureUrl: string;
  let bridge: BridgeServerHandle;
  let bridgeUrl: string;

  const FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 0; font-family: sans-serif; }
    main { padding: 16px; }
    .box { padding: 12px; margin-bottom: 12px; border: 1px solid #ccc; }
    iframe { width: 520px; height: 110px; border: 2px solid #999; display: block; }
    #composer { width: 480px; height: 48px; display: block; }
    #editor { width: 480px; min-height: 36px; border: 1px solid #888; padding: 6px; }
  </style>
</head>
<body>
  <main>
    <div id="user-box" data-message-author-role="user" class="box user-message">
      <p>What is the weather today?</p>
    </div>

    <div id="assistant-outer" data-message-author-role="assistant" class="css-9a8b7c msg-12345 box">
      <div class="prose css-1f2e3d">
        <p id="ans-p1">First paragraph of the assistant reply explaining the forecast clearly.</p>
        <p id="ans-p2">Second paragraph with extra helpful context and recommendations for the day.</p>
        <button id="copy-btn" type="button">Copy</button>
      </div>
    </div>

    <div id="shadow-host" class="box"></div>

    <iframe id="answer-frame" title="Embedded Answer Frame" src="/frame"></iframe>

    <div class="box">
      <textarea id="composer" class="chat-composer" placeholder="Ask anything..."></textarea>
    </div>
    <div class="box">
      <div id="editor" contenteditable="true" role="textbox">Draft text</div>
    </div>
  </main>
  <script>
    document.body.dataset.clickCount = '0';
    document.getElementById('copy-btn').addEventListener('click', () => {
      document.body.dataset.clickCount = String(Number(document.body.dataset.clickCount || '0') + 1);
    });
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<style>.shadow-answer{padding:10px;background:#eef;}</style>' +
      '<div class="shadow-answer"><p id="shadow-p">Shadow DOM answer text inside an open shadow root.</p></div>';
  </script>
</body>
</html>`;

  const FRAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>body{margin:0;padding:10px;font-family:sans-serif;}</style></head>
<body>
  <div class="frame-answer">
    <p id="frame-p">Answer rendered inside a same-origin iframe container.</p>
  </div>
</body>
</html>`;

  before(async () => {
    tmpDir = createTempDir('tmp-evwt-pick-');
    profilesDir = path.join(tmpDir, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });

    fixtureServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/frame') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(FRAME_HTML);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    const fAddr = fixtureServer.address();
    const fPort = typeof fAddr === 'object' && fAddr ? fAddr.port : 0;
    fixtureUrl = `http://127.0.0.1:${fPort}`;

    bridge = await createBridgeServer(makeConfig(tmpDir, profilesDir, true), createLogger(() => {}));
    bridgeUrl = `http://127.0.0.1:${bridge.port}`;

    const navRes = await fetch(`${bridgeUrl}/api/navigate`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ url: `${fixtureUrl}/page` }),
    });
    assert.equal(navRes.status, 200);
  });

  after(async () => {
    await bridge.close();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function centerOf(selector: string, frameSelector?: string): Promise<{ x: number; y: number }> {
    const page = await bridge.browser.ensureStarted();
    const loc = frameSelector ? page.frameLocator(frameSelector).locator(selector) : page.locator(selector);
    const box = await loc.boundingBox();
    assert.ok(box, `Missing bounding box for ${selector}`);
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  }

  it('picks stable answer selector without clicking buttons, avoids ephemeral hash classes, and hot-reloads into /api/status', async () => {
    const pt = await centerOf('#ans-p1');
    const pickRes = await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: pt.x, y: pt.y, target: 'response' }),
    });
    assert.equal(pickRes.status, 200);
    const picked = (await pickRes.json()) as {
      ok: boolean;
      selector: string;
      previewText: string;
      host: string;
      url: string;
      matchCount: number;
      frame: string | null;
      inShadowDom: boolean;
    };
    assert.equal(picked.ok, true);
    assert.equal(picked.host, '127.0.0.1');
    assert.equal(picked.url, `${fixtureUrl}/page`);
    assert.equal(picked.frame, null);
    assert.equal(picked.inShadowDom, false);
    assert.ok(!picked.selector.includes('css-9a8b7c'), `Selector must not use hash class: ${picked.selector}`);
    assert.ok(!picked.selector.includes('css-1f2e3d'), `Selector must not use hash class: ${picked.selector}`);
    assert.ok(!picked.selector.includes('msg-12345'), `Selector must not use dynamic class: ${picked.selector}`);
    assert.ok(picked.previewText.includes('First paragraph'));
    assert.ok(picked.previewText.includes('Second paragraph'));
    assert.equal(picked.matchCount, 1);

    // Verify read-only: tapping right on copy button must NOT trigger click
    const btnPt = await centerOf('#copy-btn');
    await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: btnPt.x, y: btnPt.y, target: 'response' }),
    });
    const page = await bridge.browser.ensureStarted();
    const clicks = await page.evaluate(() => Number(document.body.dataset.clickCount || '0'));
    assert.equal(clicks, 0);

    // Tapping user message should fail with 422
    const userPt = await centerOf('#user-box p');
    const userPick = await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: userPt.x, y: userPt.y, target: 'response' }),
    });
    assert.equal(userPick.status, 422);

    // Save the picked selector with the actual app payload shape and confirm /api/status immediately uses it
    const saveRes = await fetch(`${bridgeUrl}/api/profiles/custom`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        host: picked.host,
        url: picked.url,
        response: [picked.selector],
        frame: picked.frame,
      }),
    });
    assert.equal(saveRes.status, 200);

    const statusRes = await fetch(`${bridgeUrl}/api/status`, { headers: authHeaders() });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { activeProfile: string };
    assert.equal(statusJson.activeProfile, '127-0-0-1');
  });

  it('picks open shadow DOM answer block accurately', async () => {
    const page = await bridge.browser.ensureStarted();
    const pt = await page.evaluate(() => {
      const sr = document.getElementById('shadow-host')!.shadowRoot!;
      const r = sr.getElementById('shadow-p')!.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    const pickRes = await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: pt.x, y: pt.y, target: 'response' }),
    });
    assert.equal(pickRes.status, 200);
    const picked = (await pickRes.json()) as {
      ok: boolean;
      selector: string;
      previewText: string;
      matchCount: number;
      inShadowDom: boolean;
      frame: string | null;
    };
    assert.equal(picked.ok, true);
    assert.equal(picked.inShadowDom, true);
    assert.equal(picked.frame, null);
    assert.equal(picked.matchCount, 1);
    assert.ok(picked.previewText.includes('Shadow DOM answer text'));
    assert.ok(picked.selector.includes('shadow-answer'), `Unexpected shadow selector: ${picked.selector}`);
  });

  it('picks same-origin iframe answer block and returns frame selector', async () => {
    const pt = await centerOf('#frame-p', '#answer-frame');
    const pickRes = await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: pt.x, y: pt.y, target: 'response' }),
    });
    assert.equal(pickRes.status, 200);
    const picked = (await pickRes.json()) as {
      ok: boolean;
      selector: string;
      previewText: string;
      matchCount: number;
      frame: string | null;
    };
    assert.equal(picked.ok, true);
    assert.equal(picked.frame, 'iframe#answer-frame');
    assert.equal(picked.matchCount, 1);
    assert.ok(picked.previewText.includes('same-origin iframe'));
    assert.ok(picked.selector.includes('frame-answer'), `Unexpected frame selector: ${picked.selector}`);
  });

  it('picks textarea and contenteditable input elements', async () => {
    const taPt = await centerOf('#composer');
    const taRes = await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: taPt.x, y: taPt.y, target: 'input' }),
    });
    assert.equal(taRes.status, 200);
    const taPicked = (await taRes.json()) as {
      ok: boolean;
      selector: string;
      matchCount: number;
      tagName: string;
      previewText: string;
    };
    assert.equal(taPicked.ok, true);
    assert.equal(taPicked.tagName, 'textarea');
    assert.equal(taPicked.matchCount, 1);
    assert.ok(taPicked.previewText.includes('Ask anything'));

    const cePt = await centerOf('#editor');
    const ceRes = await fetch(`${bridgeUrl}/api/profiles/pick-element`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ x: cePt.x, y: cePt.y, target: 'input' }),
    });
    assert.equal(ceRes.status, 200);
    const cePicked = (await ceRes.json()) as {
      ok: boolean;
      selector: string;
      matchCount: number;
      previewText: string;
    };
    assert.equal(cePicked.ok, true);
    assert.equal(cePicked.matchCount, 1);
    assert.ok(cePicked.previewText.includes('Draft text'));
  });
});
