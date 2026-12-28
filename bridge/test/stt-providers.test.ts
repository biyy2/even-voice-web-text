import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GROQ_STT_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_SHOW_STT_TIME,
  DEFAULT_STT_PROVIDER,
  loadConfig,
  parseSttProvider,
} from '../src/config.js';
import { createLogger, redactValue } from '../src/logger.js';
import { createBridgeServer } from '../src/server.js';
import { SettingsStore } from '../src/settings.js';
import {
  GeminiSttAdapter,
  GROQ_STT_ENDPOINT,
  GroqSttAdapter,
  isDedicatedGeminiTranscribeModel,
  mapToBcp47,
  OpenAiSttAdapter,
} from '../src/stt.js';
import { pcm16ToWav } from '../src/wav.js';

// Use deliberately non-sk- prefixed synthetic test values so secret scanners stay clean.
const TEST_GEMINI_KEY = 'TEST_FAKE_GEMINI_KEY_VALUE_12345';
const TEST_OPENAI_KEY = 'TEST_FAKE_OPENAI_KEY_VALUE_67890';
const TEST_GROQ_KEY = 'TEST_FAKE_GROQ_KEY_VALUE_54321';
const TEST_PAIRING_TOKEN = 'dummy-stt-settings-test-token-012345';

function makeTempWav(): { dir: string; wavPath: string; wavBuf: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-cloud-stt-'));
  const wavPath = path.join(dir, 'sample.wav');
  const wavBuf = pcm16ToWav(Buffer.alloc(320, 1), 16000, 1);
  fs.writeFileSync(wavPath, wavBuf);
  return { dir, wavPath, wavBuf };
}

describe('STT provider config & helpers', () => {
  it('parses provider values safely and uses defaults', () => {
    assert.equal(DEFAULT_STT_PROVIDER, 'local');
    assert.equal(DEFAULT_GEMINI_STT_MODEL, 'gemini-transcribe-1');
    assert.equal(DEFAULT_OPENAI_STT_MODEL, 'gpt-transcribe');
    assert.equal(DEFAULT_GROQ_STT_MODEL, 'whisper-large-v3-turbo');
    assert.equal(DEFAULT_SHOW_STT_TIME, false);
    assert.equal(parseSttProvider('local'), 'local');
    assert.equal(parseSttProvider('GEMINI'), 'gemini');
    assert.equal(parseSttProvider(' OpenAI '), 'openai');
    assert.equal(parseSttProvider(' Groq '), 'groq');
    assert.equal(parseSttProvider('unknown'), 'local');
    assert.equal(parseSttProvider(undefined, 'openai'), 'openai');
  });

  it('maps language codes to BCP-47 and detects dedicated Gemini transcribe models', () => {
    assert.equal(mapToBcp47('auto'), '');
    assert.equal(mapToBcp47(''), '');
    assert.equal(mapToBcp47('ko'), 'ko-KR');
    assert.equal(mapToBcp47('en'), 'en-US');
    assert.equal(mapToBcp47('ja'), 'ja-JP');
    assert.equal(mapToBcp47('en_gb'), 'en-GB');
    assert.equal(isDedicatedGeminiTranscribeModel('gemini-transcribe-1'), true);
    assert.equal(isDedicatedGeminiTranscribeModel('gemini-3.5-transcribe'), true);
    assert.equal(isDedicatedGeminiTranscribeModel('gemini-3.5-flash-lite'), false);
    assert.equal(isDedicatedGeminiTranscribeModel('gemini-3.8-flash'), false);
  });

  it('redacts API key fields and x-goog-api-key header strings in logger', () => {
    const out = redactValue({
      geminiApiKey: TEST_GEMINI_KEY,
      openaiApiKey: TEST_OPENAI_KEY,
      groqApiKey: TEST_GROQ_KEY,
      api_key: TEST_OPENAI_KEY,
      headerText: `x-goog-api-key: ${TEST_GEMINI_KEY}`,
    }) as Record<string, unknown>;
    assert.equal(out.geminiApiKey, '[REDACTED]');
    assert.equal(out.openaiApiKey, '[REDACTED]');
    assert.equal(out.groqApiKey, '[REDACTED]');
    assert.equal(out.api_key, '[REDACTED]');
    assert.equal(out.headerText, 'x-goog-api-key: [REDACTED]');
  });
});

