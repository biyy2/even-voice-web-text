import { encodePcm16ToWav } from './shared.js';

export type AudioUploadFormat = 'auto' | 'wav';

export interface OpusPacket {
  data: Uint8Array;
  durationSamples48k?: number;
}

export interface MuxOggOpusOptions {
  inputSampleRate?: number;
  channels?: number;
  preSkip?: number;
  totalInputSamples?: number;
  serial?: number;
}

export interface WebCodecsEncodedChunkLike {
  byteLength: number;
  copyTo(destination: BufferSource): void;
  duration?: number | null;
}

export interface WebCodecsChunkMetadataLike {
  decoderConfig?: {
    description?: BufferSource | null;
  } | null;
}

export interface WebCodecsAudioEncoderLike {
  configure(config: Record<string, unknown>): void;
  encode(data: unknown): void;
  flush(): Promise<void>;
  close(): void;
}

export interface WebCodecsAudioEncoderConstructorLike {
  isConfigSupported(config: Record<string, unknown>): Promise<{ supported?: boolean }>;
  new (init: {
    output: (chunk: WebCodecsEncodedChunkLike, metadata?: WebCodecsChunkMetadataLike) => void;
    error: (err: unknown) => void;
  }): WebCodecsAudioEncoderLike;
}

export interface WebCodecsAudioDataLike {
  close(): void;
}

export interface WebCodecsAudioDataConstructorLike {
  new (init: {
    format: 's16' | 'f32';
    sampleRate: number;
    numberOfFrames: number;
    numberOfChannels: number;
    timestamp: number;
    data: ArrayBufferView;
  }): WebCodecsAudioDataLike;
}

export interface WebCodecsLike {
  AudioEncoder?: WebCodecsAudioEncoderConstructorLike;
  AudioData?: WebCodecsAudioDataConstructorLike;
}

export interface EncodeOpusOptions {
  sampleRate?: number;
  channels?: number;
  bitrate?: number;
  webCodecs?: WebCodecsLike;
}

export interface PreparedVoiceAudio {
  body: ArrayBuffer;
  contentType: string;
  format: 'opus' | 'wav';
  requestedFormat: AudioUploadFormat;
  fallback: boolean;
  encodeMs: number;
  uploadedBytes: number;
  pcmBytes: number;
}

const DEFAULT_SAMPLE_RATE = 16000;
const DEFAULT_CHANNELS = 1;
const DEFAULT_OPUS_BITRATE = 20000;
const DEFAULT_OPUS_PRE_SKIP = 312;
const OPUS_SAMPLE_RATE = 48000;
const MAX_PACKETS_PER_OGG_PAGE = 20;
const MAX_OGG_LACING_SEGMENTS = 255;

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let j = 0; j < 8; j += 1) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

export function oggCrc32(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]!) & 0xff]!) >>> 0;
  }
  return crc >>> 0;
}

/**
 * Computes the duration (in 48 kHz samples) of an Opus packet from its RFC 6716 TOC byte.
 */
export function computeOpusPacketSamples48k(packet: Uint8Array): number {
  if (packet.byteLength === 0) return 960;
  const toc = packet[0]!;
  const config = toc >>> 3;
  const code = toc & 0x03;

  let frameSamples48k: number;
  if (config <= 11) {
    // SILK-only: 10, 20, 40, 60 ms
    const mod = config % 4;
    frameSamples48k = mod === 0 ? 480 : mod === 1 ? 960 : mod === 2 ? 1920 : 2880;
  } else if (config <= 15) {
    // Hybrid: 10, 20 ms
    frameSamples48k = config % 2 === 0 ? 480 : 960;
  } else {
    // CELT-only: 2.5, 5, 10, 20 ms
    const mod = config % 4;
    frameSamples48k = mod === 0 ? 120 : mod === 1 ? 240 : mod === 2 ? 480 : 960;
  }

  let frameCount: number;
  if (code === 0) {
    frameCount = 1;
  } else if (code === 1 || code === 2) {
    frameCount = 2;
  } else {
    frameCount = packet.byteLength >= 2 ? packet[1]! & 0x3f : 1;
    if (frameCount <= 0) frameCount = 1;
  }
  return frameSamples48k * frameCount;
}

