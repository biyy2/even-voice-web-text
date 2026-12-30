import { performance } from 'node:perf_hooks';
import { OggOpusDecoder } from 'ogg-opus-decoder';
import {
  DEFAULT_CHANNELS,
  DEFAULT_SAMPLE_RATE,
  ensureWavBuffer,
  isWavBuffer,
  pcm16ToWav,
} from './wav.js';

export class AudioDecodeError extends Error {
  readonly httpStatus = 400;
  readonly code = 'audio_decode_failed';

  constructor(message: string) {
    super(message);
    this.name = 'AudioDecodeError';
  }
}

export interface DecodedAudioResult {
  wavBuf: Buffer;
  format: 'opus' | 'wav';
  uploadedBytes: number;
  pcmBytes: number;
  durationMs: number;
  decodeMs: number;
}

const OGG_MAGIC = Buffer.from('OggS', 'ascii');
const OPUS_HEAD_MAGIC = Buffer.from('OpusHead', 'ascii');

// 15-tap windowed-sinc low-pass FIR for 48 kHz -> 16 kHz (cutoff ~7.2 kHz, Hamming window)
const FIR_48K_TO_16K = (() => {
  const taps = 15;
  const mid = (taps - 1) / 2;
  const fc = 7200 / 48000;
  const h = new Float64Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i += 1) {
    const n = i - mid;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const win = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1));
    const val = sinc * win;
    h[i] = val;
    sum += val;
  }
  for (let i = 0; i < taps; i += 1) {
    h[i] = h[i]! / sum;
  }
  return h;
})();

export function isOggOpusBuffer(buf: Buffer): boolean {
  if (buf.byteLength < 28) return false;
  if (!buf.subarray(0, 4).equals(OGG_MAGIC)) return false;
  const scanLimit = Math.min(buf.byteLength, 128);
  return buf.subarray(0, scanLimit).includes(OPUS_HEAD_MAGIC);
}

export function isDeclaredOggOpus(contentType = ''): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes('ogg') || ct.includes('opus');
}

function downmixToMono(channelData: readonly Float32Array[]): Float32Array {
  if (channelData.length === 0) return new Float32Array(0);
  if (channelData.length === 1) return channelData[0]!;
  const len = channelData[0]!.length;
  const mono = new Float32Array(len);
  const inv = 1 / channelData.length;
  for (let i = 0; i < len; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channelData.length; ch += 1) {
      sum += channelData[ch]![i] ?? 0;
    }
    mono[i] = sum * inv;
  }
  return mono;
}

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return Math.max(-32768, Math.min(32767, Math.round(clamped * 32767)));
}

export function resampleTo16kMono(samples: Float32Array, srcRate: number): Int16Array {
  if (samples.length === 0) return new Int16Array(0);
  if (srcRate === DEFAULT_SAMPLE_RATE) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      out[i] = floatToInt16(samples[i]!);
    }
    return out;
  }
  if (srcRate === 48000) {
    const outLen = Math.floor(samples.length / 3);
    const out = new Int16Array(outLen);
    const half = (FIR_48K_TO_16K.length - 1) / 2;
    for (let o = 0; o < outLen; o += 1) {
      const center = o * 3;
      let acc = 0;
      for (let k = 0; k < FIR_48K_TO_16K.length; k += 1) {
        const idx = Math.max(0, Math.min(samples.length - 1, center + k - half));
        acc += samples[idx]! * FIR_48K_TO_16K[k]!;
      }
      out[o] = floatToInt16(acc);
    }
    return out;
  }
  const outLen = Math.max(1, Math.round((samples.length * DEFAULT_SAMPLE_RATE) / srcRate));
  const out = new Int16Array(outLen);
  const ratio = srcRate / DEFAULT_SAMPLE_RATE;
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[Math.min(idx, samples.length - 1)]!;
    const s1 = samples[Math.min(idx + 1, samples.length - 1)]!;
    out[i] = floatToInt16(s0 + (s1 - s0) * frac);
  }
  return out;
}

let decoderSingleton: OggOpusDecoder | null = null;
let decoderQueue: Promise<unknown> = Promise.resolve();

async function getDecoder(): Promise<OggOpusDecoder> {
  if (!decoderSingleton) {
    decoderSingleton = new OggOpusDecoder();
  }
  await decoderSingleton.ready;
  return decoderSingleton;
}

export async function decodeOggOpusToWav(
  buf: Buffer,
): Promise<{ wavBuf: Buffer; pcmBytes: number; durationMs: number; decodeMs: number }> {
  if (buf.byteLength === 0) {
    throw new AudioDecodeError('Empty Ogg Opus audio payload');
  }
  if (!isOggOpusBuffer(buf)) {
    throw new AudioDecodeError('Invalid Ogg Opus payload: missing OggS/OpusHead magic');
  }

  const task = decoderQueue.then(async () => {
    const t0 = performance.now();
    const decoder = await getDecoder();
    await decoder.reset();

    let decoded;
    try {
      decoded = await decoder.decodeFile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch (err) {
      throw new AudioDecodeError(
        `Failed to decode Ogg Opus audio: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!decoded || decoded.samplesDecoded <= 0 || !Array.isArray(decoded.channelData) || decoded.channelData.length === 0) {
      throw new AudioDecodeError('Ogg Opus audio decoded to 0 samples');
    }

    const mono = downmixToMono(decoded.channelData);
    const int16 = resampleTo16kMono(mono, decoded.sampleRate || 48000);
    const pcmBytes = int16.length * 2;
    const pcmBuf = Buffer.from(int16.buffer, int16.byteOffset, pcmBytes);
    const wavBuf = pcm16ToWav(pcmBuf, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS);
    const durationMs = Math.round((int16.length / DEFAULT_SAMPLE_RATE) * 1000);
    const decodeMs = Math.round(performance.now() - t0);
    return { wavBuf, pcmBytes, durationMs, decodeMs };
  });

  decoderQueue = task.catch(() => {});
  return task;
}

export async function decodeUploadedAudioToWav(
  rawAudio: Buffer,
  contentType = '',
): Promise<DecodedAudioResult> {
  if (rawAudio.byteLength === 0) {
    throw new AudioDecodeError('Empty audio payload');
  }
  if (isOggOpusBuffer(rawAudio) || (!isWavBuffer(rawAudio) && isDeclaredOggOpus(contentType))) {
    const res = await decodeOggOpusToWav(rawAudio);
    return {
      wavBuf: res.wavBuf,
      format: 'opus',
      uploadedBytes: rawAudio.byteLength,
      pcmBytes: res.pcmBytes,
      durationMs: res.durationMs,
      decodeMs: res.decodeMs,
    };
  }
  let wavBuf: Buffer;
  try {
    wavBuf = ensureWavBuffer(rawAudio, contentType);
  } catch (err) {
    throw new AudioDecodeError(err instanceof Error ? err.message : String(err));
  }
  const pcmBytes = Math.max(0, wavBuf.byteLength - 44);
  const durationMs = Math.round((pcmBytes / (DEFAULT_SAMPLE_RATE * DEFAULT_CHANNELS * 2)) * 1000);
  return {
    wavBuf,
    format: 'wav',
    uploadedBytes: rawAudio.byteLength,
    pcmBytes,
    durationMs,
    decodeMs: 0,
  };
}
