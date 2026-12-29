import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_ELEVENLABS_STT_MODEL,
  ELEVENLABS_STT_MODELS,
  loadConfig,
  parseSttProvider,
} from '../src/config.js';
import { createLogger, redactValue } from '../src/logger.js';
import { createBridgeServer } from '../src/server.js';
import { SettingsStore } from '../src/settings.js';
import {
  ELEVENLABS_STT_ENDPOINT,
  ElevenLabsSttAdapter,
  SttNoResponseError,
} from '../src/stt.js';
import { pcm16ToWav } from '../src/wav.js';

// Synthetic non-sk- prefixed test key so secret scanners stay clean.
const TEST_ELEVENLABS_KEY = 'TEST_FAKE_ELEVENLABS_KEY_VALUE_98765';
const TEST_PAIRING_TOKEN = 'dummy-elevenlabs-settings-test-token-012345';

function makeTempWav(): { dir: string; wavPath: string; wavBuf: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-elevenlabs-stt-'));
  const wavPath = path.join(dir, 'sample.wav');
  const wavBuf = pcm16ToWav(Buffer.alloc(320, 1), 16000, 1);
  fs.writeFileSync(wavPath, wavBuf);
  return { dir, wavPath, wavBuf };
}

describe('ElevenLabs config & logger helpers', () => {
  it('exposes defaults, parses provider values, and reads env/overrides', () => {
    assert.equal(DEFAULT_ELEVENLABS_STT_MODEL, 'scribe_v3');
    assert.deepEqual([...ELEVENLABS_STT_MODELS], ['scribe_v3']);
    assert.equal(parseSttProvider('elevenlabs'), 'elevenlabs');
    assert.equal(parseSttProvider(' ElevenLabs '), 'elevenlabs');

    const prevKey = process.env.ELEVENLABS_API_KEY;
    const prevModel = process.env.ELEVENLABS_STT_MODEL;
    try {
      process.env.ELEVENLABS_API_KEY = TEST_ELEVENLABS_KEY;
      process.env.ELEVENLABS_STT_MODEL = 'scribe_v3_custom';
      const fromEnv = loadConfig({ browserAutostart: false });
      assert.equal(fromEnv.elevenlabsApiKey, TEST_ELEVENLABS_KEY);
      assert.equal(fromEnv.elevenlabsSttModel, 'scribe_v3_custom');

      const overridden = loadConfig({
        browserAutostart: false,
        elevenlabsApiKey: 'OVERRIDE_KEY_123',
        elevenlabsSttModel: 'scribe_v3',
      });
      assert.equal(overridden.elevenlabsApiKey, 'OVERRIDE_KEY_123');
      assert.equal(overridden.elevenlabsSttModel, 'scribe_v3');
    } finally {
      if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY;
      else process.env.ELEVENLABS_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.ELEVENLABS_STT_MODEL;
      else process.env.ELEVENLABS_STT_MODEL = prevModel;
    }
  });

  it('redacts elevenlabsApiKey fields and xi-api-key header strings in logger', () => {
    const out = redactValue({
      elevenlabsApiKey: TEST_ELEVENLABS_KEY,
      headerText: `xi-api-key: ${TEST_ELEVENLABS_KEY}`,
    }) as Record<string, unknown>;
    assert.equal(out.elevenlabsApiKey, '[REDACTED]');
    assert.equal(out.headerText, 'xi-api-key: [REDACTED]');
  });
});