function buildOggPage(params: {
  packets: readonly Uint8Array[];
  headerType: number;
  granulePos: bigint;
  serial: number;
  pageSeq: number;
}): Uint8Array {
  const segments: number[] = [];
  let bodyLen = 0;
  for (const pkt of params.packets) {
    bodyLen += pkt.byteLength;
    let rem = pkt.byteLength;
    while (rem >= 255) {
      segments.push(255);
      rem -= 255;
    }
    segments.push(rem);
  }
  if (segments.length > MAX_OGG_LACING_SEGMENTS) {
    throw new Error(`Ogg page exceeded max lacing segments (${segments.length})`);
  }

  const headerLen = 27 + segments.length;
  const page = new Uint8Array(headerLen + bodyLen);
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);

  // Capture pattern "OggS"
  page[0] = 0x4f;
  page[1] = 0x67;
  page[2] = 0x67;
  page[3] = 0x53;
  // Version 0
  page[4] = 0x00;
  // Header type flags (0x02 = BOS, 0x04 = EOS)
  page[5] = params.headerType & 0xff;
  // Granule position (uint64 LE)
  const gLow = Number(params.granulePos & 0xffffffffn);
  const gHigh = Number((params.granulePos >> 32n) & 0xffffffffn);
  view.setUint32(6, gLow, true);
  view.setUint32(10, gHigh, true);
  // Bitstream serial number, page sequence number, CRC placeholder
  view.setUint32(14, params.serial >>> 0, true);
  view.setUint32(18, params.pageSeq >>> 0, true);
  view.setUint32(22, 0, true);
  // Page segments
  page[26] = segments.length;
  for (let i = 0; i < segments.length; i += 1) {
    page[27 + i] = segments[i]!;
  }

  let offset = headerLen;
  for (const pkt of params.packets) {
    page.set(pkt, offset);
    offset += pkt.byteLength;
  }

  const crc = oggCrc32(page);
  view.setUint32(22, crc, true);
  return page;
}

function buildOpusHead(channels: number, preSkip: number, inputSampleRate: number): Uint8Array {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const magic = 'OpusHead';
  for (let i = 0; i < magic.length; i += 1) {
    head[i] = magic.charCodeAt(i);
  }
  head[8] = 1; // Version
  head[9] = Math.max(1, Math.min(255, channels));
  view.setUint16(10, Math.max(0, Math.min(0xffff, Math.round(preSkip))), true);
  view.setUint32(12, Math.max(0, Math.round(inputSampleRate)), true);
  view.setInt16(16, 0, true); // Output gain (0 dB)
  head[18] = 0; // Channel mapping family 0 (mono/stereo)
  return head;
}

function buildOpusTags(vendor = 'evwt'): Uint8Array {
  const enc = new TextEncoder();
  const vendorBytes = enc.encode(vendor);
  const tags = new Uint8Array(8 + 4 + vendorBytes.byteLength + 4);
  const view = new DataView(tags.buffer, tags.byteOffset, tags.byteLength);
  const magic = 'OpusTags';
  for (let i = 0; i < magic.length; i += 1) {
    tags[i] = magic.charCodeAt(i);
  }
  view.setUint32(8, vendorBytes.byteLength, true);
  tags.set(vendorBytes, 12);
  view.setUint32(12 + vendorBytes.byteLength, 0, true); // 0 user comments
  return tags;
}

