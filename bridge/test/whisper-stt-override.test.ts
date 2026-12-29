import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createBridgeServer, resolveVoiceSttOverride } from '../src/server.js';
import { pcm16ToWav } from '../src/wav.js';

const TOKEN = 'dummy-whisper-stt-override-token-012345';

function wav(): Buffer {
  const count = 8000;
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    pcm.writeInt16LE(Math.round(600 * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  }
  return pcm16ToWav(pcm, 16000, 1);
}

interface Opts {
  geminiKey?: string;
  elevenlabsKey?: string;
  openaiKey?: string;
  groqKey?: string;
}

async function setup(opts: Opts) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-boost-stt-'));
  const hosts: string[] = [];
  const logs: string[] = [];
  const sttFetch: typeof fetch = async (input) => {
    hosts.push(new URL(String(input)).hostname);
    return new Response(
      JSON.stringify({ text: '', candidates: [{ content: { parts: [{ text: '' }] } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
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
    geminiSttModel: 'gemini-transcribe-1',
    geminiApiKey: opts.geminiKey ?? '',
    elevenlabsApiKey: opts.elevenlabsKey ?? '',
    openaiApiKey: opts.openaiKey ?? '',
    groqApiKey: opts.groqKey ?? '',
    quietVoiceBoost: false,
    suppressPairingBanner: true,
    authScanIntervalMs: 60_000,
  });
  const bridge = await createBridgeServer(cfg, createLogger((l) => logs.push(l)), { sttFetch });
  const body = wav();
  const post = async (query: string) => {
    const res = await fetch('http://127.0.0.1:' + bridge.port + '/api/voice-prompt' + query, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'audio/wav' },
      body: new Uint8Array(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const close = async () => {
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { bridge, hosts, logs, post, close };
}

describe('whisper-mode dedicated STT override (boostStt)', () => {
  it('resolveVoiceSttOverride validates providers and ignores when boost off/absent', () => {
    assert.deepEqual(resolveVoiceSttOverride(true, null), { kind: 'none' });
    assert.deepEqual(resolveVoiceSttOverride(false, 'elevenlabs'), { kind: 'none' });
    assert.deepEqual(resolveVoiceSttOverride(false, 'bogus'), { kind: 'none' });
    for (const p of ['local', 'gemini', 'openai', 'groq', 'elevenlabs', 'clova']) {
      assert.deepEqual(resolveVoiceSttOverride(true, p), { kind: 'override', provider: p });
    }
    assert.deepEqual(resolveVoiceSttOverride(true, ' ElevenLabs '), { kind: 'override', provider: 'elevenlabs' });
    assert.deepEqual(resolveVoiceSttOverride(true, ''), { kind: 'invalid' });
    assert.deepEqual(resolveVoiceSttOverride(true, 'bogus'), { kind: 'invalid' });
  });

  it('uses the override provider per request, the normal provider otherwise, and never changes saved sttProvider', async () => {
    const s = await setup({ geminiKey: 'FAKE_GEMINI_KEY_1', elevenlabsKey: 'FAKE_ELEVEN_KEY_1', openaiKey: 'FAKE_OPENAI_KEY_1', groqKey: 'FAKE_GROQ_KEY_1' });
    try {
      let r = await s.post('?boost=1&boostStt=elevenlabs');
      assert.equal(r.status, 400);
      assert.equal(r.json.sttProvider, 'elevenlabs');
      assert.equal(s.hosts.at(-1), 'api.elevenlabs.io');

      r = await s.post('?boost=1&boostStt=openai');
      assert.equal(r.json.sttProvider, 'openai');
      assert.equal(s.hosts.at(-1), 'api.openai.com');

      r = await s.post('?boost=1&boostStt=groq');
      assert.equal(r.json.sttProvider, 'groq');
      assert.equal(s.hosts.at(-1), 'api.groq.com');

      r = await s.post('?boost=1&boostStt=gemini');
      assert.equal(r.json.sttProvider, 'gemini');
      assert.equal(s.hosts.at(-1), 'generativelanguage.googleapis.com');

      // boost off: override ignored (even an invalid one), normal provider used
      r = await s.post('?boost=0&boostStt=elevenlabs');
      assert.equal(r.json.sttProvider, 'gemini');
      assert.equal(s.hosts.at(-1), 'generativelanguage.googleapis.com');
      r = await s.post('?boost=0&boostStt=bogus');
      assert.equal(r.json.sttProvider, 'gemini');

      // boost on, boostStt absent: normal provider
      r = await s.post('?boost=1');
      assert.equal(r.json.sttProvider, 'gemini');
      r = await s.post('');
      assert.equal(r.json.sttProvider, 'gemini');

      assert.equal(s.bridge.settings.get().sttProvider, 'gemini');
      const joined = s.logs.join('\n');
      assert.ok(joined.includes('whisper_override'));
      assert.ok(joined.includes('whisper_mode_off'));
      assert.ok(joined.includes('no_override'));
      assert.ok(!joined.includes('FAKE_ELEVEN_KEY_1') && !joined.includes('FAKE_GEMINI_KEY_1'));
    } finally {
      await s.close();
    }
  });

  it('returns 400 for unknown or empty boostStt when boost is on, before any STT call', async () => {
    const s = await setup({ geminiKey: 'FAKE_GEMINI_KEY_1' });
    try {
      for (const q of ['?boost=1&boostStt=bogus', '?boost=1&boostStt=']) {
        const r = await s.post(q);
        assert.equal(r.status, 400);
        assert.equal(r.json.code, 'invalid_boost_stt');
        assert.ok(String(r.json.error).includes('boostStt'));
      }
      assert.equal(s.hosts.length, 0);
    } finally {
      await s.close();
    }
  });

  it('errors without fallback when the dedicated provider has no key, and works when only it has a key', async () => {
    const s = await setup({ geminiKey: 'FAKE_GEMINI_KEY_1' });
    try {
      const r = await s.post('?boost=1&boostStt=elevenlabs');
      assert.equal(r.status, 503);
      assert.equal(r.json.sttProvider, 'elevenlabs');
      assert.ok(String(r.json.error).toLowerCase().includes('api key'));
      assert.equal(s.hosts.length, 0, 'must not fall back to the normal provider');
      assert.equal(s.bridge.settings.get().sttProvider, 'gemini');
    } finally {
      await s.close();
    }
    const s2 = await setup({ elevenlabsKey: 'FAKE_ELEVEN_KEY_2' });
    try {
      const normal = await s2.post('?boost=0');
      assert.equal(normal.status, 503);
      assert.equal(normal.json.sttProvider, 'gemini');
      const r = await s2.post('?boost=1&boostStt=elevenlabs');
      assert.equal(r.status, 400);
      assert.equal(r.json.sttProvider, 'elevenlabs');
      assert.deepEqual(s2.hosts, ['api.elevenlabs.io']);
    } finally {
      await s2.close();
    }
  });
});