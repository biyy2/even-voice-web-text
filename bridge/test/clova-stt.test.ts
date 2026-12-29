import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_CLOVA_SPEECH_INVOKE_URL,
  loadConfig,
  parseSttProvider,
  validateClovaSpeechInvokeUrl,
} from '../src/config.js';
import { createLogger, redactValue } from '../src/logger.js';
import { createBridgeServer } from '../src/server.js';
import { SettingsStore } from '../src/settings.js';
import {
  buildClovaSpeechEndpoint,
  CLOVA_BOOSTINGS_MAX_LENGTH,
  CLOVA_STT_ENDPOINT,
  ClovaSttAdapter,
  formatClovaBoostings,
  mapToClovaLang,
  SttNoResponseError,
} from '../src/stt.js';
import { pcm16ToWav } from '../src/wav.js';

// Synthetic non-sk- prefixed test credentials so secret scanners stay clean.
const TEST_SPEECH_SECRET = 'TEST_FAKE_CLOVA_SPEECH_SECRET_99999';
const TEST_SPEECH_ENV_SECRET = 'TEST_ENV_CLOVA_SPEECH_SECRET_88888';
const TEST_CLOVA_ID = 'TEST_FAKE_CLOVA_CLIENT_ID_11111';
const TEST_CLOVA_SECRET = 'TEST_FAKE_CLOVA_CLIENT_SECRET_22222';
const TEST_CLOVA_ENV_ID = 'TEST_ENV_CLOVA_CLIENT_ID_33333';
const TEST_CLOVA_ENV_SECRET = 'TEST_ENV_CLOVA_CLIENT_SECRET_44444';
const TEST_ELEVENLABS_KEY = 'TEST_FAKE_ELEVENLABS_KEY_55555';
const TEST_PAIRING_TOKEN = 'dummy-clova-settings-test-token-012345';
const TEST_CUSTOM_INVOKE = 'https://clovaspeech-gw.ncloud.com/external/v1/1234/abcd';

function makeTempWav(): { dir: string; wavPath: string; wavBuf: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-clova-stt-'));
  const wavPath = path.join(dir, 'sample.wav');
  const wavBuf = pcm16ToWav(Buffer.alloc(320, 1), 16000, 1);
  fs.writeFileSync(wavPath, wavBuf);
  return { dir, wavPath, wavBuf };
}

