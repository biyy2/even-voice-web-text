import { analyzeWavPcm, isWavBuffer } from './wav.js';

export const QUIET_VOICE_HPF_HZ = 90;
export const QUIET_VOICE_TARGET_RMS = 0.1;
export const QUIET_VOICE_MAX_GAIN = 20; // +26.02 dB
export const QUIET_VOICE_SILENCE_RMS = 0.003;
export const QUIET_VOICE_LIMITER_THRESHOLD = 0.75;
export const QUIET_VOICE_LIMITER_CEILING = 0.95;

export interface QuietVoiceBoostResult {
  buffer: Buffer;
  enabled: boolean;
  applied: boolean;
  skipped: boolean;
  reason: string;
  beforeRms: number;
  beforePeak: number;
  afterRms: number;
  afterPeak: number;
  gainLinear: number;
  gainDb: number;
}

interface ParsedWavPcm16Location {
  channels: number;
  sampleRate: number;
  dataOffset: number;
  dataSize: number;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseWavPcm16Location(buf: Buffer): ParsedWavPcm16Location | null {
  if (!isWavBuffer(buf)) return null;
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.byteLength) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(buf.byteLength, payloadStart + chunkSize);

    if (chunkId === 'fmt ' && payloadEnd - payloadStart >= 16) {
      audioFormat = buf.readUInt16LE(payloadStart);
      channels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = payloadStart;
      dataSize = payloadEnd - payloadStart;
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize < 0) break;
    offset = payloadStart + paddedSize;
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    channels <= 0 ||
    sampleRate <= 0 ||
    dataOffset < 0
  ) {
    return null;
  }

  const blockAlign = channels * 2;
  const maxAvailable = Math.max(0, buf.byteLength - dataOffset);
  const clamped = Math.min(dataSize, maxAvailable);
  const alignedSize = clamped - (clamped % blockAlign);
  if (alignedSize < blockAlign) {
    return null;
  }

  return {
    channels,
    sampleRate,
    dataOffset,
    dataSize: alignedSize,
  };
}

/**
 * First-order RC high-pass filter using the actual sample rate.
 * y[i] = alpha * (y[i - 1] + x[i] - x[i - 1])
 */
export function applyHighPassFilter(
  samples: Float64Array,
  sampleRate: number,
  cutoffHz = QUIET_VOICE_HPF_HZ,
): Float64Array {
  const out = new Float64Array(samples.length);
  if (samples.length === 0 || sampleRate <= 0 || cutoffHz <= 0) {
    out.set(samples);
    return out;
  }
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);

  let prevX = samples[0] ?? 0;
  let prevY = 0;
  out[0] = prevY;
  for (let i = 1; i < samples.length; i += 1) {
    const x = samples[i]!;
    const y = alpha * (prevY + x - prevX);
    out[i] = y;
    prevX = x;
    prevY = y;
  }
  return out;
}

/**
 * Soft limiter: linear below `threshold`, smooth tanh knee approaching `ceiling`.
 */
export function softLimit(
  sample: number,
  threshold = QUIET_VOICE_LIMITER_THRESHOLD,
  ceiling = QUIET_VOICE_LIMITER_CEILING,
): number {
  const abs = Math.abs(sample);
  if (abs <= threshold) return sample;
  const headroom = ceiling - threshold;
  if (headroom <= 0) return sample < 0 ? -ceiling : ceiling;
  const limited = threshold + headroom * Math.tanh((abs - threshold) / headroom);
  return sample < 0 ? -limited : limited;
}