describe('GeminiSttAdapter', () => {
  it('sends dedicated audio-only request for gemini-transcribe-1 and filters thought parts', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      let capturedUrl = '';
      let capturedHeaders: Headers | null = null;
      let capturedBody: Record<string, unknown> | null = null;

      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: 'internal reasoning' },
                    { audioTranscription: { text: '안녕하세요 ' } },
                    { text: '테스트입니다' },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const adapter = new GeminiSttAdapter('gemini-transcribe-1', TEST_GEMINI_KEY, 5000, mockFetch);
      assert.equal(adapter.name, 'gemini');
      assert.equal(adapter.available, true);

      const transcript = await adapter.transcribe(wavPath, 'ko');
      assert.equal(transcript, '안녕하세요 테스트입니다');
      assert.equal(
        capturedUrl,
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent',
      );
      assert.ok(!capturedUrl.includes('key='));
      assert.ok(!capturedUrl.includes(TEST_GEMINI_KEY));
      assert.equal(capturedHeaders!.get('x-goog-api-key'), TEST_GEMINI_KEY);
      assert.equal(capturedHeaders!.get('content-type'), 'application/json');

      const contents = capturedBody!.contents as Array<{ parts: Array<Record<string, unknown>> }>;
      assert.equal(contents[0].parts.length, 1);
      assert.deepEqual(contents[0].parts[0].inlineData, {
        mimeType: 'audio/wav',
        data: wavBuf.toString('base64'),
      });
      const genCfg = capturedBody!.generationConfig as Record<string, unknown>;
      assert.deepEqual(genCfg.audioTranscriptionConfig, {
        languageCodes: ['ko-KR'],
        mode: 'VERBATIM',
      });
      assert.equal('temperature' in genCfg, false);

      // auto language sends empty languageCodes
      await adapter.transcribe(wavPath, 'auto');
      const autoCfg = (capturedBody!.generationConfig as { audioTranscriptionConfig: { languageCodes: string[] } })
        .audioTranscriptionConfig;
      assert.deepEqual(autoCfg.languageCodes, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends prompt + inline_data + thinkingConfig for general models and never sends temperature', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      const seenBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: 'skip me' },
                    { text: '  Hello world  ' },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const liteAdapter = new GeminiSttAdapter('gemini-3.5-flash-lite', TEST_GEMINI_KEY, 5000, mockFetch);
      assert.equal(await liteAdapter.transcribe(wavPath, 'en'), 'Hello world');
      const liteParts = (seenBodies[0].contents as Array<{ parts: Array<Record<string, unknown>> }>)[0].parts;
      assert.equal(liteParts.length, 2);
      assert.ok(String(liteParts[0].text).includes('Transcribe the speech in this audio verbatim'));
      assert.ok(String(liteParts[0].text).includes('en'));
      assert.deepEqual(liteParts[1].inline_data, {
        mime_type: 'audio/wav',
        data: wavBuf.toString('base64'),
      });
      const liteGen = seenBodies[0].generationConfig as Record<string, unknown>;
      assert.equal('temperature' in liteGen, false);
      assert.deepEqual(liteGen.thinkingConfig, { thinkingLevel: 'minimal', includeThoughts: false });

      const flash38Adapter = new GeminiSttAdapter('gemini-3.8-flash', TEST_GEMINI_KEY, 5000, mockFetch);
      await flash38Adapter.transcribe(wavPath, 'auto');
      const flash38Gen = seenBodies[1].generationConfig as Record<string, unknown>;
      assert.equal('temperature' in flash38Gen, false);
      assert.deepEqual(flash38Gen.thinkingConfig, { thinkingLevel: 'low', includeThoughts: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces clear errors for 400/401/403/429 without leaking the API key', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      for (const [status, expected] of [
        [400, /400 Bad Request/],
        [401, /401 Unauthorized/],
        [403, /403 Forbidden/],
        [429, /429 Too Many Requests/],
      ] as const) {
        const errFetch: typeof fetch = async () =>
          new Response(JSON.stringify({ error: { message: `bad with ${TEST_GEMINI_KEY}` } }), { status });
        const adapter = new GeminiSttAdapter('gemini-transcribe-1', TEST_GEMINI_KEY, 5000, errFetch);
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, expected);
            assert.ok(!err.message.includes(TEST_GEMINI_KEY), 'must scrub API key from error');
            return true;
          },
        );
      }

      const missingKey = new GeminiSttAdapter('gemini-transcribe-1', '');
      assert.equal(missingKey.available, false);
      await assert.rejects(() => missingKey.transcribe(wavPath, 'ko'), /API key is not configured/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('OpenAiSttAdapter', () => {
  it('uses languages[] for gpt-transcribe and language for legacy models without manual Content-Type', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      const captured: Array<{
        url: string;
        auth: string | null;
        contentType: string | null;
        form: FormData;
      }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        captured.push({
          url: String(input),
          auth: headers.get('authorization'),
          contentType: headers.get('content-type'),
          form: init?.body as FormData,
        });
        return new Response(JSON.stringify({ text: '  Transcribed ok  ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const gptTranscribe = new OpenAiSttAdapter('gpt-transcribe', TEST_OPENAI_KEY, 5000, mockFetch);
      assert.equal(await gptTranscribe.transcribe(wavPath, 'ko'), 'Transcribed ok');
      assert.equal(captured[0].url, 'https://api.openai.com/v1/audio/transcriptions');
      assert.equal(captured[0].auth, `Bearer ${TEST_OPENAI_KEY}`);
      assert.equal(captured[0].contentType, null, 'must let FormData set multipart boundary');
      assert.equal(captured[0].form.get('model'), 'gpt-transcribe');
      assert.equal(captured[0].form.get('response_format'), 'json');
      assert.deepEqual(captured[0].form.getAll('languages[]'), ['ko']);
      assert.equal(captured[0].form.get('language'), null);
      const uploadedFile = captured[0].form.get('file') as File;
      assert.equal(uploadedFile.name, 'audio.wav');
      assert.equal(uploadedFile.size, wavBuf.byteLength);

      const whisper1 = new OpenAiSttAdapter('whisper-1', TEST_OPENAI_KEY, 5000, mockFetch);
      assert.equal(await whisper1.transcribe(wavPath, 'en'), 'Transcribed ok');
      assert.equal(captured[1].form.get('model'), 'whisper-1');
      assert.equal(captured[1].form.get('language'), 'en');
      assert.deepEqual(captured[1].form.getAll('languages[]'), []);

      // auto sends neither language nor languages[]
      await gptTranscribe.transcribe(wavPath, 'auto');
      assert.deepEqual(captured[2].form.getAll('languages[]'), []);
      assert.equal(captured[2].form.get('language'), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces clear errors for 400/401/403/429 without leaking the API key', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      for (const [status, expected] of [
        [400, /400 Bad Request/],
        [401, /401 Unauthorized/],
        [403, /403 Forbidden/],
        [429, /429 Too Many Requests/],
      ] as const) {
        const errFetch: typeof fetch = async () =>
          new Response(JSON.stringify({ error: { message: `denied ${TEST_OPENAI_KEY}` } }), { status });
        const adapter = new OpenAiSttAdapter('gpt-transcribe', TEST_OPENAI_KEY, 5000, errFetch);
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'en'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, expected);
            assert.ok(!err.message.includes(TEST_OPENAI_KEY), 'must scrub API key from error');
            return true;
          },
        );
      }

      const missingKey = new OpenAiSttAdapter('gpt-transcribe', '');
      assert.equal(missingKey.available, false);
      await assert.rejects(() => missingKey.transcribe(wavPath, 'en'), /API key is not configured/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GroqSttAdapter', () => {
  it('posts OpenAI-compatible multipart FormData to Groq endpoint with language handling', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      const captured: Array<{
        url: string;
        auth: string | null;
        contentType: string | null;
        form: FormData;
      }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        captured.push({
          url: String(input),
          auth: headers.get('authorization'),
          contentType: headers.get('content-type'),
          form: init?.body as FormData,
        });
        return new Response(JSON.stringify({ text: '  안녕하세요 Groq  ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const adapter = new GroqSttAdapter('whisper-large-v3-turbo', TEST_GROQ_KEY, 5000, mockFetch);
      assert.equal(adapter.name, 'groq');
      assert.equal(adapter.available, true);
      assert.equal(await adapter.transcribe(wavPath, 'ko-KR'), '안녕하세요 Groq');
      assert.equal(captured[0].url, GROQ_STT_ENDPOINT);
      assert.equal(captured[0].auth, `Bearer ${TEST_GROQ_KEY}`);
      assert.equal(captured[0].contentType, null);
      assert.equal(captured[0].form.get('model'), 'whisper-large-v3-turbo');
      assert.equal(captured[0].form.get('response_format'), 'json');
      assert.equal(captured[0].form.get('language'), 'ko');
      const uploaded = captured[0].form.get('file') as File;
      assert.equal(uploaded.name, 'audio.wav');
      assert.equal(uploaded.size, wavBuf.byteLength);

      await adapter.transcribe(wavPath, 'auto');
      assert.equal(captured[1].form.get('language'), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces clear errors for 400/401/403/429 without leaking the Groq API key', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      for (const [status, expected] of [
        [400, /400 Bad Request/],
        [401, /401 Unauthorized/],
        [403, /403 Forbidden/],
        [429, /429 Too Many Requests/],
      ] as const) {
        const errFetch: typeof fetch = async () =>
          new Response(JSON.stringify({ error: { message: `bad ${TEST_GROQ_KEY}` } }), { status });
        const adapter = new GroqSttAdapter('whisper-large-v3-turbo', TEST_GROQ_KEY, 5000, errFetch);
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, expected);
            assert.ok(!err.message.includes(TEST_GROQ_KEY), 'must scrub Groq key from error');
            return true;
          },
        );
      }

      const missingKey = new GroqSttAdapter('whisper-large-v3-turbo', '');
      assert.equal(missingKey.available, false);
      await assert.rejects(() => missingKey.transcribe(wavPath, 'ko'), /API key is not configured/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SettingsStore & /api/settings secret masking', () => {
  it('stores keys only in stt-secrets.json, masks GET/PUT/POST responses, and preserves/clears keys cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-stt-sec-'));
    const dataDir = path.join(tmpDir, 'data');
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
      geminiSttModel: 'gemini-transcribe-1',
      openaiSttModel: 'gpt-transcribe',
      groqSttModel: 'whisper-large-v3-turbo',
      geminiApiKey: '',
      openaiApiKey: '',
      groqApiKey: '',
      showSttTime: false,
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const logs: string[] = [];
    const bridge = await createBridgeServer(cfg, createLogger((l) => logs.push(l)));

    const api = (p: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${TEST_PAIRING_TOKEN}`);
      }
      return fetch(`http://127.0.0.1:${bridge.port}${p}`, { ...init, headers });
    };

    try {
      // Auth still enforced on /api/settings
      assert.equal((await fetch(`http://127.0.0.1:${bridge.port}/api/settings`)).status, 401);

      // Initial GET has booleans false and no key fields
      const initGet = await (await api('/api/settings')).json() as Record<string, unknown>;
      assert.equal(initGet.sttProvider, 'local');
      assert.equal(initGet.showSttTime, false);
      assert.equal(initGet.hasGeminiApiKey, false);
      assert.equal(initGet.hasOpenaiApiKey, false);
      assert.equal(initGet.hasGroqApiKey, false);
      assert.equal('geminiApiKey' in initGet, false);
      assert.equal('openaiApiKey' in initGet, false);
      assert.equal('groqApiKey' in initGet, false);

      // Save all three keys via PUT
      const putRes = await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sttProvider: 'groq',
          geminiSttModel: 'gemini-3.5-flash-lite',
          openaiSttModel: 'gpt-4o-mini-transcribe',
          groqSttModel: 'whisper-large-v3-turbo',
          showSttTime: true,
          geminiApiKey: TEST_GEMINI_KEY,
          openaiApiKey: TEST_OPENAI_KEY,
          groqApiKey: TEST_GROQ_KEY,
        }),
      });
      assert.equal(putRes.status, 200);
      const putText = await putRes.text();
      assert.ok(!putText.includes(TEST_GEMINI_KEY));
      assert.ok(!putText.includes(TEST_OPENAI_KEY));
      assert.ok(!putText.includes(TEST_GROQ_KEY));
      const putJson = JSON.parse(putText) as { settings: Record<string, unknown> };
      assert.equal(putJson.settings.hasGeminiApiKey, true);
      assert.equal(putJson.settings.hasOpenaiApiKey, true);
      assert.equal(putJson.settings.hasGroqApiKey, true);
      assert.equal(putJson.settings.showSttTime, true);

      // settings.json must never contain keys
      const settingsRaw = fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8');
      assert.ok(!settingsRaw.includes(TEST_GEMINI_KEY));
      assert.ok(!settingsRaw.includes(TEST_OPENAI_KEY));
      assert.ok(!settingsRaw.includes(TEST_GROQ_KEY));
      assert.ok(!settingsRaw.includes('geminiApiKey'));
      assert.ok(!settingsRaw.includes('openaiApiKey'));
      assert.ok(!settingsRaw.includes('groqApiKey'));

      // stt-secrets.json stores the keys locally
      const secretsRaw = fs.readFileSync(path.join(dataDir, 'stt-secrets.json'), 'utf8');
      assert.ok(secretsRaw.includes(TEST_GEMINI_KEY));
      assert.ok(secretsRaw.includes(TEST_OPENAI_KEY));
      assert.ok(secretsRaw.includes(TEST_GROQ_KEY));

      // Saving unrelated setting preserves all keys
      const unrelatedRes = await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promptMode: 'detailed' }),
      });
      const unrelatedText = await unrelatedRes.text();
      assert.ok(!unrelatedText.includes(TEST_GEMINI_KEY));
      assert.ok(!unrelatedText.includes(TEST_OPENAI_KEY));
      assert.ok(!unrelatedText.includes(TEST_GROQ_KEY));
      const unrelatedJson = JSON.parse(unrelatedText) as { settings: Record<string, unknown> };
      assert.equal(unrelatedJson.settings.hasGeminiApiKey, true);
      assert.equal(unrelatedJson.settings.hasOpenaiApiKey, true);
      assert.equal(unrelatedJson.settings.hasGroqApiKey, true);

      // GET masks all keys
      const getText = await (await api('/api/settings')).text();
      assert.ok(!getText.includes(TEST_GEMINI_KEY));
      assert.ok(!getText.includes(TEST_OPENAI_KEY));
      assert.ok(!getText.includes(TEST_GROQ_KEY));

      // Clear Gemini key via explicit flag -> OpenAI & Groq preserved
      const clearGemini = await (await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clearGeminiApiKey: true }),
      })).json() as { settings: Record<string, unknown> };
      assert.equal(clearGemini.settings.hasGeminiApiKey, false);
      assert.equal(clearGemini.settings.hasOpenaiApiKey, true);
      assert.equal(clearGemini.settings.hasGroqApiKey, true);

      // Clear Groq key via explicit flag -> OpenAI preserved
      const clearGroq = await (await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clearGroqApiKey: true }),
      })).json() as { settings: Record<string, unknown> };
      assert.equal(clearGroq.settings.hasGroqApiKey, false);
      assert.equal(clearGroq.settings.hasOpenaiApiKey, true);

      // Clear OpenAI key via empty string
      const clearOpenai = await (await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openaiApiKey: '' }),
      })).json() as { settings: Record<string, unknown> };
      assert.equal(clearOpenai.settings.hasOpenaiApiKey, false);

      // Reload from disk preserves cleared state
      const reloaded = new SettingsStore(dataDir, cfg);
      assert.equal(reloaded.get().hasGeminiApiKey, false);
      assert.equal(reloaded.get().hasOpenaiApiKey, false);
      assert.equal(reloaded.get().hasGroqApiKey, false);

      // Logs must never contain any key
      const joinedLogs = logs.join('\n');
      assert.ok(!joinedLogs.includes(TEST_GEMINI_KEY));
      assert.ok(!joinedLogs.includes(TEST_OPENAI_KEY));
      assert.ok(!joinedLogs.includes(TEST_GROQ_KEY));
    } finally {
      await bridge.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
