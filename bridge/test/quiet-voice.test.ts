import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_QUIET_VOICE_BOOST, loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import {
  applyHighPassFilter,
  processQuietVoiceWav,
  QUIET_VOICE_HPF_HZ,
  QUIET_VOICE_LIMITER_CEILING,
  QUIET_VOICE_MAX_GAIN,
  QUIET_VOICE_SILENCE_RMS,
  QUIET_VOICE_TARGET_RMS,
  softLimit,
} from '../src/quiet-voice.js';
import { createBridgeServer, resolveVoiceBoost } from '../src/server.js';
import { SettingsStore } from '../src/settings.js';
import { analyzeWavPcm, pcm16ToWav } from '../src/wav.js';

const TEST_PAIRING_TOKEN = 'dummy-quiet-voice-test-token-012345';
const TEST_FAKE_GEMINI_KEY = 'TEST_FAKE_QUIET_GEMINI_KEY_12345';

function makeSineWav(opts: {
  freqHz: number;
  amplitude: number;
  durationSec?: number;
  sampleRate?: number;
  dcOffset?: number;
}): Buffer {
  const sampleRate = opts.sampleRate ?? 16000;
  const durationSec = opts.durationSec ?? 0.5;
  const count = Math.floor(sampleRate * durationSec);
  const dc = opts.dcOffset ?? 0;
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    const val = dc + opts.amplitude * Math.sin((2 * Math.PI * opts.freqHz * i) / sampleRate);
    const q = Math.max(-32768, Math.min(32767, Math.round(val * 32767)));
    pcm.writeInt16LE(q, i * 2);
  }
  return pcm16ToWav(pcm, sampleRate, 1);
}

/**
 * Generates a synthetic whispered speech-like clip with rms ~0.021 and occasional peaks ~0.25.
 */
function makeWhisperedClipWav(sampleRate = 16000, durationSec = 1.0): Buffer {
  const count = Math.floor(sampleRate * durationSec);
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    // Low base harmonic (~rms 0.017) plus short voiced bursts pushing peak ~0.25
    const t = i / sampleRate;
    const base =
      0.018 * Math.sin(2 * Math.PI * 440 * t) +
      0.012 * Math.sin(2 * Math.PI * 880 * t);
    const isPeakSpike = i % 2000 >= 0 && i % 2000 < 12;
    const spike = isPeakSpike ? 0.23 * Math.sin((Math.PI * (i % 2000)) / 12) : 0;
    const val = base + spike;
    const q = Math.max(-32768, Math.min(32767, Math.round(val * 32767)));
    pcm.writeInt16LE(q, i * 2);
  }
  return pcm16ToWav(pcm, sampleRate, 1);
}

function computeMean(wavBuf: Buffer): number {
  const dataOffset = 44;
  const count = Math.floor((wavBuf.byteLength - dataOffset) / 2);
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    sum += wavBuf.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return sum / count;
}

function computeRmsAndPeak(wavBuf: Buffer): { rms: number; peak: number } {
  const stats = analyzeWavPcm(wavBuf);
  assert.ok(stats !== null);
  return { rms: stats.rms, peak: stats.peak };
}

