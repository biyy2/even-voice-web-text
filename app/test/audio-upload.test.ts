import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeApiClient } from '../src/api.js';
import {
  computeOpusPacketSamples48k,
  encodePcm16ToOggOpus,
  muxOggOpus,
  oggCrc32,
  prepareVoiceUploadAudio,
  type WebCodecsChunkMetadataLike,
  type WebCodecsEncodedChunkLike,
  type WebCodecsLike,
} from '../src/audio-opus.js';
import {
  DEFAULT_AUDIO_UPLOAD_FORMAT,
  formatVoiceTimingMessage,
  normalizeAudioUploadFormat,
  parseStoredConfig,
} from '../src/shared.js';
import { AppStorage } from '../src/storage.js';

function makeSinePcm16(sampleCount: number, sampleRate = 16000, freqHz = 440): Uint8Array {
  const out = new Uint8Array(sampleCount * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < sampleCount; i += 1) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.4;
    view.setInt16(i * 2, Math.round(s * 32767), true);
  }
  return out;
}

function makeFakeWebCodecs(opts: {
  supported?: boolean;
  supportedSampleRate?: number;
  throwOnEncode?: boolean;
  emitError?: boolean;
  packetsCount?: number;
} = {}): WebCodecsLike {
  const supported = opts.supported !== false;
  const supportedSampleRate = opts.supportedSampleRate ?? 16000;
  const packetsCount = opts.packetsCount ?? 5;

  return {
    AudioEncoder: class FakeAudioEncoder {
      static async isConfigSupported(cfg: Record<string, unknown>) {
        return { supported: supported && cfg.sampleRate === supportedSampleRate };
      }
      private readonly onOutput: (chunk: WebCodecsEncodedChunkLike, meta?: WebCodecsChunkMetadataLike) => void;
      private readonly onError: (err: unknown) => void;
      constructor(init: {
        output: (chunk: WebCodecsEncodedChunkLike, meta?: WebCodecsChunkMetadataLike) => void;
        error: (err: unknown) => void;
      }) {
        this.onOutput = init.output;
        this.onError = init.error;
      }
      configure() {}
      encode() {
        if (opts.throwOnEncode) throw new Error('boom encode');
      }
      async flush() {
        if (opts.emitError) {
          this.onError(new Error('async encode error'));
          return;
        }
        const opusHead = new Uint8Array(19);
        const headStr = 'OpusHead';
        for (let i = 0; i < headStr.length; i += 1) opusHead[i] = headStr.charCodeAt(i);
        opusHead[8] = 1;
        opusHead[9] = 1;
        new DataView(opusHead.buffer).setUint16(10, 312, true);
        for (let i = 0; i < packetsCount; i += 1) {
          // TOC byte 0x78 -> SILK/NB/WB? config 15 (hybrid 20ms), code 0 (1 frame) = 960 samples @48k
          const payload = new Uint8Array(40);
          payload[0] = 0x78;
          payload[1] = i + 1;
          this.onOutput(
            {
              byteLength: payload.byteLength,
              duration: 20_000,
              copyTo(dst: BufferSource) {
                const target = dst instanceof ArrayBuffer ? new Uint8Array(dst) : new Uint8Array(dst.buffer, dst.byteOffset, dst.byteLength);
                target.set(payload);
              },
            },
            { decoderConfig: { description: opusHead } },
          );
        }
      }
      close() {}
    },
    AudioData: class FakeAudioData {
      close() {}
    },
  };
}

