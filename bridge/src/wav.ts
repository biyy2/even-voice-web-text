export const DEFAULT_SAMPLE_RATE = 16000;
export const DEFAULT_CHANNELS = 1;
export const DEFAULT_BITS_PER_SAMPLE = 16;

export interface WavPcmStats {
  bytes: number;
  pcmBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationMs: number;
  rms: number;
  peak: number;
}

export function pcm16ToWav(
  pcm: Buffer,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = DEFAULT_CHANNELS,
): Buffer {
  const bytesPerSample = DEFAULT_BITS_PER_SAMPLE / 8;
  const blockAlign = Math.max(1, channels * bytesPerSample);
  const byteRate = sampleRate * blockAlign;
  const alignedLen = pcm.byteLength - (pcm.byteLength % blockAlign);
  const alignedPcm = alignedLen === pcm.byteLength ? pcm : pcm.subarray(0, alignedLen);
  const dataSize = alignedPcm.byteLength;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat 1 = PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(DEFAULT_BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, alignedPcm]);
}

export function isWavBuffer(buf: Buffer): boolean {
  if (buf.byteLength < 12) return false;
  return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}

export function analyzeWavPcm(buf: Buffer): WavPcmStats | null {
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

  if (dataOffset < 0 || channels <= 0 || sampleRate <= 0 || bitsPerSample <= 0) {
    return null;
  }

  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  if (blockAlign <= 0) return null;
  const durationMs = Math.round((dataSize / (sampleRate * blockAlign)) * 1000);

  let rms = 0;
  let peak = 0;
  if (audioFormat === 1 && bitsPerSample === 16 && bytesPerSample === 2) {
    const sampleCount = Math.floor(dataSize / 2);
    if (sampleCount > 0) {
      let sumSq = 0;
      for (let i = 0; i < sampleCount; i += 1) {
        const sample = buf.readInt16LE(dataOffset + i * 2) / 32768;
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
        sumSq += sample * sample;
      }
      rms = Math.sqrt(sumSq / sampleCount);
    }
  }

  return {
    bytes: buf.byteLength,
    pcmBytes: dataSize,
    sampleRate,
    channels,
    bitsPerSample,
    durationMs,
    rms: Math.round(rms * 10000) / 10000,
    peak: Math.round(peak * 10000) / 10000,
  };
}

export function ensureWavBuffer(buf: Buffer, contentType = ''): Buffer {
  if (buf.byteLength === 0) {
    throw new Error('Empty audio payload');
  }
  const ct = contentType.toLowerCase();
  if (isWavBuffer(buf)) {
    return buf;
  }
  if (ct.includes('wav')) {
    throw new Error('Audio declared as audio/wav but missing valid RIFF/WAVE header');
  }
  return pcm16ToWav(buf, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS);
}