function concatUint8Arrays(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function countLacingSegments(packetLen: number): number {
  return Math.floor(packetLen / 255) + 1;
}

/**
 * Muxes raw Opus packets into an RFC 7845 compliant Ogg Opus byte stream.
 */
export function muxOggOpus(
  packets: readonly OpusPacket[],
  opts: MuxOggOpusOptions = {},
): Uint8Array {
  const inputSampleRate = opts.inputSampleRate ?? DEFAULT_SAMPLE_RATE;
  const channels = opts.channels ?? DEFAULT_CHANNELS;
  const preSkip = opts.preSkip ?? DEFAULT_OPUS_PRE_SKIP;
  const serial = opts.serial ?? 0x45565754; // "EVWT"

  const pages: Uint8Array[] = [];
  let pageSeq = 0;

  pages.push(
    buildOggPage({
      packets: [buildOpusHead(channels, preSkip, inputSampleRate)],
      headerType: 0x02, // BOS
      granulePos: 0n,
      serial,
      pageSeq: pageSeq++,
    }),
  );

  pages.push(
    buildOggPage({
      packets: [buildOpusTags('evwt')],
      headerType: 0x00,
      granulePos: 0n,
      serial,
      pageSeq: pageSeq++,
    }),
  );

  let granule = 0n;
  const maxGranule =
    typeof opts.totalInputSamples === 'number' &&
    Number.isFinite(opts.totalInputSamples) &&
    opts.totalInputSamples >= 0 &&
    inputSampleRate > 0
      ? BigInt(Math.max(0, Math.round(preSkip))) +
        BigInt(Math.round((opts.totalInputSamples * OPUS_SAMPLE_RATE) / inputSampleRate))
      : null;

  if (packets.length === 0) {
    pages.push(
      buildOggPage({
        packets: [],
        headerType: 0x04, // EOS
        granulePos: 0n,
        serial,
        pageSeq: pageSeq++,
      }),
    );
    return concatUint8Arrays(pages);
  }

  let batch: Uint8Array[] = [];
  let batchSegments = 0;

  const flushBatch = (isLast: boolean) => {
    if (batch.length === 0 && !isLast) return;
    let pageGranule = granule;
    if (isLast && maxGranule !== null && maxGranule <= pageGranule) {
      pageGranule = maxGranule;
    }
    pages.push(
      buildOggPage({
        packets: batch,
        headerType: isLast ? 0x04 : 0x00,
        granulePos: pageGranule,
        serial,
        pageSeq: pageSeq++,
      }),
    );
    batch = [];
    batchSegments = 0;
  };

  for (let i = 0; i < packets.length; i += 1) {
    const pkt = packets[i]!;
    const segs = countLacingSegments(pkt.data.byteLength);
    if (segs > MAX_OGG_LACING_SEGMENTS) {
      throw new Error(`Opus packet too large for single Ogg page (${pkt.data.byteLength} bytes)`);
    }
    if (
      batch.length > 0 &&
      (batch.length >= MAX_PACKETS_PER_OGG_PAGE || batchSegments + segs > MAX_OGG_LACING_SEGMENTS)
    ) {
      flushBatch(false);
    }
    const dur48k =
      typeof pkt.durationSamples48k === 'number' && Number.isFinite(pkt.durationSamples48k) && pkt.durationSamples48k > 0
        ? Math.round(pkt.durationSamples48k)
        : computeOpusPacketSamples48k(pkt.data);
    granule += BigInt(dur48k);
    batch.push(pkt.data);
    batchSegments += segs;
  }

  flushBatch(true);
  return concatUint8Arrays(pages);
}

function bufferSourceToBytes(src: BufferSource): Uint8Array {
  if (src instanceof ArrayBuffer) {
    return new Uint8Array(src);
  }
  return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
}

function extractPreSkipFromDescription(desc: BufferSource | null | undefined): number | null {
  if (!desc) return null;
  const bytes = bufferSourceToBytes(desc);
  if (bytes.byteLength < 12) return null;
  const isOpusHead =
    bytes[0] === 0x4f && // O
    bytes[1] === 0x70 && // p
    bytes[2] === 0x75 && // u
    bytes[3] === 0x73 && // s
    bytes[4] === 0x48 && // H
    bytes[5] === 0x65 && // e
    bytes[6] === 0x61 && // a
    bytes[7] === 0x64; // d
  if (!isOpusHead) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint16(10, true);
}

function pcm16BytesToInt16Array(pcm: Uint8Array, channels: number): Int16Array {
  const bytesPerFrame = Math.max(1, channels) * 2;
  const alignedLen = pcm.byteLength - (pcm.byteLength % bytesPerFrame);
  const sampleCount = alignedLen / 2;
  const out = new Int16Array(sampleCount);
  const view = new DataView(pcm.buffer, pcm.byteOffset, alignedLen);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

function upsampleInt16Mono(samples: Int16Array, srcRate: number, dstRate: number): Int16Array {
  if (srcRate === dstRate || samples.length === 0) return samples;
  const outLen = Math.round((samples.length * dstRate) / srcRate);
  const out = new Int16Array(outLen);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[Math.min(idx, samples.length - 1)]!;
    const s1 = samples[Math.min(idx + 1, samples.length - 1)]!;
    const val = Math.round(s0 + (s1 - s0) * frac);
    out[i] = Math.max(-32768, Math.min(32767, val));
  }
  return out;
}

function int16ToFloat32(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = samples[i]! / 32768;
  }
  return out;
}

function isOggMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 28 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  );
}

function resolveWebCodecs(override?: WebCodecsLike): WebCodecsLike {
  if (override) return override;
  const g = globalThis as unknown as WebCodecsLike;
  return {
    AudioEncoder: g.AudioEncoder,
    AudioData: g.AudioData,
  };
}

export function canEncodeOpusSync(override?: WebCodecsLike): boolean {
  const { AudioEncoder: AudioEncoderCtor, AudioData: AudioDataCtor } = resolveWebCodecs(override);
  return (
    typeof AudioEncoderCtor === 'function' &&
    typeof AudioDataCtor === 'function' &&
    typeof AudioEncoderCtor.isConfigSupported === 'function'
  );
}

/**
 * Encodes 16-bit signed LE PCM audio to an Ogg Opus container using WebCodecs AudioEncoder.
 * Returns null if WebCodecs Opus is unavailable or encoding fails for any reason.
 */
export async function encodePcm16ToOggOpus(
  pcm: Uint8Array,
  opts: EncodeOpusOptions = {},
): Promise<Uint8Array | null> {
  if (!pcm || pcm.byteLength < 2) return null;
  const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const channels = opts.channels ?? DEFAULT_CHANNELS;
  const bitrate = opts.bitrate ?? DEFAULT_OPUS_BITRATE;

  const { AudioEncoder: AudioEncoderCtor, AudioData: AudioDataCtor } = resolveWebCodecs(opts.webCodecs);
  if (typeof AudioEncoderCtor !== 'function' || typeof AudioDataCtor !== 'function') {
    return null;
  }
  if (typeof AudioEncoderCtor.isConfigSupported !== 'function') {
    return null;
  }

  const candidateConfigs: Array<{ config: Record<string, unknown>; targetRate: number }> = [
    {
      config: {
        codec: 'opus',
        sampleRate,
        numberOfChannels: channels,
        bitrate,
        opus: { frameDuration: 20000 },
      },
      targetRate: sampleRate,
    },
    {
      config: {
        codec: 'opus',
        sampleRate,
        numberOfChannels: channels,
        bitrate,
      },
      targetRate: sampleRate,
    },
  ];
  if (sampleRate !== OPUS_SAMPLE_RATE) {
    candidateConfigs.push({
      config: {
        codec: 'opus',
        sampleRate: OPUS_SAMPLE_RATE,
        numberOfChannels: channels,
        bitrate,
        opus: { frameDuration: 20000 },
      },
      targetRate: OPUS_SAMPLE_RATE,
    });
    candidateConfigs.push({
      config: {
        codec: 'opus',
        sampleRate: OPUS_SAMPLE_RATE,
        numberOfChannels: channels,
        bitrate,
      },
      targetRate: OPUS_SAMPLE_RATE,
    });
  }

  let selected: { config: Record<string, unknown>; targetRate: number } | null = null;
  for (const cand of candidateConfigs) {
    try {
      const support = await AudioEncoderCtor.isConfigSupported(cand.config);
      if (support && support.supported === true) {
        selected = cand;
        break;
      }
    } catch {
      // Try next config
    }
  }
  if (!selected) return null;

  let encoder: WebCodecsAudioEncoderLike | null = null;
  let audioData: WebCodecsAudioDataLike | null = null;
  let encodeError: unknown = null;
  let preSkip = DEFAULT_OPUS_PRE_SKIP;
  const packets: OpusPacket[] = [];

  try {
    const rawInt16 = pcm16BytesToInt16Array(pcm, channels);
    const totalInputSamples = Math.floor(rawInt16.length / channels);
    if (totalInputSamples <= 0) return null;

    const encInt16 =
      selected.targetRate !== sampleRate && channels === 1
        ? upsampleInt16Mono(rawInt16, sampleRate, selected.targetRate)
        : rawInt16;
    const encFrames = Math.floor(encInt16.length / channels);

    encoder = new AudioEncoderCtor({
      output: (chunk, metadata) => {
        if (!chunk || chunk.byteLength <= 0) return;
        const parsedPreSkip = extractPreSkipFromDescription(metadata?.decoderConfig?.description);
        if (parsedPreSkip !== null) {
          preSkip = parsedPreSkip;
        }
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        const dur48k =
          typeof chunk.duration === 'number' && Number.isFinite(chunk.duration) && chunk.duration > 0
            ? Math.round((chunk.duration * OPUS_SAMPLE_RATE) / 1_000_000)
            : computeOpusPacketSamples48k(bytes);
        packets.push({ data: bytes, durationSamples48k: dur48k });
      },
      error: (err) => {
        encodeError = err ?? new Error('WebCodecs Opus encode error');
      },
    });

    encoder.configure(selected.config);

    try {
      audioData = new AudioDataCtor({
        format: 's16',
        sampleRate: selected.targetRate,
        numberOfFrames: encFrames,
        numberOfChannels: channels,
        timestamp: 0,
        data: encInt16,
      });
    } catch {
      const f32 = int16ToFloat32(encInt16);
      audioData = new AudioDataCtor({
        format: 'f32',
        sampleRate: selected.targetRate,
        numberOfFrames: encFrames,
        numberOfChannels: channels,
        timestamp: 0,
        data: f32,
      });
    }

    encoder.encode(audioData);
    await encoder.flush();

    if (encodeError !== null || packets.length === 0) {
      return null;
    }

    const ogg = muxOggOpus(packets, {
      inputSampleRate: sampleRate,
      channels,
      preSkip,
      totalInputSamples,
    });
    if (!isOggMagic(ogg)) {
      return null;
    }
    return ogg;
  } catch {
    return null;
  } finally {
    try {
      audioData?.close();
    } catch {
      // ignore
    }
    try {
      encoder?.close();
    } catch {
      // ignore
    }
  }
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

export async function prepareVoiceUploadAudio(
  pcm: Uint8Array,
  requestedFormat: AudioUploadFormat,
  opts: {
    sampleRate?: number;
    channels?: number;
    bitrate?: number;
    now?: () => number;
    webCodecs?: WebCodecsLike;
  } = {},
): Promise<PreparedVoiceAudio> {
  const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const channels = opts.channels ?? DEFAULT_CHANNELS;
  const now = opts.now ?? (() => Date.now());
  const startAt = now();

  if (requestedFormat === 'auto') {
    const ogg = await encodePcm16ToOggOpus(pcm, {
      sampleRate,
      channels,
      bitrate: opts.bitrate ?? DEFAULT_OPUS_BITRATE,
      webCodecs: opts.webCodecs,
    });
    if (ogg && ogg.byteLength > 0) {
      return {
        body: copyToArrayBuffer(ogg),
        contentType: 'audio/ogg; codecs=opus',
        format: 'opus',
        requestedFormat,
        fallback: false,
        encodeMs: Math.max(0, now() - startAt),
        uploadedBytes: ogg.byteLength,
        pcmBytes: pcm.byteLength,
      };
    }
    const wav = encodePcm16ToWav(pcm, sampleRate, channels);
    return {
      body: wav,
      contentType: 'audio/wav',
      format: 'wav',
      requestedFormat,
      fallback: true,
      encodeMs: Math.max(0, now() - startAt),
      uploadedBytes: wav.byteLength,
      pcmBytes: pcm.byteLength,
    };
  }

  const wav = encodePcm16ToWav(pcm, sampleRate, channels);
  return {
    body: wav,
    contentType: 'audio/wav',
    format: 'wav',
    requestedFormat,
    fallback: false,
    encodeMs: Math.max(0, now() - startAt),
    uploadedBytes: wav.byteLength,
    pcmBytes: pcm.byteLength,
  };
}
