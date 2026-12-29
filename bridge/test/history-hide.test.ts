import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { HistoryStore } from '../src/history.js';
import { createLogger } from '../src/logger.js';
import { createBridgeServer } from '../src/server.js';

const TOKEN = 'dummy-history-hide-token-0123456789';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(process.cwd(), prefix));
}

function makeEntry(n: number, url = 'https://claude.ai/chat/1', profile = 'claude') {
  return {
    url,
    profile,
    siteLabel: profile === 'chatgpt' ? 'ChatGPT' : 'Claude',
    prompt: `Prompt ${n}`,
    answer: `Answer ${n}`,
    pages: [`Answer ${n}\n1/1`],
    sources: null,
  };
}

describe('HistoryStore hide/unhide persistence and filtering', () => {
  it('persists hidden flag across reloads and clears it on unhide', () => {
    const tmpDir = makeTmpDir('.tmp-history-hide-store-');
    try {
      const store1 = new HistoryStore(50, tmpDir);
      const a = store1.add(makeEntry(1));
      const b = store1.add(makeEntry(2));
      const c = store1.add(makeEntry(3));

      const hiddenB = store1.setHiddenById(b.id, true);
      assert.ok(hiddenB);
      assert.equal(hiddenB.hidden, true);
      assert.equal(store1.setHiddenById('non-existent', true), null);
      assert.equal(store1.setHiddenById('   ', true), null);

      const store2 = new HistoryStore(50, tmpDir);
      const allAfterReload = store2.list(10);
      assert.equal(allAfterReload.length, 3);
      assert.equal(allAfterReload.find((x) => x.id === b.id)?.hidden, true);
      assert.equal(allAfterReload.find((x) => x.id === a.id)?.hidden, undefined);
      assert.equal(allAfterReload.find((x) => x.id === c.id)?.hidden, undefined);

      // Filter hidden BEFORE applying limit
      const visibleLimit2 = store2.list(2, null, { includeHidden: false });
      assert.deepEqual(
        visibleLimit2.map((x) => x.id),
        [c.id, a.id],
      );

      // Unhide clears hidden and persists across reload
      const unhiddenB = store2.setHiddenById(b.id, false);
      assert.ok(unhiddenB);
      assert.equal(unhiddenB.hidden, undefined);

      const store3 = new HistoryStore(50, tmpDir);
      const allAfterUnhide = store3.list(10);
      assert.equal(allAfterUnhide.find((x) => x.id === b.id)?.hidden, undefined);
      const rawJson = JSON.parse(fs.readFileSync(path.join(tmpDir, 'history.json'), 'utf8')) as Array<{
        id: string;
        hidden?: boolean;
      }>;
      assert.equal('hidden' in rawJson.find((x) => x.id === b.id)!, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects site scope when excluding hidden items before limit', () => {
    const tmpDir = makeTmpDir('.tmp-history-hide-scope-');
    try {
      const store = new HistoryStore(50, tmpDir);
      const c1 = store.add(makeEntry(1, 'https://claude.ai/chat/1', 'claude'));
      const g1 = store.add(makeEntry(2, 'https://chatgpt.com/c/1', 'chatgpt'));
      const c2 = store.add(makeEntry(3, 'https://claude.ai/chat/2', 'claude'));
      const c3 = store.add(makeEntry(4, 'https://claude.ai/chat/3', 'claude'));
      store.setHiddenById(c3.id, true);

      const claudeVisible = store.list(2, 'https://claude.ai/chat/99', { includeHidden: false });
      assert.deepEqual(
        claudeVisible.map((x) => x.id),
        [c2.id, c1.id],
      );

      const claudeWithHidden = store.list(3, 'https://claude.ai/chat/99', { includeHidden: true });
      assert.deepEqual(
        claudeWithHidden.map((x) => x.id),
        [c3.id, c2.id, c1.id],
      );

      const gptVisible = store.list(2, 'https://chatgpt.com/c/99', { includeHidden: false });
      assert.deepEqual(
        gptVisible.map((x) => x.id),
        [g1.id],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

async function startServerWithSeed(dataDir: string, rootTmpDir: string) {
  const cfg = loadConfig({
    host: '127.0.0.1',
    port: 0,
    pairingToken: TOKEN,
    pairingTokenFile: path.join(rootTmpDir, '.pairing-token'),
    browserMode: 'persistent',
    browserProfileDir: path.join(rootTmpDir, 'profile'),
    dataDir,
    headless: true,
    browserAutostart: false,
    suppressPairingBanner: true,
    authScanIntervalMs: 60_000,
  });
  const bridge = await createBridgeServer(cfg, createLogger(() => {}));
  return {
    bridge,
    baseUrl: `http://127.0.0.1:${bridge.port}`,
  };
}

describe('HTTP history hide/unhide/delete endpoints', () => {
  it('supports auth, CORS PATCH, validation, persistence across reload, includeHidden=0, and permanent delete', async () => {
    const tmpDir = makeTmpDir('.tmp-history-hide-http-');
    const dataDir = path.join(tmpDir, 'data');
    try {
      const seed = new HistoryStore(50, dataDir);
      const e1 = seed.add(makeEntry(1, 'https://claude.ai/chat/1', 'claude'));
      const e2 = seed.add(makeEntry(2, 'https://chatgpt.com/c/1', 'chatgpt'));
      const e3 = seed.add(makeEntry(3, 'https://claude.ai/chat/2', 'claude'));

      let srv = await startServerWithSeed(dataDir, tmpDir);
      const authHeaders = {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      };

      try {
        // CORS preflight includes PATCH
        const preflight = await fetch(`${srv.baseUrl}/api/history/${e3.id}`, {
          method: 'OPTIONS',
          headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'PATCH' },
        });
        assert.equal(preflight.status, 204);
        assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /\bPATCH\b/);

        // Auth required
        const unauth = await fetch(`${srv.baseUrl}/api/history/${e3.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hidden: true }),
        });
        assert.equal(unauth.status, 401);

        // Input validation
        const badType = await fetch(`${srv.baseUrl}/api/history/${e3.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ hidden: 'yes' }),
        });
        assert.equal(badType.status, 400);

        const missingField = await fetch(`${srv.baseUrl}/api/history/${e3.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(missingField.status, 400);

        const badJson = await fetch(`${srv.baseUrl}/api/history/${e3.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: '{not-json',
        });
        assert.equal(badJson.status, 400);

        // Unknown id -> 404
        const unknown = await fetch(`${srv.baseUrl}/api/history/does-not-exist`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ hidden: true }),
        });
        assert.equal(unknown.status, 404);

        // Missing/blank ids must NEVER fall through to clear all history
        const patchNoId = await fetch(`${srv.baseUrl}/api/history/`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ hidden: true }),
        });
        assert.equal(patchNoId.status, 400);

        const delTrailingSlash = await fetch(`${srv.baseUrl}/api/history/`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        assert.equal(delTrailingSlash.status, 400);

        const delWhitespace = await fetch(`${srv.baseUrl}/api/history/%20`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        assert.equal(delWhitespace.status, 400);

        // Hide newest item e3
        const hideRes = await fetch(`${srv.baseUrl}/api/history/${encodeURIComponent(e3.id)}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ hidden: true }),
        });
        assert.equal(hideRes.status, 200);
        const hideJson = (await hideRes.json()) as { ok: boolean; item: { id: string; hidden?: boolean } };
        assert.equal(hideJson.ok, true);
        assert.equal(hideJson.item.id, e3.id);
        assert.equal(hideJson.item.hidden, true);

        // Default GET includes hidden items
        const allRes = await fetch(`${srv.baseUrl}/api/history?limit=10`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        const allJson = (await allRes.json()) as { items: Array<{ id: string; hidden?: boolean }> };
        assert.equal(allJson.items.length, 3);
        assert.equal(allJson.items[0]?.id, e3.id);
        assert.equal(allJson.items[0]?.hidden, true);

        // includeHidden=0 excludes hidden before limit (limit=2 still returns 2 visible items)
        const visRes = await fetch(`${srv.baseUrl}/api/history?limit=2&includeHidden=0`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        const visJson = (await visRes.json()) as { items: Array<{ id: string }> };
        assert.deepEqual(
          visJson.items.map((x) => x.id),
          [e2.id, e1.id],
        );
      } finally {
        await srv.bridge.close();
      }

      // Restart bridge server to verify persistence across reload
      srv = await startServerWithSeed(dataDir, tmpDir);
      try {
        const reloadRes = await fetch(`${srv.baseUrl}/api/history?limit=10`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        const reloadJson = (await reloadRes.json()) as { items: Array<{ id: string; hidden?: boolean }> };
        assert.equal(reloadJson.items.length, 3);
        assert.equal(reloadJson.items.find((x) => x.id === e3.id)?.hidden, true);

        // Unhide e3
        const unhideRes = await fetch(`${srv.baseUrl}/api/history/${encodeURIComponent(e3.id)}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ hidden: false }),
        });
        assert.equal(unhideRes.status, 200);
        const unhideJson = (await unhideRes.json()) as { ok: boolean; item: { hidden?: boolean } };
        assert.equal(unhideJson.item.hidden, undefined);

        // Hide again then permanently DELETE
        const rehide = await fetch(`${srv.baseUrl}/api/history/${encodeURIComponent(e3.id)}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ hidden: true }),
        });
        assert.equal(rehide.status, 200);

        const delRes = await fetch(`${srv.baseUrl}/api/history/${encodeURIComponent(e3.id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        assert.equal(delRes.status, 200);
        const delJson = (await delRes.json()) as { ok: boolean; deletedId: string };
        assert.equal(delJson.ok, true);
        assert.equal(delJson.deletedId, e3.id);

        const afterDel = await fetch(`${srv.baseUrl}/api/history?limit=10`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        const afterDelJson = (await afterDel.json()) as { items: Array<{ id: string }> };
        assert.deepEqual(
          afterDelJson.items.map((x) => x.id),
          [e2.id, e1.id],
        );
      } finally {
        await srv.bridge.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
