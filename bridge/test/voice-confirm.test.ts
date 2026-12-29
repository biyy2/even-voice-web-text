import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createBridgeServer } from '../src/server.js';
import { pcm16ToWav } from '../src/wav.js';

const TOKEN = 'dummy-voice-confirm-token-0123456789';

function makeWav(): Buffer {
  const count = 8000;
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    pcm.writeInt16LE(Math.round(600 * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  }
  return pcm16ToWav(pcm, 16000, 1);
}

async function setup(sttText: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-voice-confirm-'));
  const sttFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({ text: sttText }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  const cfg = loadConfig({
    host: '127.0.0.1',
    port: 0,
    pairingToken: TOKEN,
    pairingTokenFile: path.join(tmpDir, '.pairing-token'),
    browserMode: 'persistent',
    browserProfileDir: path.join(tmpDir, 'profile'),
    dataDir: path.join(tmpDir, 'data'),
    headless: true,
    browserAutostart: false,
    sttProvider: 'gemini',
    geminiApiKey: 'FAKE_GEMINI_KEY',
    elevenlabsApiKey: 'FAKE_ELEVEN_KEY',
    quietVoiceBoost: false,
    suppressPairingBanner: true,
    authScanIntervalMs: 60_000,
  });
  const bridge = await createBridgeServer(cfg, createLogger(() => {}), { sttFetch });
  let sendCalls = 0;
  bridge.browser.sendPromptAndWait = async () => {
    sendCalls += 1;
    throw new Error('sendPromptAndWait must not be called for confirm=1');
  };
  const baseUrl = `http://127.0.0.1:${bridge.port}`;
  const close = async () => {
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return {
    bridge,
    tmpDir,
    baseUrl,
    getSendCalls: () => sendCalls,
    close,
  };
}

describe('POST /api/voice-prompt?confirm=1', () => {
  it('transcribes with whisper boost & boostStt override, cleans up, and returns transcript without sending', async () => {
    const s = await setup('오늘 서울 날씨 알려줘');
    try {
      const res = await fetch(`${s.baseUrl}/api/voice-prompt?confirm=1&boost=1&boostStt=elevenlabs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'audio/wav' },
        body: new Uint8Array(makeWav()),
      });
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(res.status, 200);
      assert.equal(json.ok, true);
      assert.equal(json.pendingConfirmation, true);
      assert.equal(json.transcript, '오늘 서울 날씨 알려줘');
      assert.equal(json.sttProvider, 'elevenlabs');
      assert.equal(typeof json.sttDurationMs, 'number');
      assert.equal(s.getSendCalls(), 0);

      // Temp wav directory must be empty after request completes
      const wavTmpDir = path.join(s.tmpDir, 'data', 'tmp');
      assert.deepEqual(fs.readdirSync(wavTmpDir), []);

      // History must remain empty (nothing sent)
      const histRes = await fetch(`${s.baseUrl}/api/history`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const histJson = (await histRes.json()) as { items: unknown[] };
      assert.equal(histJson.items.length, 0);

      // Progress must be finished and status idle
      const progRes = await fetch(`${s.baseUrl}/api/prompt/progress`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const progJson = (await progRes.json()) as { active: boolean; done: boolean };
      assert.equal(progJson.active, false);
      assert.equal(progJson.done, true);

      const statusRes = await fetch(`${s.baseUrl}/api/status`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const statusJson = (await statusRes.json()) as { phase: string; lastSttProvider: string };
      assert.equal(statusJson.phase, 'idle');
      assert.equal(statusJson.lastSttProvider, 'elevenlabs');
    } finally {
      await s.close();
    }
  });

  it('still returns 400 empty_speech when confirm=1 and transcript is empty', async () => {
    const s = await setup('');
    try {
      const res = await fetch(`${s.baseUrl}/api/voice-prompt?confirm=1&boost=1&boostStt=elevenlabs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'audio/wav' },
        body: new Uint8Array(makeWav()),
      });
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(res.status, 400);
      assert.equal(json.code, 'empty_speech');
      assert.equal(s.getSendCalls(), 0);
    } finally {
      await s.close();
    }
  });
});