describe('Ogg Opus muxer and WebCodecs uploader', () => {
  it('computes RFC 6716 frame durations and valid Ogg page CRC-32 checksums', () => {
    // config 12 (hybrid 10ms = 480) code 0 (1 frame)
    assert.equal(computeOpusPacketSamples48k(new Uint8Array([12 << 3])), 480);
    // config 15 (hybrid 20ms = 960) code 0 (1 frame)
    assert.equal(computeOpusPacketSamples48k(new Uint8Array([15 << 3])), 960);
    // config 15 (hybrid 20ms = 960) code 1 (2 frames)
    assert.equal(computeOpusPacketSamples48k(new Uint8Array([(15 << 3) | 1])), 1920);
    // config 19 (CELT 20ms = 960) code 3 (M frames = 3)
    assert.equal(computeOpusPacketSamples48k(new Uint8Array([(19 << 3) | 3, 3])), 2880);

    const p0 = new Uint8Array(50).fill(0x11);
    p0[0] = 0x78;
    const p1 = new Uint8Array(300).fill(0x22);
    p1[0] = 0x78;
    const ogg = muxOggOpus(
      [{ data: p0 }, { data: p1 }],
      { inputSampleRate: 16000, channels: 1, preSkip: 312, totalInputSamples: 640 },
    );
    assert.equal(String.fromCharCode(ogg[0]!, ogg[1]!, ogg[2]!, ogg[3]!), 'OggS');
    assert.equal(ogg[5], 0x02, 'first page must set BOS');

    // Parse all pages and verify CRCs and EOS on final page
    let offset = 0;
    let pageCount = 0;
    let lastFlags = 0;
    while (offset < ogg.byteLength) {
      assert.equal(String.fromCharCode(ogg[offset]!, ogg[offset + 1]!, ogg[offset + 2]!, ogg[offset + 3]!), 'OggS');
      lastFlags = ogg[offset + 5]!;
      const segCount = ogg[offset + 26]!;
      let bodyLen = 0;
      for (let i = 0; i < segCount; i += 1) bodyLen += ogg[offset + 27 + i]!;
      const pageLen = 27 + segCount + bodyLen;
      const pageCopy = ogg.slice(offset, offset + pageLen);
      const view = new DataView(pageCopy.buffer, pageCopy.byteOffset, pageCopy.byteLength);
      const storedCrc = view.getUint32(22, true);
      view.setUint32(22, 0, true);
      assert.equal(oggCrc32(pageCopy), storedCrc, `CRC mismatch on page ${pageCount}`);
      offset += pageLen;
      pageCount += 1;
    }
    assert.equal(pageCount, 3);
    assert.equal(lastFlags & 0x04, 0x04, 'final page must set EOS');
  });

  it('encodes via WebCodecs in auto mode, supports 48kHz fallback, and falls back to WAV on failure or wav mode', async () => {
    const pcm = makeSinePcm16(3200);
    let nowVal = 100;
    const now = () => {
      nowVal += 5;
      return nowVal;
    };

    // Auto + supported WebCodecs -> Ogg Opus
    const opusRes = await prepareVoiceUploadAudio(pcm, 'auto', {
      sampleRate: 16000,
      channels: 1,
      now,
      webCodecs: makeFakeWebCodecs({ supported: true, supportedSampleRate: 16000 }),
    });
    assert.equal(opusRes.format, 'opus');
    assert.equal(opusRes.requestedFormat, 'auto');
    assert.equal(opusRes.fallback, false);
    assert.equal(opusRes.contentType, 'audio/ogg; codecs=opus');
    assert.equal(opusRes.pcmBytes, pcm.byteLength);
    assert.ok(opusRes.uploadedBytes < pcm.byteLength);
    assert.ok(opusRes.encodeMs >= 0);

    // Auto + only 48 kHz supported -> still succeeds with Opus
    const opus48 = await encodePcm16ToOggOpus(pcm, {
      sampleRate: 16000,
      channels: 1,
      webCodecs: makeFakeWebCodecs({ supported: true, supportedSampleRate: 48000 }),
    });
    assert.ok(opus48 !== null && opus48.byteLength > 28);

    // Auto + unavailable WebCodecs -> fallback to WAV
    const unavailRes = await prepareVoiceUploadAudio(pcm, 'auto', {
      sampleRate: 16000,
      channels: 1,
      now,
      webCodecs: {},
    });
    assert.equal(unavailRes.format, 'wav');
    assert.equal(unavailRes.fallback, true);
    assert.equal(unavailRes.contentType, 'audio/wav');
    assert.equal(unavailRes.uploadedBytes, pcm.byteLength + 44);

    // Auto + unsupported config -> fallback to WAV
    const unsuppRes = await prepareVoiceUploadAudio(pcm, 'auto', {
      sampleRate: 16000,
      channels: 1,
      now,
      webCodecs: makeFakeWebCodecs({ supported: false }),
    });
    assert.equal(unsuppRes.format, 'wav');
    assert.equal(unsuppRes.fallback, true);

    // Auto + throw during encode -> fallback to WAV
    const errRes = await prepareVoiceUploadAudio(pcm, 'auto', {
      sampleRate: 16000,
      channels: 1,
      now,
      webCodecs: makeFakeWebCodecs({ throwOnEncode: true }),
    });
    assert.equal(errRes.format, 'wav');
    assert.equal(errRes.fallback, true);

    // Auto + async error callback -> fallback to WAV
    const asyncErrRes = await prepareVoiceUploadAudio(pcm, 'auto', {
      sampleRate: 16000,
      channels: 1,
      now,
      webCodecs: makeFakeWebCodecs({ emitError: true }),
    });
    assert.equal(asyncErrRes.format, 'wav');
    assert.equal(asyncErrRes.fallback, true);

    // Explicit wav -> bypasses WebCodecs, fallback=false
    const wavRes = await prepareVoiceUploadAudio(pcm, 'wav', {
      sampleRate: 16000,
      channels: 1,
      now,
      webCodecs: makeFakeWebCodecs({ throwOnEncode: true }),
    });
    assert.equal(wavRes.format, 'wav');
    assert.equal(wavRes.requestedFormat, 'wav');
    assert.equal(wavRes.fallback, false);
    assert.equal(wavRes.contentType, 'audio/wav');
    assert.equal(wavRes.uploadedBytes, pcm.byteLength + 44);
  });

  it('normalizes and persists audioUploadFormat setting and sends upload headers + timing fields', async () => {
    assert.equal(DEFAULT_AUDIO_UPLOAD_FORMAT, 'auto');
    assert.equal(normalizeAudioUploadFormat(undefined), 'auto');
    assert.equal(normalizeAudioUploadFormat('auto'), 'auto');
    assert.equal(normalizeAudioUploadFormat('wav'), 'wav');
    assert.equal(normalizeAudioUploadFormat('WAV'), 'wav');
    assert.equal(normalizeAudioUploadFormat('opus'), 'auto');
    assert.equal(normalizeAudioUploadFormat('other'), 'auto');
    assert.equal(parseStoredConfig({}).audioUploadFormat, 'auto');
    assert.equal(parseStoredConfig({ audioUploadFormat: 'wav' }).audioUploadFormat, 'wav');

    const storage = new AppStorage();
    const map = new Map<string, string>();
    storage.attachBridge({
      getLocalStorage: async (k: string) => map.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        map.set(k, v);
        return true;
      },
    } as never);

    const baseCfg = await storage.loadConfig();
    assert.equal(baseCfg.audioUploadFormat, 'auto');
    await storage.saveConfig({ ...baseCfg, audioUploadFormat: 'wav' });
    const reloaded = await storage.loadConfig();
    assert.equal(reloaded.audioUploadFormat, 'wav');
    assert.equal(map.get('evwt_audio_upload_format'), 'wav');

    // BridgeApiClient.voicePrompt sends Content-Type + X-Evwt-Audio-Format + X-Evwt-Audio-Fallback
    const origFetch = globalThis.fetch;
    const capturedHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      h.forEach((v, k) => {
        capturedHeaders[k] = v;
      });
      return new Response(
        JSON.stringify({ authRequired: false, transcript: 'hi', answer: 'ok', pages: ['ok'], sources: null, profile: 'generic' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const api = new BridgeApiClient();
      api.configure('http://127.0.0.1:8788', 'dummy-token');
      await api.voicePrompt(new ArrayBuffer(16), {
        contentType: 'audio/ogg; codecs=opus',
        audioFormat: 'auto',
        audioFallback: false,
      });
      assert.equal(capturedHeaders['content-type'], 'audio/ogg; codecs=opus');
      assert.equal(capturedHeaders['x-evwt-audio-format'], 'auto');
      assert.equal(capturedHeaders['x-evwt-audio-fallback'], '0');
    } finally {
      globalThis.fetch = origFetch;
    }

    // Timing formatting includes fmt, bytes, pcm
    assert.equal(
      formatVoiceTimingMessage({
        recMs: 5500,
        stopToUploadMs: 20,
        encodeMs: 45,
        uploadMs: 900,
        respToDisplayMs: 30,
        fmt: 'opus',
        bytes: 14500,
        pcm: 176000,
      }),
      'rec=5500 stop_to_upload=20 encode=45 upload=900 resp_to_display=30 fmt=opus bytes=14500 pcm=176000',
    );
  });
});