describe('CLOVA config, URL validation, boostings & logger helpers', () => {
  it('parses provider values and reads env/overrides for Speech and legacy CSR', () => {
    assert.equal(parseSttProvider('clova'), 'clova');
    assert.equal(parseSttProvider(' CLOVA '), 'clova');

    const prevSpeechSecret = process.env.CLOVA_SPEECH_SECRET_KEY;
    const prevInvoke = process.env.CLOVA_SPEECH_INVOKE_URL;
    const prevBoostings = process.env.CLOVA_SPEECH_BOOSTINGS;
    const prevId = process.env.CLOVA_CSR_CLIENT_ID;
    const prevSecret = process.env.CLOVA_CSR_CLIENT_SECRET;
    try {
      process.env.CLOVA_SPEECH_SECRET_KEY = TEST_SPEECH_ENV_SECRET;
      process.env.CLOVA_SPEECH_INVOKE_URL = TEST_CUSTOM_INVOKE;
      process.env.CLOVA_SPEECH_BOOSTINGS = '네이버, 클라우드, 클로바';
      process.env.CLOVA_CSR_CLIENT_ID = TEST_CLOVA_ENV_ID;
      process.env.CLOVA_CSR_CLIENT_SECRET = TEST_CLOVA_ENV_SECRET;

      const fromEnv = loadConfig({ browserAutostart: false });
      assert.equal(fromEnv.clovaSpeechSecretKey, TEST_SPEECH_ENV_SECRET);
      assert.equal(fromEnv.clovaSpeechInvokeUrl, TEST_CUSTOM_INVOKE);
      assert.equal(fromEnv.clovaBoostings, '네이버, 클라우드, 클로바');
      assert.equal(fromEnv.clovaCsrClientId, TEST_CLOVA_ENV_ID);
      assert.equal(fromEnv.clovaCsrClientSecret, TEST_CLOVA_ENV_SECRET);

      delete process.env.CLOVA_SPEECH_INVOKE_URL;
      const defaultInvoke = loadConfig({ browserAutostart: false });
      assert.equal(defaultInvoke.clovaSpeechInvokeUrl, DEFAULT_CLOVA_SPEECH_INVOKE_URL);

      const overridden = loadConfig({
        browserAutostart: false,
        clovaSpeechSecretKey: 'OVERRIDE_SPEECH_789',
        clovaSpeechInvokeUrl: 'https://example.ncloud.com/custom',
        clovaBoostings: '클로바, 음성인식',
        clovaCsrClientId: 'OVERRIDE_ID_123',
        clovaCsrClientSecret: 'OVERRIDE_SECRET_456',
      });
      assert.equal(overridden.clovaSpeechSecretKey, 'OVERRIDE_SPEECH_789');
      assert.equal(overridden.clovaSpeechInvokeUrl, 'https://example.ncloud.com/custom');
      assert.equal(overridden.clovaBoostings, '클로바, 음성인식');
      assert.equal(overridden.clovaCsrClientId, 'OVERRIDE_ID_123');
      assert.equal(overridden.clovaCsrClientSecret, 'OVERRIDE_SECRET_456');
    } finally {
      if (prevSpeechSecret === undefined) delete process.env.CLOVA_SPEECH_SECRET_KEY;
      else process.env.CLOVA_SPEECH_SECRET_KEY = prevSpeechSecret;
      if (prevInvoke === undefined) delete process.env.CLOVA_SPEECH_INVOKE_URL;
      else process.env.CLOVA_SPEECH_INVOKE_URL = prevInvoke;
      if (prevBoostings === undefined) delete process.env.CLOVA_SPEECH_BOOSTINGS;
      else process.env.CLOVA_SPEECH_BOOSTINGS = prevBoostings;
      if (prevId === undefined) delete process.env.CLOVA_CSR_CLIENT_ID;
      else process.env.CLOVA_CSR_CLIENT_ID = prevId;
      if (prevSecret === undefined) delete process.env.CLOVA_CSR_CLIENT_SECRET;
      else process.env.CLOVA_CSR_CLIENT_SECRET = prevSecret;
    }
  });

  it('validates CLOVA Speech Invoke URLs strictly', () => {
    assert.equal(validateClovaSpeechInvokeUrl(''), '');
    assert.equal(validateClovaSpeechInvokeUrl('   '), '');
    assert.equal(
      validateClovaSpeechInvokeUrl('https://clovaspeech-gw.ncloud.com/'),
      'https://clovaspeech-gw.ncloud.com',
    );
    assert.equal(
      validateClovaSpeechInvokeUrl(`${TEST_CUSTOM_INVOKE}///`),
      TEST_CUSTOM_INVOKE,
    );

    const invalid = [
      'http://clovaspeech-gw.ncloud.com',
      'https://user:pass@clovaspeech-gw.ncloud.com',
      'https://user@clovaspeech-gw.ncloud.com',
      'https://@clovaspeech-gw.ncloud.com',
      'https://clovaspeech-gw.ncloud.com?lang=Kor',
      'https://clovaspeech-gw.ncloud.com?',
      'https://clovaspeech-gw.ncloud.com#frag',
      'https://clovaspeech-gw.ncloud.com#',
      'ftp://clovaspeech-gw.ncloud.com',
      'not-a-url',
    ];
    for (const url of invalid) {
      assert.throws(() => validateClovaSpeechInvokeUrl(url), `should reject ${url}`);
    }
  });

  it('joins CLOVA Speech endpoints without duplicating /recog/v1/stt and preserving path prefixes', () => {
    assert.equal(
      buildClovaSpeechEndpoint(''),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint(undefined),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com'),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/'),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/external/v1/1234/abcd'),
      'https://clovaspeech-gw.ncloud.com/external/v1/1234/abcd/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/external/v1/1234/abcd///'),
      'https://clovaspeech-gw.ncloud.com/external/v1/1234/abcd/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/recog/v1/stt'),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/recog/v1/stt/'),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/external/v1/1234/recog/v1/stt/'),
      'https://clovaspeech-gw.ncloud.com/external/v1/1234/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/recog/v1'),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/recog/v1/'),
      'https://clovaspeech-gw.ncloud.com/recog/v1/stt',
    );
    assert.equal(
      buildClovaSpeechEndpoint('https://clovaspeech-gw.ncloud.com/external/v1/1234/recog/v1/'),
      'https://clovaspeech-gw.ncloud.com/external/v1/1234/recog/v1/stt',
    );
    assert.throws(() => buildClovaSpeechEndpoint('http://clovaspeech-gw.ncloud.com'));
  });

  it('formats boostings by trimming, filtering <3 chars, tab-joining, and capping at 512 chars on whole keywords', () => {
    assert.equal(formatClovaBoostings(''), '');
    assert.equal(formatClovaBoostings('  , ,  '), '');
    assert.equal(formatClovaBoostings('가, 나다, ab, 네이버,  클라우드 , , 클로바'), '네이버\t클라우드\t클로바');

    // Exact 512-char boundary and dropping whole trailing keyword
    const word50 = '가'.repeat(50);
    // 10 words of 50 chars + 9 tabs = 509 chars; adding another 50-char word would exceed 512
    const elevenWords = Array.from({ length: 11 }, () => word50).join(',');
    const capped = formatClovaBoostings(elevenWords);
    assert.equal(capped.length, 509);
    assert.ok(capped.length <= CLOVA_BOOSTINGS_MAX_LENGTH);
    assert.equal(capped.split('\t').length, 10);

    // Exact 512-char boundary: 509 + 1 + 3 = 513 -> drops trailing '가나다'
    const exact = `${Array.from({ length: 10 }, () => word50).join(',')},가나다`;
    assert.equal(formatClovaBoostings(exact).length, 509);
    assert.equal(formatClovaBoostings(exact).split('\t').length, 10);
    const exact512 = `${Array.from({ length: 9 }, () => word50).join(',')},${'가'.repeat(53)}`;
    // 9*50 + 9 tabs + 53 = 450 + 9 + 53 = 512
    assert.equal(formatClovaBoostings(exact512).length, 512);
    assert.equal(formatClovaBoostings(exact512).split('\t').length, 10);
  });

  it('redacts CLOVA Speech and CSR headers, env vars, and camelCase keys as object keys and inside strings', () => {
    const out = redactValue({
      clovaSpeechSecretKey: TEST_SPEECH_SECRET,
      CLOVA_SPEECH_SECRET_KEY: TEST_SPEECH_SECRET,
      'X-CLOVASPEECH-API-KEY': TEST_SPEECH_SECRET,
      'x-clovaspeech-api-key': TEST_SPEECH_SECRET,
      speechHeaderText: `x-clovaspeech-api-key: ${TEST_SPEECH_SECRET}`,
      speechHeaderUpperText: `X-CLOVASPEECH-API-KEY=${TEST_SPEECH_SECRET}`,
      speechEnvText: `CLOVA_SPEECH_SECRET_KEY=${TEST_SPEECH_SECRET}`,
      speechCamelText: `clovaSpeechSecretKey: "${TEST_SPEECH_SECRET}"`,
      clovaCsrClientId: TEST_CLOVA_ID,
      clovaCsrClientSecret: TEST_CLOVA_SECRET,
      CLOVA_CSR_CLIENT_ID: TEST_CLOVA_ID,
      CLOVA_CSR_CLIENT_SECRET: TEST_CLOVA_SECRET,
      'x-ncp-apigw-api-key-id': TEST_CLOVA_ID,
      'X-NCP-APIGW-API-KEY': TEST_CLOVA_SECRET,
      headerIdText: `X-NCP-APIGW-API-KEY-ID: ${TEST_CLOVA_ID}`,
      headerKeyText: `x-ncp-apigw-api-key=${TEST_CLOVA_SECRET}`,
      envText: `CLOVA_CSR_CLIENT_ID=${TEST_CLOVA_ID} CLOVA_CSR_CLIENT_SECRET=${TEST_CLOVA_SECRET}`,
      camelText: `clovaCsrClientId: "${TEST_CLOVA_ID}", clovaCsrClientSecret: "${TEST_CLOVA_SECRET}"`,
    }) as Record<string, unknown>;

    assert.equal(out.clovaSpeechSecretKey, '[REDACTED]');
    assert.equal(out.CLOVA_SPEECH_SECRET_KEY, '[REDACTED]');
    assert.equal(out['X-CLOVASPEECH-API-KEY'], '[REDACTED]');
    assert.equal(out['x-clovaspeech-api-key'], '[REDACTED]');
    assert.equal(out.speechHeaderText, 'x-clovaspeech-api-key: [REDACTED]');
    assert.equal(out.speechHeaderUpperText, 'X-CLOVASPEECH-API-KEY=[REDACTED]');
    assert.equal(out.speechEnvText, 'CLOVA_SPEECH_SECRET_KEY=[REDACTED]');
    assert.equal(out.speechCamelText, 'clovaSpeechSecretKey: "[REDACTED]"');
    assert.equal(out.clovaCsrClientId, '[REDACTED]');
    assert.equal(out.clovaCsrClientSecret, '[REDACTED]');
    assert.equal(out.CLOVA_CSR_CLIENT_ID, '[REDACTED]');
    assert.equal(out.CLOVA_CSR_CLIENT_SECRET, '[REDACTED]');
    assert.equal(out['x-ncp-apigw-api-key-id'], '[REDACTED]');
    assert.equal(out['X-NCP-APIGW-API-KEY'], '[REDACTED]');
    assert.equal(out.headerIdText, 'X-NCP-APIGW-API-KEY-ID: [REDACTED]');
    assert.equal(out.headerKeyText, 'x-ncp-apigw-api-key=[REDACTED]');
    assert.equal(out.envText, 'CLOVA_CSR_CLIENT_ID=[REDACTED] CLOVA_CSR_CLIENT_SECRET=[REDACTED]');
    assert.equal(
      out.camelText,
      'clovaCsrClientId: "[REDACTED]", clovaCsrClientSecret: "[REDACTED]"',
    );
  });
});