export function processQuietVoiceWav(wavBuf: Buffer, enabled: boolean): QuietVoiceBoostResult {
  if (!enabled) {
    const stats = analyzeWavPcm(wavBuf);
    const beforeRms = stats?.rms ?? 0;
    const beforePeak = stats?.peak ?? 0;
    return {
      buffer: wavBuf,
      enabled: false,
      applied: false,
      skipped: true,
      reason: 'disabled',
      beforeRms,
      beforePeak,
      afterRms: beforeRms,
      afterPeak: beforePeak,
      gainLinear: 1,
      gainDb: 0,
    };
  }

  const loc = parseWavPcm16Location(wavBuf);
  if (!loc) {
    const stats = analyzeWavPcm(wavBuf);
    const beforeRms = stats?.rms ?? 0;
    const beforePeak = stats?.peak ?? 0;
    return {
      buffer: wavBuf,
      enabled: true,
      applied: false,
      skipped: true,
      reason: 'unsupported_format',
      beforeRms,
      beforePeak,
      afterRms: beforeRms,
      afterPeak: beforePeak,
      gainLinear: 1,
      gainDb: 0,
    };
  }

  const { channels, sampleRate, dataOffset, dataSize } = loc;
  const totalSamples = dataSize / 2;
  const frameCount = totalSamples / channels;

  const channelData: Float64Array[] = [];
  for (let ch = 0; ch < channels; ch += 1) {
    channelData.push(new Float64Array(frameCount));
  }

  let rawSumSq = 0;
  let rawPeak = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const idx = frame * channels + ch;
      const s = wavBuf.readInt16LE(dataOffset + idx * 2) / 32768;
      channelData[ch]![frame] = s;
      const abs = Math.abs(s);
      if (abs > rawPeak) rawPeak = abs;
      rawSumSq += s * s;
    }
  }
  const beforeRms = Math.sqrt(rawSumSq / totalSamples);
  const beforePeak = rawPeak;

  // 1) Remove DC offset per channel
  let dcRemovedSumSq = 0;
  for (let ch = 0; ch < channels; ch += 1) {
    const arr = channelData[ch]!;
    let sum = 0;
    for (let i = 0; i < frameCount; i += 1) {
      sum += arr[i]!;
    }
    const mean = sum / frameCount;
    for (let i = 0; i < frameCount; i += 1) {
      const v = arr[i]! - mean;
      arr[i] = v;
      dcRemovedSumSq += v * v;
    }
  }

  const dcRemovedRms = Math.sqrt(dcRemovedSumSq / totalSamples);
  if (dcRemovedRms < QUIET_VOICE_SILENCE_RMS) {
    const rBeforeRms = round4(beforeRms);
    const rBeforePeak = round4(beforePeak);
    return {
      buffer: wavBuf,
      enabled: true,
      applied: false,
      skipped: true,
      reason: 'silence',
      beforeRms: rBeforeRms,
      beforePeak: rBeforePeak,
      afterRms: rBeforeRms,
      afterPeak: rBeforePeak,
      gainLinear: 1,
      gainDb: 0,
    };
  }

  // 2) First-order high-pass filter (~90 Hz using actual WAV sample rate) per channel
  const filteredChannels: Float64Array[] = [];
  let filteredSumSq = 0;
  for (let ch = 0; ch < channels; ch += 1) {
    const filtered = applyHighPassFilter(channelData[ch]!, sampleRate, QUIET_VOICE_HPF_HZ);
    filteredChannels.push(filtered);
    for (let i = 0; i < frameCount; i += 1) {
      const v = filtered[i]!;
      filteredSumSq += v * v;
    }
  }

  const filteredRms = Math.sqrt(filteredSumSq / totalSamples);
  if (filteredRms < 1e-6) {
    const rBeforeRms = round4(beforeRms);
    const rBeforePeak = round4(beforePeak);
    return {
      buffer: wavBuf,
      enabled: true,
      applied: false,
      skipped: true,
      reason: 'silence',
      beforeRms: rBeforeRms,
      beforePeak: rBeforePeak,
      afterRms: rBeforeRms,
      afterPeak: rBeforePeak,
      gainLinear: 1,
      gainDb: 0,
    };
  }

  // 3) RMS normalization: never attenuate below 1x, cap at 20x (+26.02 dB).
  // Occasional peaks are handled by the soft limiter below rather than capping gain globally.
  const gainLinear = Math.max(1, Math.min(QUIET_VOICE_MAX_GAIN, QUIET_VOICE_TARGET_RMS / filteredRms));
  const gainDb = 20 * Math.log10(gainLinear);

  // 4) Soft limit and write back preserving exact WAV header & chunks
  const outBuf = Buffer.from(wavBuf);
  let afterSumSq = 0;
  let afterPeak = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const idx = frame * channels + ch;
      const boosted = filteredChannels[ch]![frame]! * gainLinear;
      const limited = softLimit(boosted, QUIET_VOICE_LIMITER_THRESHOLD, QUIET_VOICE_LIMITER_CEILING);
      const q = Math.max(-32768, Math.min(32767, Math.round(limited * 32767)));
      outBuf.writeInt16LE(q, dataOffset + idx * 2);
      const s = q / 32768;
      const abs = Math.abs(s);
      if (abs > afterPeak) afterPeak = abs;
      afterSumSq += s * s;
    }
  }
  const afterRms = Math.sqrt(afterSumSq / totalSamples);

  return {
    buffer: outBuf,
    enabled: true,
    applied: true,
    skipped: false,
    reason: 'boosted',
    beforeRms: round4(beforeRms),
    beforePeak: round4(beforePeak),
    afterRms: round4(afterRms),
    afterPeak: round4(afterPeak),
    gainLinear: round3(gainLinear),
    gainDb: round2(gainDb),
  };
}