describe('quiet-voice DSP', () => {
  it('returns the exact original buffer unchanged when disabled', () => {
    const wav = makeWhisperedClipWav();
    const res = processQuietVoiceWav(wav, false);
    assert.equal(res.buffer, wav);
    assert.equal(res.enabled, false);
    assert.equal(res.applied, false);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'disabled');
    assert.equal(res.gainLinear, 1);
    assert.equal(res.gainDb, 0);
  });

  it('removes DC offset from 16-bit PCM audio', () => {
    const wav = makeSineWav({ freqHz: 600, amplitude: 0.03, dcOffset: 0.25, durationSec: 0.5 });
    assert.ok(Math.abs(computeMean(wav)) > 0.2);

    const res = processQuietVoiceWav(wav, true);
    assert.equal(res.applied, true);
    assert.equal(res.skipped, false);
    assert.equal(res.reason, 'boosted');
    assert.ok(Math.abs(computeMean(res.buffer)) < 0.005, `expected near-zero mean, got ${computeMean(res.buffer)}`);
  });

  it('attenuates low-frequency rumble strongly while passing speech frequency cleanly', () => {
    for (const sampleRate of [16000, 48000]) {
      const n = Math.floor(sampleRate * 0.5);
      const lowFreq = new Float64Array(n);
      const speechFreq = new Float64Array(n);
      for (let i = 0; i < n; i += 1) {
        lowFreq[i] = Math.sin((2 * Math.PI * 25 * i) / sampleRate);
        speechFreq[i] = Math.sin((2 * Math.PI * 1000 * i) / sampleRate);
      }

      const lowFiltered = applyHighPassFilter(lowFreq, sampleRate, QUIET_VOICE_HPF_HZ);
      const speechFiltered = applyHighPassFilter(speechFreq, sampleRate, QUIET_VOICE_HPF_HZ);

      // Measure steady-state RMS over second half
      const start = Math.floor(n / 2);
      const rms = (arr: Float64Array) => {
        let s = 0;
        for (let i = start; i < arr.length; i += 1) s += arr[i]! * arr[i]!;
        return Math.sqrt(s / (arr.length - start));
      };
      const lowRatio = rms(lowFiltered) / rms(lowFreq);
      const speechRatio = rms(speechFiltered) / rms(speechFreq);

      assert.ok(lowRatio < 0.35, `expected 25 Hz attenuated at ${sampleRate} Hz, ratio=${lowRatio}`);
      assert.ok(speechRatio > 0.95, `expected 1 kHz passed at ${sampleRate} Hz, ratio=${speechRatio}`);
    }
  });

  it('boosts whispered clip (rms ~0.021, peak ~0.25) to clear speech level (~0.07-0.12 RMS)', () => {
    const wav = makeWhisperedClipWav();
    const before = computeRmsAndPeak(wav);
    assert.ok(before.rms >= 0.015 && before.rms <= 0.03, `unexpected before rms: ${before.rms}`);
    assert.ok(before.peak >= 0.2 && before.peak <= 0.28, `unexpected before peak: ${before.peak}`);

    const res = processQuietVoiceWav(wav, true);
    assert.equal(res.applied, true);
    assert.equal(res.skipped, false);
    assert.equal(res.reason, 'boosted');
    assert.ok(res.afterRms >= 0.07 && res.afterRms <= 0.12, `unexpected afterRms: ${res.afterRms}`);
    assert.ok(res.afterPeak <= QUIET_VOICE_LIMITER_CEILING + 0.01, `peak exceeded limiter: ${res.afterPeak}`);
    assert.ok(res.gainLinear > 2 && res.gainLinear <= QUIET_VOICE_MAX_GAIN);
    const expectedDb = Math.round(20 * Math.log10(res.gainLinear) * 100) / 100;
    assert.ok(Math.abs(res.gainDb - expectedDb) < 0.05, `gainDb mismatch: ${res.gainDb} vs ${expectedDb}`);
  });

  it('does not attenuate normal or loud audio below 1x', () => {
    const wav = makeSineWav({ freqHz: 1000, amplitude: 0.4, durationSec: 0.3 }); // rms ~0.283
    const res = processQuietVoiceWav(wav, true);
    assert.equal(res.applied, true);
    assert.equal(res.gainLinear, 1);
    assert.equal(res.gainDb, 0);
    assert.ok(res.afterRms > 0.25);
  });

  it('caps gain at max 20x (+26.02 dB)', () => {
    const wav = makeSineWav({ freqHz: 1000, amplitude: 0.005, durationSec: 0.3 }); // rms ~0.00353 > 0.003
    const res = processQuietVoiceWav(wav, true);
    assert.equal(res.applied, true);
    assert.equal(res.gainLinear, QUIET_VOICE_MAX_GAIN);
    assert.ok(res.gainDb <= 26.03 && res.gainDb >= 26.0);
    assert.ok(res.afterRms < QUIET_VOICE_TARGET_RMS);
  });

  it('protects against hard clipping via soft limiter', () => {
    assert.equal(softLimit(0.5), 0.5);
    assert.equal(softLimit(-0.5), -0.5);
    assert.ok(softLimit(0.95) < QUIET_VOICE_LIMITER_CEILING);
    assert.ok(softLimit(0.95) > 0.75);
    assert.ok(softLimit(5.0) <= QUIET_VOICE_LIMITER_CEILING);
    assert.ok(softLimit(5.0) > 0.9);
    assert.ok(softLimit(-5.0) >= -QUIET_VOICE_LIMITER_CEILING);

    // Build a very loud clip that exceeds 1.0 if unguarded
    const wav = makeSineWav({ freqHz: 1000, amplitude: 0.99, durationSec: 0.2 });
    const res = processQuietVoiceWav(wav, true);
    assert.equal(res.applied, true);
    assert.ok(res.afterPeak <= QUIET_VOICE_LIMITER_CEILING + 0.005, `afterPeak=${res.afterPeak}`);
  });

  it('skips silent, near-silent, and pure-DC clips keeping original bytes', () => {
    const zeros = pcm16ToWav(Buffer.alloc(16000 * 2 * 0.2), 16000, 1);
    const resZeros = processQuietVoiceWav(zeros, true);
    assert.equal(resZeros.buffer, zeros);
    assert.equal(resZeros.skipped, true);
    assert.equal(resZeros.reason, 'silence');

    const tinyNoise = makeSineWav({ freqHz: 1000, amplitude: QUIET_VOICE_SILENCE_RMS * 0.8, durationSec: 0.3 });
    const resTiny = processQuietVoiceWav(tinyNoise, true);
    assert.equal(resTiny.buffer, tinyNoise);
    assert.equal(resTiny.skipped, true);
    assert.equal(resTiny.reason, 'silence');

    const pureDc = makeSineWav({ freqHz: 1000, amplitude: 0, dcOffset: 0.4, durationSec: 0.2 });
    const resDc = processQuietVoiceWav(pureDc, true);
    assert.equal(resDc.buffer, pureDc);
    assert.equal(resDc.skipped, true);
    assert.equal(resDc.reason, 'silence');
  });

  it('leaves non-WAV or non-16-bit PCM WAV buffers unchanged', () => {
    const junk = Buffer.from('not-a-wav-buffer');
    const resJunk = processQuietVoiceWav(junk, true);
    assert.equal(resJunk.buffer, junk);
    assert.equal(resJunk.skipped, true);
    assert.equal(resJunk.reason, 'unsupported_format');

    // Construct an 8-bit PCM WAV
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + 100, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(16000, 28);
    header.writeUInt16LE(1, 32);
    header.writeUInt16LE(8, 34); // 8-bit
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(100, 40);
    const wav8 = Buffer.concat([header, Buffer.alloc(100, 140)]);
    const res8 = processQuietVoiceWav(wav8, true);
    assert.equal(res8.buffer, wav8);
    assert.equal(res8.skipped, true);
    assert.equal(res8.reason, 'unsupported_format');
  });
});