describe('ElevenLabsSttAdapter', () => {
  it('posts multipart FormData with exact fields, xi-api-key header, and language_code mapping', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      const captured: Array<{
        url: string;
        method: string;
        xiApiKey: string | null;
        contentType: string | null;
        form: FormData;
        keys: string[];
      }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        const form = init?.body as FormData;
        captured.push({
          url: String(input),
          method: String(init?.method ?? ''),
          xiApiKey: headers.get('xi-api-key'),
          contentType: headers.get('content-type'),
          form,
          keys: [...form.keys()].sort(),
        });
        return new Response(
          JSON.stringify({
            text: '  안녕하세요 ElevenLabs  ',
            language_code: 'ko',
            language_probability: 0.99,
            words: [{ text: '안녕하세요', start: 0, end: 0.5 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const adapter = new ElevenLabsSttAdapter('scribe_v3', TEST_ELEVENLABS_KEY, 5000, mockFetch);
      assert.equal(adapter.name, 'elevenlabs');
      assert.equal(adapter.available, true);
      assert.equal(adapter.detail, 'ElevenLabs STT (scribe_v3)');

      const koResult = await adapter.transcribe(wavPath, 'ko-KR');
      assert.equal(koResult, '안녕하세요 ElevenLabs');
      assert.equal(captured[0].url, ELEVENLABS_STT_ENDPOINT);
      assert.equal(captured[0].method, 'POST');
      assert.equal(captured[0].xiApiKey, TEST_ELEVENLABS_KEY);
      assert.equal(captured[0].contentType, null, 'must let fetch set multipart boundary');
      assert.deepEqual(captured[0].keys, ['file', 'language_code', 'model_id', 'tag_audio_events']);
      assert.equal(captured[0].form.get('model_id'), 'scribe_v3');
      assert.equal(captured[0].form.get('tag_audio_events'), 'false');
      assert.equal(captured[0].form.get('language_code'), 'ko');
      const uploaded = captured[0].form.get('file') as File;
      assert.equal(uploaded.name, 'audio.wav');
      assert.equal(uploaded.size, wavBuf.byteLength);

      await adapter.transcribe(wavPath, 'en_US');
      assert.deepEqual(captured[1].keys, ['file', 'language_code', 'model_id', 'tag_audio_events']);
      assert.equal(captured[1].form.get('tag_audio_events'), 'false');
      assert.equal(captured[1].form.get('language_code'), 'en');

      // auto and empty omit language_code completely
      await adapter.transcribe(wavPath, 'auto');
      assert.deepEqual(captured[2].keys, ['file', 'model_id', 'tag_audio_events']);
      assert.equal(captured[2].form.get('tag_audio_events'), 'false');
      assert.equal(captured[2].form.get('language_code'), null);

      await adapter.transcribe(wavPath, '');
      assert.deepEqual(captured[3].keys, ['file', 'model_id', 'tag_audio_events']);
      assert.equal(captured[3].form.get('tag_audio_events'), 'false');
      assert.equal(captured[3].form.get('language_code'), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops audio_event entries from words while preserving bracketed words and text fallback', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      const makeAdapter = (payload: unknown) =>
        new ElevenLabsSttAdapter(
          'scribe_v3',
          TEST_ELEVENLABS_KEY,
          5000,
          async () =>
            new Response(JSON.stringify(payload), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        );

      // Drops audio_event entries and collapses leftover horizontal spaces
      assert.equal(
        await makeAdapter({
          text: 'Hello (laughter) world [laughs]',
          words: [
            { text: 'Hello', type: 'word' },
            { text: ' ', type: 'spacing' },
            { text: '(laughter)', type: 'audio_event' },
            { text: ' ', type: 'spacing' },
            { text: 'world', type: 'word' },
            { text: ' ', type: 'spacing' },
            { text: '[laughs]', type: 'audio_event' },
          ],
        }).transcribe(wavPath, 'en'),
        'Hello world',
      );

      // Preserves bracketed/parenthesized normal words alongside an audio_event
      assert.equal(
        await makeAdapter({
          text: '[laughs] [test] (note)',
          words: [
            { text: '[laughs]', type: 'audio_event' },
            { text: ' ', type: 'spacing' },
            { text: '[test]', type: 'word' },
            { text: ' ', type: 'spacing' },
            { text: '(note)', type: 'word' },
          ],
        }).transcribe(wavPath, 'en'),
        '[test] (note)',
      );

      // No audio_event present: keeps data.text verbatim (trimmed), preserving bracketed words
      assert.equal(
        await makeAdapter({
          text: '  [test] (note)  ',
          words: [
            { text: '[test]', type: 'word' },
            { text: ' ', type: 'spacing' },
            { text: '(note)', type: 'word' },
          ],
        }).transcribe(wavPath, 'en'),
        '[test] (note)',
      );

      // Audio-event-only response (with spacing) returns ''
      assert.equal(
        await makeAdapter({
          text: '(laughter) [laughs]',
          words: [
            { text: '(laughter)', type: 'audio_event' },
            { text: ' ', type: 'spacing' },
            { text: '[laughs]', type: 'audio_event' },
          ],
        }).transcribe(wavPath, 'en'),
        '',
      );

      // Missing or non-array words still uses trimmed data.text
      assert.equal(
        await makeAdapter({ text: '  plain [bracket] text  ' }).transcribe(wavPath, 'en'),
        'plain [bracket] text',
      );
      assert.equal(
        await makeAdapter({ text: '  fallback text  ', words: 'invalid' }).transcribe(wavPath, 'en'),
        'fallback text',
      );

      // Malformed entries in words are handled safely without throwing
      assert.equal(
        await makeAdapter({
          text: 'ignored when audio_event exists',
          words: [
            null,
            'bad',
            {},
            { type: 'word', text: 123 },
            { text: 'keep' },
            { type: 'spacing', text: ' ' },
            { type: 'audio_event', text: '[cough]' },
            { type: 'spacing', text: ' ' },
            { type: 'word', text: 'this' },
          ],
        }).transcribe(wavPath, 'en'),
        'keep this',
      );

      // Non-object JSON payload returns ''
      assert.equal(await makeAdapter(null).transcribe(wavPath, 'en'), '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps HTTP 400/401/403/429 errors cleanly (including detail.message) and redacts the key', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      for (const [status, expected] of [
        [400, /ElevenLabs STT rejected the request \(400 Bad Request\)/],
        [401, /ElevenLabs STT authentication failed \(401 Unauthorized\)/],
        [403, /ElevenLabs STT access denied \(403 Forbidden\)/],
        [429, /ElevenLabs STT rate limit or quota exceeded \(429 Too Many Requests\)/],
      ] as const) {
        const errFetch: typeof fetch = async () =>
          new Response(
            JSON.stringify({ detail: { status: 'invalid_api_key', message: `bad ${TEST_ELEVENLABS_KEY}` } }),
            { status },
          );
        const adapter = new ElevenLabsSttAdapter('scribe_v3', TEST_ELEVENLABS_KEY, 5000, errFetch);
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, expected);
            assert.ok(!err.message.includes(TEST_ELEVENLABS_KEY), 'must scrub ElevenLabs key from error');
            assert.ok(err.message.includes('[REDACTED]'));
            return true;
          },
        );
      }

      const missingKey = new ElevenLabsSttAdapter('scribe_v3', '');
      assert.equal(missingKey.available, false);
      assert.equal(missingKey.detail, 'ElevenLabs STT (scribe_v3) - API key not set');
      await assert.rejects(
        () => missingKey.transcribe(wavPath, 'ko'),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(
            err.message,
            'ElevenLabs API key is not configured. Set it in STT Engine Settings or ELEVENLABS_API_KEY.',
          );
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws SttNoResponseError (504 stt_no_response) on timeout', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      const hangFetch: typeof fetch = async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      const adapter = new ElevenLabsSttAdapter('scribe_v3', TEST_ELEVENLABS_KEY, 120, hangFetch);
      await assert.rejects(
        () => adapter.transcribe(wavPath, 'ko'),
        (err: unknown) => {
          assert.ok(err instanceof SttNoResponseError);
          assert.equal(err.code, 'stt_no_response');
          assert.equal(err.httpStatus, 504);
          assert.equal(err.provider, 'ElevenLabs');
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ElevenLabs SettingsStore & bridge server integration', () => {
  it('persists elevenlabsSttModel, masks key, reports /api/status, and returns 504 stt_no_response on timeout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-elevenlabs-srv-'));
    const dataDir = path.join(tmpDir, 'data');
    let shouldHang = false;
    const mockFetch: typeof fetch = async (_input, init) => {
      if (shouldHang) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }
      return new Response(JSON.stringify({ text: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const cfg = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: TEST_PAIRING_TOKEN,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir,
      headless: true,
      browserAutostart: false,
      sttAdapter: 'mock',
      sttProvider: 'local',
      elevenlabsSttModel: 'scribe_v3',
      elevenlabsApiKey: '',
      sttTimeoutMs: 500,
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const logs: string[] = [];
    const bridge = await createBridgeServer(cfg, createLogger((l) => logs.push(l)), {
      sttFetch: mockFetch,
    });

    const api = (p: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${TEST_PAIRING_TOKEN}`);
      }
      return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
    };

    try {
      const initGet = (await (await api('/api/settings')).json()) as Record<string, unknown>;
      assert.equal(initGet.elevenlabsSttModel, 'scribe_v3');
      assert.equal(initGet.hasElevenlabsApiKey, false);
      assert.equal('elevenlabsApiKey' in initGet, false);

      const putRes = await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sttProvider: 'elevenlabs',
          elevenlabsSttModel: 'scribe_v3',
          elevenlabsApiKey: TEST_ELEVENLABS_KEY,
        }),
      });
      assert.equal(putRes.status, 200);
      const putText = await putRes.text();
      assert.ok(!putText.includes(TEST_ELEVENLABS_KEY));
      const putJson = JSON.parse(putText) as { settings: Record<string, unknown> };
      assert.equal(putJson.settings.sttProvider, 'elevenlabs');
      assert.equal(putJson.settings.elevenlabsSttModel, 'scribe_v3');
      assert.equal(putJson.settings.hasElevenlabsApiKey, true);

      const statusSet = (await (await api('/api/status')).json()) as Record<string, unknown>;
      assert.equal(statusSet.sttProvider, 'elevenlabs');
      assert.equal(statusSet.sttModel, 'scribe_v3');
      assert.equal(statusSet.sttAvailable, true);

      const settingsRaw = fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8');
      assert.ok(!settingsRaw.includes(TEST_ELEVENLABS_KEY));
      assert.ok(!settingsRaw.includes('elevenlabsApiKey'));
      assert.ok(settingsRaw.includes('"elevenlabsSttModel": "scribe_v3"'));

      const secretsRaw = fs.readFileSync(path.join(dataDir, 'stt-secrets.json'), 'utf8');
      assert.ok(secretsRaw.includes(TEST_ELEVENLABS_KEY));

      // Voice prompt timeout -> 504 stt_no_response without falling back to local Whisper
      shouldHang = true;
      const wavBuf = pcm16ToWav(Buffer.alloc(3200, 1), 16000, 1);
      const voiceRes = await api('/api/voice-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wavBuf),
      });
      assert.equal(voiceRes.status, 504);
      const voiceErr = (await voiceRes.json()) as { code: string; sttProvider: string };
      assert.equal(voiceErr.code, 'stt_no_response');
      assert.equal(voiceErr.sttProvider, 'elevenlabs');

      // Clear key
      const clearRes = (await (
        await api('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clearElevenlabsApiKey: true }),
        })
      ).json()) as { settings: Record<string, unknown> };
      assert.equal(clearRes.settings.hasElevenlabsApiKey, false);

      const statusCleared = (await (await api('/api/status')).json()) as Record<string, unknown>;
      assert.equal(statusCleared.sttProvider, 'elevenlabs');
      assert.equal(statusCleared.sttModel, 'scribe_v3');
      assert.equal(statusCleared.sttAvailable, false);

      const reloaded = new SettingsStore(dataDir, cfg);
      assert.equal(reloaded.get().sttProvider, 'elevenlabs');
      assert.equal(reloaded.get().elevenlabsSttModel, 'scribe_v3');
      assert.equal(reloaded.get().hasElevenlabsApiKey, false);

      assert.ok(!logs.join('\n').includes(TEST_ELEVENLABS_KEY));
    } finally {
      await bridge.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