describe('ClovaSttAdapter', () => {
  it('maps language codes correctly including regional variants, auto, empty, and unknown', () => {
    assert.equal(mapToClovaLang('ko'), 'Kor');
    assert.equal(mapToClovaLang('ko-KR'), 'Kor');
    assert.equal(mapToClovaLang('KO_kr'), 'Kor');
    assert.equal(mapToClovaLang('en'), 'Eng');
    assert.equal(mapToClovaLang('en_US'), 'Eng');
    assert.equal(mapToClovaLang('en-GB'), 'Eng');
    assert.equal(mapToClovaLang('ja'), 'Jpn');
    assert.equal(mapToClovaLang('ja-JP'), 'Jpn');
    assert.equal(mapToClovaLang('zh'), 'Chn');
    assert.equal(mapToClovaLang('zh-CN'), 'Chn');
    assert.equal(mapToClovaLang('zh_Hans'), 'Chn');
    assert.equal(mapToClovaLang('auto'), 'Kor');
    assert.equal(mapToClovaLang(''), 'Kor');
    assert.equal(mapToClovaLang('de'), 'Kor');
    assert.equal(mapToClovaLang('fr-FR'), 'Kor');
  });

  it('uses CLOVA Speech short-form mode with X-CLOVASPEECH-API-KEY, raw audio, and boostings only for Kor', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      const captured: Array<{
        url: string;
        method: string;
        apiKey: string | null;
        csrId: string | null;
        csrSecret: string | null;
        contentType: string | null;
        bodyBytes: Buffer;
        isFormData: boolean;
      }> = [];
      let responseBody: unknown = { text: '  안녕하세요 CLOVA Speech  ', quota: 123 };

      const mockFetch: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        captured.push({
          url: String(input),
          method: String(init?.method ?? ''),
          apiKey: headers.get('x-clovaspeech-api-key'),
          csrId: headers.get('x-ncp-apigw-api-key-id'),
          csrSecret: headers.get('x-ncp-apigw-api-key'),
          contentType: headers.get('content-type'),
          bodyBytes: init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.alloc(0),
          isFormData: init?.body instanceof FormData,
        });
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const adapter = new ClovaSttAdapter({
        speechSecretKey: TEST_SPEECH_SECRET,
        speechInvokeUrl: `${TEST_CUSTOM_INVOKE}/`,
        boostings: '네이버, 클라우드, 짧, 클로바',
        timeoutMs: 5000,
        fetchImpl: mockFetch,
      });
      assert.equal(adapter.name, 'clova');
      assert.equal(adapter.mode, 'speech');
      assert.equal(adapter.available, true);
      assert.equal(adapter.detail, 'Naver CLOVA Speech');

      const expectedBoost = encodeURIComponent('네이버\t클라우드\t클로바');
      assert.ok(expectedBoost.includes('%09'));

      // Kor sends URL-encoded tab-joined boostings
      const koText = await adapter.transcribe(wavPath, 'ko-KR');
      assert.equal(koText, '안녕하세요 CLOVA Speech');
      assert.equal(captured[0].url, `${TEST_CUSTOM_INVOKE}/recog/v1/stt?lang=Kor&boostings=${expectedBoost}`);
      assert.equal(captured[0].method, 'POST');
      assert.equal(captured[0].apiKey, TEST_SPEECH_SECRET);
      assert.equal(captured[0].csrId, null);
      assert.equal(captured[0].csrSecret, null);
      assert.equal(captured[0].contentType, 'application/octet-stream');
      assert.equal(captured[0].isFormData, false);
      assert.deepEqual(captured[0].bodyBytes, wavBuf);

      // auto maps to Kor -> sends boostings
      await adapter.transcribe(wavPath, 'auto');
      assert.equal(captured[1].url, `${TEST_CUSTOM_INVOKE}/recog/v1/stt?lang=Kor&boostings=${expectedBoost}`);

      // Eng, Jpn, Chn omit boostings
      await adapter.transcribe(wavPath, 'en-US');
      assert.equal(captured[2].url, `${TEST_CUSTOM_INVOKE}/recog/v1/stt?lang=Eng`);
      await adapter.transcribe(wavPath, 'ja');
      assert.equal(captured[3].url, `${TEST_CUSTOM_INVOKE}/recog/v1/stt?lang=Jpn`);
      await adapter.transcribe(wavPath, 'zh-CN');
      assert.equal(captured[4].url, `${TEST_CUSTOM_INVOKE}/recog/v1/stt?lang=Chn`);

      // Empty/null/missing text returns ''
      responseBody = { text: null };
      assert.equal(await adapter.transcribe(wavPath, 'ko'), '');
      responseBody = { text: '   ' };
      assert.equal(await adapter.transcribe(wavPath, 'ko'), '');
      responseBody = {};
      assert.equal(await adapter.transcribe(wavPath, 'ko'), '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers CLOVA Speech over legacy CSR and never retries a failed Speech request with CSR', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      const urls: string[] = [];
      let statusToReturn = 200;
      const mockFetch: typeof fetch = async (input) => {
        urls.push(String(input));
        if (statusToReturn !== 200) {
          return new Response(
            `denied ${TEST_SPEECH_SECRET} ${TEST_CLOVA_ID} ${TEST_CLOVA_SECRET}`,
            { status: statusToReturn },
          );
        }
        return new Response(JSON.stringify({ text: 'speech wins' }), { status: 200 });
      };

      const adapter = new ClovaSttAdapter({
        speechSecretKey: TEST_SPEECH_SECRET,
        speechInvokeUrl: '',
        boostings: '',
        csrClientId: TEST_CLOVA_ID,
        csrClientSecret: TEST_CLOVA_SECRET,
        timeoutMs: 5000,
        fetchImpl: mockFetch,
      });
      assert.equal(adapter.mode, 'speech');
      assert.equal(adapter.available, true);

      assert.equal(await adapter.transcribe(wavPath, 'ko'), 'speech wins');
      assert.equal(urls.length, 1);
      assert.equal(urls[0], 'https://clovaspeech-gw.ncloud.com/recog/v1/stt?lang=Kor');

      // Failed Speech request must NOT fall back to legacy CSR
      urls.length = 0;
      statusToReturn = 401;
      await assert.rejects(
        () => adapter.transcribe(wavPath, 'ko'),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /401 Unauthorized.*Secret Key.*Invoke URL.*CLOVA Speech domain/i);
          assert.ok(!err.message.includes(TEST_SPEECH_SECRET));
          assert.ok(!err.message.includes(TEST_CLOVA_ID));
          assert.ok(!err.message.includes(TEST_CLOVA_SECRET));
          return true;
        },
      );
      assert.equal(urls.length, 1, 'must not retry failed Speech request with CSR');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses invalid HTTP invoke URL without calling fetch', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      let fetchCalled = false;
      const adapter = new ClovaSttAdapter({
        speechSecretKey: TEST_SPEECH_SECRET,
        speechInvokeUrl: 'http://clovaspeech-gw.ncloud.com',
        timeoutMs: 5000,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(JSON.stringify({ text: 'nope' }), { status: 200 });
        },
      });
      assert.equal(adapter.available, false);
      await assert.rejects(() => adapter.transcribe(wavPath, 'ko'), /https:\/\//i);
      assert.equal(fetchCalled, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to legacy CSR mode when Speech secret is absent and omits boostings', async () => {
    const { dir, wavPath, wavBuf } = makeTempWav();
    try {
      const captured: Array<{
        url: string;
        method: string;
        keyId: string | null;
        keySecret: string | null;
        contentType: string | null;
        bodyBytes: Buffer;
        isFormData: boolean;
      }> = [];
      let responseBody: unknown = { text: '  안녕하세요 CLOVA CSR  ' };

      const mockFetch: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        captured.push({
          url: String(input),
          method: String(init?.method ?? ''),
          keyId: headers.get('x-ncp-apigw-api-key-id'),
          keySecret: headers.get('x-ncp-apigw-api-key'),
          contentType: headers.get('content-type'),
          bodyBytes: init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.alloc(0),
          isFormData: init?.body instanceof FormData,
        });
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const adapter = new ClovaSttAdapter({
        csrClientId: TEST_CLOVA_ID,
        csrClientSecret: TEST_CLOVA_SECRET,
        boostings: '네이버, 클라우드, 클로바',
        timeoutMs: 5000,
        fetchImpl: mockFetch,
      });
      assert.equal(adapter.name, 'clova');
      assert.equal(adapter.mode, 'csr');
      assert.equal(adapter.available, true);
      assert.equal(adapter.detail, 'Naver CLOVA Speech (legacy CSR)');

      const koText = await adapter.transcribe(wavPath, 'ko-KR');
      assert.equal(koText, '안녕하세요 CLOVA CSR');
      assert.equal(captured[0].url, `${CLOVA_STT_ENDPOINT}?lang=Kor`);
      assert.equal(captured[0].url.includes('boostings='), false);
      assert.equal(captured[0].method, 'POST');
      assert.equal(captured[0].keyId, TEST_CLOVA_ID);
      assert.equal(captured[0].keySecret, TEST_CLOVA_SECRET);
      assert.equal(captured[0].contentType, 'application/octet-stream');
      assert.equal(captured[0].isFormData, false);
      assert.deepEqual(captured[0].bodyBytes, wavBuf);

      await adapter.transcribe(wavPath, 'en_US');
      assert.equal(captured[1].url, `${CLOVA_STT_ENDPOINT}?lang=Eng`);

      responseBody = { text: null };
      assert.equal(await adapter.transcribe(wavPath, 'ko'), '');
      responseBody = {};
      assert.equal(await adapter.transcribe(wavPath, 'ko'), '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps Speech and CSR HTTP errors (401, 403, 429, STT000-STT007, STT998, STT999) and redacts all credentials', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      const speechCases: Array<[number, string, RegExp]> = [
        [401, `bad ${TEST_SPEECH_SECRET} ${TEST_CLOVA_ID} ${TEST_CLOVA_SECRET}`, /401 Unauthorized.*Secret Key.*Invoke URL.*CLOVA Speech domain/i],
        [403, `denied ${TEST_SPEECH_SECRET} ${TEST_CLOVA_ID} ${TEST_CLOVA_SECRET}`, /403 Forbidden.*Secret Key.*Invoke URL.*CLOVA Speech domain/i],
        [413, `{"errorCode":"STT001","errorMessage":"too long ${TEST_SPEECH_SECRET}"}`, /STT001.*60 seconds/i],
        [400, '{"errorCode":"STT002","errorMessage":"bad content type"}', /STT002/i],
        [400, '{"errorCode":"STT003","errorMessage":"empty audio"}', /STT003/i],
        [400, '{"errorCode":"STT004","errorMessage":"empty lang"}', /STT004/i],
        [400, '{"errorCode":"STT005","errorMessage":"invalid lang"}', /STT005/i],
        [500, '{"errorCode":"STT006","errorMessage":"preprocess fail"}', /STT006/i],
        [500, '{"errorCode":"STT998","errorMessage":"stt fail"}', /STT998/i],
        [500, '{"errorCode":"STT999","errorMessage":"internal error"}', /STT999/i],
      ];

      for (const [status, body, expected] of speechCases) {
        const adapter = new ClovaSttAdapter({
          speechSecretKey: TEST_SPEECH_SECRET,
          csrClientId: TEST_CLOVA_ID,
          csrClientSecret: TEST_CLOVA_SECRET,
          timeoutMs: 5000,
          fetchImpl: async () => new Response(body, { status }),
        });
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, expected);
            assert.ok(!err.message.includes(TEST_SPEECH_SECRET));
            assert.ok(!err.message.includes(TEST_CLOVA_ID));
            assert.ok(!err.message.includes(TEST_CLOVA_SECRET));
            return true;
          },
        );
      }

      const csrCases: Array<[number, string, RegExp]> = [
        [401, `bad ${TEST_CLOVA_ID} and ${TEST_CLOVA_SECRET}`, /401 Unauthorized.*Client ID.*Client Secret/i],
        [403, `denied ${TEST_CLOVA_ID} / ${TEST_CLOVA_SECRET}`, /403 Forbidden/i],
        [429, `quota ${TEST_CLOVA_ID} / ${TEST_CLOVA_SECRET}`, /429 Too Many Requests.*CSR is enabled.*NAVER Cloud console/i],
        [413, `{"errorCode":"STT000","errorMessage":"too big ${TEST_CLOVA_ID} ${TEST_CLOVA_SECRET}"}`, /STT000.*3 MB/i],
        [400, '{"errorCode":"STT007","errorMessage":"too short"}', /STT007.*400 ms/i],
      ];

      for (const [status, body, expected] of csrCases) {
        const adapter = new ClovaSttAdapter({
          csrClientId: TEST_CLOVA_ID,
          csrClientSecret: TEST_CLOVA_SECRET,
          timeoutMs: 5000,
          fetchImpl: async () => new Response(body, { status }),
        });
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, expected);
            assert.ok(!err.message.includes(TEST_CLOVA_ID));
            assert.ok(!err.message.includes(TEST_CLOVA_SECRET));
            return true;
          },
        );
      }

      // Network error must redact all credentials
      const netAdapter = new ClovaSttAdapter({
        speechSecretKey: TEST_SPEECH_SECRET,
        csrClientId: TEST_CLOVA_ID,
        csrClientSecret: TEST_CLOVA_SECRET,
        timeoutMs: 5000,
        fetchImpl: async () => {
          throw new Error(`failed with s=${TEST_SPEECH_SECRET} id=${TEST_CLOVA_ID} secret=${TEST_CLOVA_SECRET}`);
        },
      });
      await assert.rejects(
        () => netAdapter.transcribe(wavPath, 'ko'),
        (err: unknown) => {
          assert.ok(err instanceof SttNoResponseError);
          assert.ok(!err.message.includes(TEST_SPEECH_SECRET));
          assert.ok(!err.message.includes(TEST_CLOVA_ID));
          assert.ok(!err.message.includes(TEST_CLOVA_SECRET));
          assert.ok(err.message.includes('[REDACTED]'));
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing credentials without calling fetch and mentions CLOVA_SPEECH_SECRET_KEY', async () => {
    const { dir, wavPath } = makeTempWav();
    try {
      let fetchCalled = false;
      const spyFetch: typeof fetch = async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ text: 'should not happen' }), { status: 200 });
      };

      for (const opts of [
        { csrClientId: '', csrClientSecret: TEST_CLOVA_SECRET },
        { csrClientId: TEST_CLOVA_ID, csrClientSecret: '' },
        {},
      ]) {
        const adapter = new ClovaSttAdapter({ ...opts, timeoutMs: 5000, fetchImpl: spyFetch });
        assert.equal(adapter.mode, 'unconfigured');
        assert.equal(adapter.available, false);
        await assert.rejects(
          () => adapter.transcribe(wavPath, 'ko'),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /STT Engine Settings/);
            assert.match(err.message, /CLOVA_SPEECH_SECRET_KEY/);
            return true;
          },
        );
      }
      assert.equal(fetchCalled, false, 'fetch must not be called when credentials are missing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws SttNoResponseError (504 stt_no_response) on timeout in Speech mode', async () => {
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
      const adapter = new ClovaSttAdapter({
        speechSecretKey: TEST_SPEECH_SECRET,
        timeoutMs: 120,
        fetchImpl: hangFetch,
      });
      await assert.rejects(
        () => adapter.transcribe(wavPath, 'ko'),
        (err: unknown) => {
          assert.ok(err instanceof SttNoResponseError);
          assert.equal(err.code, 'stt_no_response');
          assert.equal(err.httpStatus, 504);
          assert.equal(err.provider, 'CLOVA');
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLOVA SettingsStore non-shadowing & bridge server integration', () => {
  it('does not let empty/unrelated saves shadow env values for Speech secret, invoke URL, boostings, or CSR creds', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-clova-env-'));
    const dataDir = path.join(tmpDir, 'data');
    try {
      // 1. Save unrelated key when CLOVA env values are empty.
      const cfgNoClova = loadConfig({
        dataDir,
        browserAutostart: false,
        clovaSpeechSecretKey: '',
        clovaSpeechInvokeUrl: '',
        clovaBoostings: '',
        clovaCsrClientId: '',
        clovaCsrClientSecret: '',
      });
      const store1 = new SettingsStore(dataDir, cfgNoClova);
      store1.update({ elevenlabsApiKey: TEST_ELEVENLABS_KEY });

      const writtenSecrets1 = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'stt-secrets.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal('clovaSpeechSecretKey' in writtenSecrets1, false);
      assert.equal('clovaCsrClientId' in writtenSecrets1, false);
      assert.equal('clovaCsrClientSecret' in writtenSecrets1, false);

      const writtenSettings1 = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal('clovaSpeechInvokeUrl' in writtenSettings1, false);
      assert.equal('clovaBoostings' in writtenSettings1, false);

      // 2. Later user adds CLOVA values to root .env -> reload must pick them up.
      const cfgWithEnv = loadConfig({
        dataDir,
        browserAutostart: false,
        clovaSpeechSecretKey: TEST_SPEECH_ENV_SECRET,
        clovaSpeechInvokeUrl: TEST_CUSTOM_INVOKE,
        clovaBoostings: '네이버, 클로바',
        clovaCsrClientId: TEST_CLOVA_ENV_ID,
        clovaCsrClientSecret: TEST_CLOVA_ENV_SECRET,
      });
      const store2 = new SettingsStore(dataDir, cfgWithEnv);
      assert.equal(store2.get().hasClovaSpeechSecretKey, true);
      assert.equal(store2.get().clovaSpeechInvokeUrl, TEST_CUSTOM_INVOKE);
      assert.equal(store2.get().clovaBoostings, '네이버, 클로바');
      assert.equal(store2.get().hasClovaCsrClientId, true);
      assert.equal(store2.get().hasClovaCsrClientSecret, true);
      assert.equal(store2.getSttSecrets().clovaSpeechSecretKey, TEST_SPEECH_ENV_SECRET);

      // Saving unrelated setting must NOT copy env-only CLOVA values into disk files.
      store2.update({ elevenlabsApiKey: 'ANOTHER_EL_KEY' });
      const writtenSecrets2 = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'stt-secrets.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal('clovaSpeechSecretKey' in writtenSecrets2, false);
      assert.equal('clovaCsrClientId' in writtenSecrets2, false);
      assert.equal('clovaCsrClientSecret' in writtenSecrets2, false);
      const writtenSettings2 = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal('clovaSpeechInvokeUrl' in writtenSettings2, false);
      assert.equal('clovaBoostings' in writtenSettings2, false);

      // 3. Explicit empty strings in files must not shadow env values.
      fs.writeFileSync(
        path.join(dataDir, 'stt-secrets.json'),
        JSON.stringify({
          elevenlabsApiKey: TEST_ELEVENLABS_KEY,
          clovaSpeechSecretKey: '   ',
          clovaCsrClientId: '',
          clovaCsrClientSecret: '   ',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(dataDir, 'settings.json'),
        JSON.stringify({
          clovaSpeechInvokeUrl: '   ',
          clovaBoostings: '',
        }),
        'utf8',
      );
      const store3 = new SettingsStore(dataDir, cfgWithEnv);
      assert.equal(store3.getSttSecrets().clovaSpeechSecretKey, TEST_SPEECH_ENV_SECRET);
      assert.equal(store3.get().clovaSpeechInvokeUrl, TEST_CUSTOM_INVOKE);
      assert.equal(store3.get().clovaBoostings, '네이버, 클로바');

      // 4. Non-empty stored values override env values.
      store3.update({
        clovaSpeechSecretKey: TEST_SPEECH_SECRET,
        clovaSpeechInvokeUrl: 'https://custom.ncloud.com/override/',
        clovaBoostings: '클로바, 음성인식',
        clovaCsrClientId: TEST_CLOVA_ID,
        clovaCsrClientSecret: TEST_CLOVA_SECRET,
      });
      const store4 = new SettingsStore(dataDir, cfgWithEnv);
      assert.equal(store4.getSttSecrets().clovaSpeechSecretKey, TEST_SPEECH_SECRET);
      assert.equal(store4.get().clovaSpeechInvokeUrl, 'https://custom.ncloud.com/override');
      assert.equal(store4.get().clovaBoostings, '클로바, 음성인식');

      // 5. Clearing removes from disk and resets invokeUrl to default in memory.
      store4.update({
        clearClovaSpeechSecretKey: true,
        clovaSpeechInvokeUrl: '',
        clovaBoostings: '',
        clearClovaCsrClientId: true,
        clearClovaCsrClientSecret: true,
      });
      assert.equal(store4.get().hasClovaSpeechSecretKey, false);
      assert.equal(store4.get().clovaSpeechInvokeUrl, DEFAULT_CLOVA_SPEECH_INVOKE_URL);
      assert.equal(store4.get().clovaBoostings, '');
      const writtenSecrets4 = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'stt-secrets.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal('clovaSpeechSecretKey' in writtenSecrets4, false);
      const writtenSettings4 = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal('clovaSpeechInvokeUrl' in writtenSettings4, false);
      assert.equal('clovaBoostings' in writtenSettings4, false);

      // Reload falls back to env again
      const store5 = new SettingsStore(dataDir, cfgWithEnv);
      assert.equal(store5.getSttSecrets().clovaSpeechSecretKey, TEST_SPEECH_ENV_SECRET);
      assert.equal(store5.get().clovaSpeechInvokeUrl, TEST_CUSTOM_INVOKE);
      assert.equal(store5.get().clovaBoostings, '네이버, 클로바');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('masks CLOVA Speech and CSR credentials in API/settings.json/logs, validates invoke URL, and returns 504 on timeout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-clova-srv-'));
    const dataDir = path.join(tmpDir, 'data');
    let shouldHang = false;
    const seenUrls: string[] = [];
    const seenHeaders: Headers[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      seenUrls.push(String(input));
      seenHeaders.push(new Headers(init?.headers));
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
      clovaSpeechSecretKey: '',
      clovaSpeechInvokeUrl: '',
      clovaBoostings: '',
      clovaCsrClientId: '',
      clovaCsrClientSecret: '',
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
      assert.equal(initGet.hasClovaSpeechSecretKey, false);
      assert.equal(initGet.clovaSpeechInvokeUrl, DEFAULT_CLOVA_SPEECH_INVOKE_URL);
      assert.equal(initGet.clovaBoostings, '');
      assert.equal('clovaSpeechSecretKey' in initGet, false);
      assert.equal(initGet.hasClovaCsrClientId, false);
      assert.equal(initGet.hasClovaCsrClientSecret, false);

      // Invalid Invoke URL must return 400 and not persist
      const badUrlRes = await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clovaSpeechInvokeUrl: 'http://insecure.example.com' }),
      });
      assert.equal(badUrlRes.status, 400);

      // Save Speech secret, custom invoke URL, boostings, and legacy CSR creds
      const putRes = await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sttProvider: 'clova',
          clovaSpeechSecretKey: TEST_SPEECH_SECRET,
          clovaSpeechInvokeUrl: `${TEST_CUSTOM_INVOKE}/`,
          clovaBoostings: '네이버, 클로바',
          clovaCsrClientId: TEST_CLOVA_ID,
          clovaCsrClientSecret: TEST_CLOVA_SECRET,
        }),
      });
      assert.equal(putRes.status, 200);
      const putText = await putRes.text();
      assert.ok(!putText.includes(TEST_SPEECH_SECRET));
      assert.ok(!putText.includes(TEST_CLOVA_ID));
      assert.ok(!putText.includes(TEST_CLOVA_SECRET));
      const putJson = JSON.parse(putText) as { settings: Record<string, unknown> };
      assert.equal(putJson.settings.sttProvider, 'clova');
      assert.equal(putJson.settings.hasClovaSpeechSecretKey, true);
      assert.equal(putJson.settings.clovaSpeechInvokeUrl, TEST_CUSTOM_INVOKE);
      assert.equal(putJson.settings.clovaBoostings, '네이버, 클로바');
      assert.equal(putJson.settings.hasClovaCsrClientId, true);
      assert.equal(putJson.settings.hasClovaCsrClientSecret, true);

      const statusSet = (await (await api('/api/status')).json()) as Record<string, unknown>;
      assert.equal(statusSet.sttProvider, 'clova');
      assert.equal(statusSet.sttModel, '');
      assert.equal(statusSet.sttAvailable, true);
      assert.equal(statusSet.sttDetail, 'Naver CLOVA Speech');

      const settingsRaw = fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8');
      assert.ok(!settingsRaw.includes(TEST_SPEECH_SECRET));
      assert.ok(!settingsRaw.includes('clovaSpeechSecretKey'));
      assert.ok(!settingsRaw.includes(TEST_CLOVA_ID));
      assert.ok(!settingsRaw.includes(TEST_CLOVA_SECRET));
      assert.ok(settingsRaw.includes(TEST_CUSTOM_INVOKE));

      const secretsRaw = fs.readFileSync(path.join(dataDir, 'stt-secrets.json'), 'utf8');
      assert.ok(secretsRaw.includes(TEST_SPEECH_SECRET));
      assert.ok(secretsRaw.includes(TEST_CLOVA_ID));
      assert.ok(secretsRaw.includes(TEST_CLOVA_SECRET));

      // Voice prompt in Speech mode timeout -> 504 stt_no_response without falling back to Whisper
      shouldHang = true;
      const wavBuf = pcm16ToWav(Buffer.alloc(3200, 1), 16000, 1);
      const voiceRes = await api('/api/voice-prompt?lang=ko', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wavBuf),
      });
      assert.equal(voiceRes.status, 504);
      const voiceErr = (await voiceRes.json()) as { code: string; sttProvider: string };
      assert.equal(voiceErr.code, 'stt_no_response');
      assert.equal(voiceErr.sttProvider, 'clova');
      assert.equal(seenUrls.length, 1);
      assert.equal(
        seenUrls[0],
        `${TEST_CUSTOM_INVOKE}/recog/v1/stt?lang=Kor&boostings=${encodeURIComponent('네이버\t클로바')}`,
      );
      assert.equal(seenHeaders[0].get('x-clovaspeech-api-key'), TEST_SPEECH_SECRET);

      // Clear Speech secret -> falls back to legacy CSR (still available)
      const clearSpeechRes = (await (
        await api('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clearClovaSpeechSecretKey: true }),
        })
      ).json()) as { settings: Record<string, unknown> };
      assert.equal(clearSpeechRes.settings.hasClovaSpeechSecretKey, false);
      const statusCsr = (await (await api('/api/status')).json()) as Record<string, unknown>;
      assert.equal(statusCsr.sttAvailable, true);
      assert.equal(statusCsr.sttDetail, 'Naver CLOVA Speech (legacy CSR)');

      // Clear client ID -> adapter becomes unavailable
      const clearIdRes = (await (
        await api('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clearClovaCsrClientId: true }),
        })
      ).json()) as { settings: Record<string, unknown> };
      assert.equal(clearIdRes.settings.hasClovaCsrClientId, false);
      assert.equal(clearIdRes.settings.hasClovaCsrClientSecret, true);
      const statusHalf = (await (await api('/api/status')).json()) as Record<string, unknown>;
      assert.equal(statusHalf.sttAvailable, false);

      // Clear secret + reset invoke URL & boostings
      const clearAllRes = (await (
        await api('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clearClovaCsrClientSecret: true,
            clovaSpeechInvokeUrl: '',
            clovaBoostings: '',
          }),
        })
      ).json()) as { settings: Record<string, unknown> };
      assert.equal(clearAllRes.settings.hasClovaCsrClientSecret, false);
      assert.equal(clearAllRes.settings.clovaSpeechInvokeUrl, DEFAULT_CLOVA_SPEECH_INVOKE_URL);
      assert.equal(clearAllRes.settings.clovaBoostings, '');

      const reloaded = new SettingsStore(dataDir, cfg);
      assert.equal(reloaded.get().sttProvider, 'clova');
      assert.equal(reloaded.get().hasClovaSpeechSecretKey, false);
      assert.equal(reloaded.get().hasClovaCsrClientId, false);
      assert.equal(reloaded.get().hasClovaCsrClientSecret, false);
      assert.equal(reloaded.get().clovaSpeechInvokeUrl, DEFAULT_CLOVA_SPEECH_INVOKE_URL);
      assert.equal(reloaded.get().clovaBoostings, '');

      const joinedLogs = logs.join('\n');
      assert.ok(!joinedLogs.includes(TEST_SPEECH_SECRET));
      assert.ok(!joinedLogs.includes(TEST_CLOVA_ID));
      assert.ok(!joinedLogs.includes(TEST_CLOVA_SECRET));
    } finally {
      await bridge.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