describe('quietVoiceBoost settings and per-request bridge override', () => {
  it('defaults quietVoiceBoost to false and round-trips through SettingsStore', () => {
    assert.equal(DEFAULT_QUIET_VOICE_BOOST, false);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-quiet-settings-'));
    try {
      const cfg = loadConfig({ dataDir: tmpDir, quietVoiceBoost: undefined });
      const store1 = new SettingsStore(tmpDir, cfg);
      assert.equal(store1.get().quietVoiceBoost, false);

      store1.update({ quietVoiceBoost: true });
      const store2 = new SettingsStore(tmpDir, cfg);
      assert.equal(store2.get().quietVoiceBoost, true);

      store2.update({ quietVoiceBoost: false });
      const store3 = new SettingsStore(tmpDir, cfg);
      assert.equal(store3.get().quietVoiceBoost, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves per-request boost with query > header > saved default precedence', () => {
    assert.equal(resolveVoiceBoost('1', undefined, false), true);
    assert.equal(resolveVoiceBoost('true', undefined, false), true);
    assert.equal(resolveVoiceBoost('0', undefined, true), false);
    assert.equal(resolveVoiceBoost('false', undefined, true), false);
    assert.equal(resolveVoiceBoost(null, '1', false), true);
    assert.equal(resolveVoiceBoost(null, '0', true), false);
    assert.equal(resolveVoiceBoost('0', '1', true), false);
    assert.equal(resolveVoiceBoost('1', '0', false), true);
    assert.equal(resolveVoiceBoost(null, undefined, true), true);
    assert.equal(resolveVoiceBoost(null, undefined, false), false);
    assert.equal(resolveVoiceBoost('maybe', 'invalid', true), true);
  });

  it('applies per-request boost=1/0 and X-Evwt-Boost header in /api/voice-prompt overriding saved default', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-quiet-http-'));
    const dataDir = path.join(tmpDir, 'data');
    const capturedWavs: Buffer[] = [];
    const sttFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        contents?: Array<{ parts?: Array<{ inlineData?: { data?: string } }> }>;
      };
      const b64 = body.contents?.[0]?.parts?.[0]?.inlineData?.data ?? '';
      capturedWavs.push(Buffer.from(b64, 'base64'));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: '' }] } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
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
      sttProvider: 'gemini',
      geminiSttModel: 'gemini-transcribe-1',
      geminiApiKey: TEST_FAKE_GEMINI_KEY,
      quietVoiceBoost: false,
      suppressPairingBanner: true,
      authScanIntervalMs: 60_000,
    });
    const logs: string[] = [];
    const bridge = await createBridgeServer(cfg, createLogger((l) => logs.push(l)), { sttFetch });
    const whisperWav = makeWhisperedClipWav();
    const rawStats = computeRmsAndPeak(whisperWav);

    const postVoice = (query: string, extraHeaders: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${bridge.port}/api/voice-prompt${query}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_PAIRING_TOKEN}`,
          'Content-Type': 'audio/wav',
          ...extraHeaders,
        },
        body: new Uint8Array(whisperWav),
      });

    try {
      // CORS preflight advertises X-Evwt-Boost
      const preflight = await fetch(`http://127.0.0.1:${bridge.port}/api/voice-prompt`, {
        method: 'OPTIONS',
      });
      const allowHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
      assert.ok(allowHeaders.includes('X-Evwt-Boost'), `missing X-Evwt-Boost in ${allowHeaders}`);

      // Saved default false + ?boost=1 -> STT receives boosted WAV
      const r1 = await postVoice('?boost=1');
      assert.equal(r1.status, 400); // empty_speech expected from mock STT
      assert.equal(capturedWavs.length, 1);
      const s1 = computeRmsAndPeak(capturedWavs[0]!);
      assert.ok(s1.rms > rawStats.rms * 2.5, `expected boosted RMS, got ${s1.rms} vs raw ${rawStats.rms}`);
      assert.ok(s1.rms >= 0.07 && s1.rms <= 0.12);

      // Saved default false + no param -> STT receives byte-identical original WAV
      const r2 = await postVoice('');
      assert.equal(r2.status, 400);
      assert.ok(capturedWavs[1]!.equals(whisperWav));

      // Flip saved default to true via /api/settings
      const putRes = await fetch(`http://127.0.0.1:${bridge.port}/api/settings`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${TEST_PAIRING_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ quietVoiceBoost: true }),
      });
      assert.equal(putRes.status, 200);
      assert.equal(bridge.settings.get().quietVoiceBoost, true);

      // Saved default true + ?boost=0 -> explicit 0 wins, STT receives byte-identical original WAV
      const r3 = await postVoice('?boost=0');
      assert.equal(r3.status, 400);
      assert.ok(capturedWavs[2]!.equals(whisperWav));

      // Saved default true + no param -> fallback boosts audio
      const r4 = await postVoice('');
      assert.equal(r4.status, 400);
      const s4 = computeRmsAndPeak(capturedWavs[3]!);
      assert.ok(s4.rms >= 0.07 && s4.rms <= 0.12);

      // Header X-Evwt-Boost: 0 overrides saved true when no query param
      const r5 = await postVoice('', { 'X-Evwt-Boost': '0' });
      assert.equal(r5.status, 400);
      assert.ok(capturedWavs[4]!.equals(whisperWav));

      // Query ?boost=1 takes precedence over header X-Evwt-Boost: 0
      const r6 = await postVoice('?boost=1', { 'X-Evwt-Boost': '0' });
      assert.equal(r6.status, 400);
      const s6 = computeRmsAndPeak(capturedWavs[5]!);
      assert.ok(s6.rms >= 0.07 && s6.rms <= 0.12);
    } finally {
      await bridge.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
