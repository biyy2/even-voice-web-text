import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'patchright';
import { AudioDecodeError, decodeUploadedAudioToWav } from '../src/audio-decode.js';
import { loadConfig } from '../src/config.js';
import { DISPOSE_SNAPSHOT_FN, POLL_REPLY_FN, TAKE_SNAPSHOT_FN } from '../src/dom-hook.js';
import { createLogger } from '../src/logger.js';
import { processQuietVoiceWav } from '../src/quiet-voice.js';
import { createBridgeServer } from '../src/server.js';
import { analyzeWavPcm, pcm16ToWav } from '../src/wav.js';

async function launchHeadlessBrowser(): Promise<Browser> {
  const channels: Array<string | undefined> = ['chrome', 'msedge', undefined];
  let lastErr: unknown = null;
  for (const channel of channels) {
    try {
      return await chromium.launch({ headless: true, channel });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to launch headless browser: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function encodeSampleOpusInBrowser(browser: Browser, durationSec = 2.0, sampleRate = 16000): Promise<{
  ogg: Buffer;
  pcmBytes: number;
  wavBytes: number;
}> {
  const page = await browser.newPage();
  try {
    // WebCodecs requires a secure context (http://127.0.0.1 qualifies; about:blank does not).
    await page.route('http://127.0.0.1/__evwt_opus_encode__', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
    );
    await page.goto('http://127.0.0.1/__evwt_opus_encode__');
    const res = await page.evaluate(
      async ({ dur, sr }) => {
        const frameCount = Math.round(dur * sr);
        const pcm = new Int16Array(frameCount);
        for (let i = 0; i < frameCount; i += 1) {
          const t = i / sr;
          const env = 0.5 + 0.45 * Math.sin(2 * Math.PI * 3.2 * t);
          const sig = 0.4 * Math.sin(2 * Math.PI * 220 * t) + 0.25 * Math.sin(2 * Math.PI * 440 * t);
          pcm[i] = Math.round(sig * env * 32767);
        }

        const sup = await AudioEncoder.isConfigSupported({
          codec: 'opus',
          sampleRate: sr,
          numberOfChannels: 1,
          bitrate: 20000,
        });
        const encSr = sup.supported ? sr : 48000;
        let encPcm = pcm;
        if (encSr !== sr) {
          const outLen = Math.round((pcm.length * encSr) / sr);
          encPcm = new Int16Array(outLen);
          const ratio = sr / encSr;
          for (let i = 0; i < outLen; i += 1) {
            const pos = i * ratio;
            const idx = Math.floor(pos);
            const frac = pos - idx;
            const s0 = pcm[Math.min(idx, pcm.length - 1)]!;
            const s1 = pcm[Math.min(idx + 1, pcm.length - 1)]!;
            encPcm[i] = Math.round(s0 + (s1 - s0) * frac);
          }
        }

        const packets: Array<{ data: Uint8Array; dur48k: number }> = [];
        let preSkip = 312;
        const encoder = new AudioEncoder({
          output(chunk, meta) {
            if (meta?.decoderConfig?.description) {
              const desc = meta.decoderConfig.description;
              const bytes = ArrayBuffer.isView(desc)
                ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength)
                : new Uint8Array(desc);
              if (bytes.byteLength >= 12) {
                preSkip = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(10, true);
              }
            }
            const buf = new Uint8Array(chunk.byteLength);
            chunk.copyTo(buf);
            packets.push({
              data: buf,
              dur48k: chunk.duration ? Math.round((chunk.duration * 48000) / 1_000_000) : 960,
            });
          },
          error(e) {
            throw e;
          },
        });
        encoder.configure({ codec: 'opus', sampleRate: encSr, numberOfChannels: 1, bitrate: 20000 });
        const ad = new AudioData({
          format: 's16',
          sampleRate: encSr,
          numberOfFrames: encPcm.length,
          numberOfChannels: 1,
          timestamp: 0,
          data: encPcm,
        });
        encoder.encode(ad);
        await encoder.flush();
        ad.close();
        encoder.close();

        // Minimal Ogg Opus muxer for fixture creation
        const crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i += 1) {
          let r = i << 24;
          for (let j = 0; j < 8; j += 1) r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
          crcTable[i] = r >>> 0;
        }
        const crc32 = (b: Uint8Array) => {
          let c = 0;
          for (let i = 0; i < b.byteLength; i += 1) c = (((c << 8) >>> 0) ^ crcTable[((c >>> 24) ^ b[i]!) & 0xff]!) >>> 0;
          return c >>> 0;
        };
        const makePage = (pkts: Uint8Array[], flags: number, granule: bigint, seq: number) => {
          const segs: number[] = [];
          let bodyLen = 0;
          for (const p of pkts) {
            bodyLen += p.byteLength;
            let rem = p.byteLength;
            while (rem >= 255) { segs.push(255); rem -= 255; }
            segs.push(rem);
          }
          const page = new Uint8Array(27 + segs.length + bodyLen);
          const v = new DataView(page.buffer);
          page.set([0x4f, 0x67, 0x67, 0x53, 0, flags], 0);
          v.setUint32(6, Number(granule & 0xffffffffn), true);
          v.setUint32(10, Number((granule >> 32n) & 0xffffffffn), true);
          v.setUint32(14, 0x45565754, true);
          v.setUint32(18, seq, true);
          page[26] = segs.length;
          for (let i = 0; i < segs.length; i += 1) page[27 + i] = segs[i]!;
          let off = 27 + segs.length;
          for (const p of pkts) { page.set(p, off); off += p.byteLength; }
          v.setUint32(22, crc32(page), true);
          return page;
        };
        const head = new Uint8Array(19);
        for (let i = 0; i < 8; i += 1) head[i] = 'OpusHead'.charCodeAt(i);
        head[8] = 1; head[9] = 1;
        new DataView(head.buffer).setUint16(10, preSkip, true);
        new DataView(head.buffer).setUint32(12, sr, true);
        const tags = new Uint8Array(16);
        for (let i = 0; i < 8; i += 1) tags[i] = 'OpusTags'.charCodeAt(i);
        const pages: Uint8Array[] = [makePage([head], 0x02, 0n, 0), makePage([tags], 0x00, 0n, 1)];
        let seq = 2;
        let gran = 0n;
        const maxGran = BigInt(preSkip) + BigInt(Math.round((frameCount * 48000) / sr));
        let batch: Uint8Array[] = [];
        for (const p of packets) {
          batch.push(p.data);
          gran += BigInt(p.dur48k);
          if (batch.length >= 20) {
            pages.push(makePage(batch, 0x00, gran, seq++));
            batch = [];
          }
        }
        pages.push(makePage(batch, 0x04, gran > maxGran ? maxGran : gran, seq++));
        const total = pages.reduce((acc, p) => acc + p.byteLength, 0);
        const out = new Uint8Array(total);
        let off = 0;
        for (const p of pages) { out.set(p, off); off += p.byteLength; }
        return { bytes: Array.from(out), pcmBytes: pcm.byteLength };
      },
      { dur: durationSec, sr: sampleRate },
    );
    return { ogg: Buffer.from(res.bytes), pcmBytes: res.pcmBytes, wavBytes: res.pcmBytes + 44 };
  } finally {
    await page.close();
  }
}

describe('v0.2.9 generic reply source selection and compressed audio upload', () => {
  let browser: Browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    await browser?.close();
  });

  it('ignores live-region timestamp announcements when specific response selectors are configured and converts tables', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><head><style>
        div, table, td, th, button { display: block; }
        button { width: 40px; height: 24px; }
      </style></head><body>
        <main id="thread">
          <div class="turn" id="t1">
            <div class="user-msg">Earlier question</div>
            <div class="reply-bubble">Earlier answer</div>
            <div class="actions"><button type="button" class="done-btn">OK</button></div>
          </div>
        </main>
      </body></html>`);

      const responseSelectors = ['.reply-bubble', '[aria-live="polite"]'];
      const ignoreSelectors = ['button', '.timestamp', '.actions', '.user-msg'];
      const completionSelectors = ['.done-btn'];

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors,
        ignoreSelectors,
        useShadow: true,
        completionSelectors,
        waitingSelectors: ['.spinner'],
        streamingSelectors: ['.spinner'],
      });

      const pollArgs = {
        responseSelectors,
        streamingSelectors: ['.spinner'],
        ignoreSelectors,
        useShadow: true,
        snapshot,
        promptText: 'New question',
        progressPatterns: [],
        completionSelectors,
        waitingSelectors: ['.spinner'],
      };

      // Step 1: only a live-region timestamp/counter appears — must NOT be locked as reply
      await page.evaluate(() => {
        const thread = document.getElementById('thread')!;
        const live = document.createElement('div');
        live.id = 'live-t2';
        live.setAttribute('aria-live', 'polite');
        live.innerHTML = '<div class="timestamp">Today 11:10</div><span>1/1</span>';
        thread.appendChild(live);
      });

      const whileOnlyLive = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(whileOnlyLive.text, '');
      assert.equal(whileOnlyLive.source, 'none');

      // Step 2: real reply bubble with table appears inside the live-region turn
      await page.evaluate(() => {
        const live = document.getElementById('live-t2')!;
        const bubble = document.createElement('div');
        bubble.className = 'reply-bubble';
        bubble.innerHTML = '<p>Summary answer:</p><table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>Status</td><td>OK</td></tr></tbody></table>';
        const actions = document.createElement('div');
        actions.className = 'actions';
        actions.innerHTML = '<button type="button" class="done-btn">OK</button>';
        live.appendChild(bubble);
        live.appendChild(actions);
      });

      const afterBubble = await page.evaluate(POLL_REPLY_FN, pollArgs);
      assert.equal(afterBubble.source, '.reply-bubble');
      assert.equal(afterBubble.isGenericSource, false);
      assert.ok(afterBubble.text.includes('Summary answer:'));
      assert.ok(afterBubble.text.includes('Key | Value'));
      assert.ok(afterBubble.text.includes('Status | OK'));
      assert.ok(!afterBubble.text.includes('11:10'));
      assert.equal(afterBubble.completionDetected, true);

      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });
    } finally {
      await page.close();
    }
  });

  it('keeps all-generic profiles working against [aria-live="polite"]', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <main><div id="log" aria-live="polite"><p>Old reply</p></div></main>
      </body></html>`);

      const snapshot = await page.evaluate(TAKE_SNAPSHOT_FN, {
        responseSelectors: ['[aria-live="polite"]', 'main'],
        ignoreSelectors: ['button'],
        useShadow: true,
        completionSelectors: [],
        waitingSelectors: [],
        streamingSelectors: [],
      });

      await page.evaluate(() => {
        const p = document.createElement('p');
        p.textContent = 'Generic live reply content';
        document.getElementById('log')!.appendChild(p);
      });

      const polled = await page.evaluate(POLL_REPLY_FN, {
        responseSelectors: ['[aria-live="polite"]', 'main'],
        streamingSelectors: [],
        ignoreSelectors: ['button'],
        useShadow: true,
        snapshot,
        promptText: 'Q',
        progressPatterns: [],
        completionSelectors: [],
        waitingSelectors: [],
      });
      await page.evaluate(DISPOSE_SNAPSHOT_FN, { snapshotId: snapshot.snapshotId });

      assert.equal(polled.source, '[aria-live="polite"]');
      assert.equal(polled.isGenericSource, true);
      assert.equal(polled.text, 'Generic live reply content');
    } finally {
      await page.close();
    }
  });

  it('decodes Ogg Opus to valid 16kHz mono WAV, preserves WAV uploads, rejects corrupt Ogg, and logs [voice-upload]', async () => {
    const sample = await encodeSampleOpusInBrowser(browser, 2.0, 16000);
    assert.ok(sample.ogg.byteLength > 0 && sample.ogg.byteLength < sample.wavBytes / 3);

    const decoded = await decodeUploadedAudioToWav(sample.ogg, 'audio/ogg; codecs=opus');
    assert.equal(decoded.format, 'opus');
    assert.ok(decoded.decodeMs >= 0);
    const stats = analyzeWavPcm(decoded.wavBuf);
    assert.ok(stats !== null);
    assert.equal(stats.sampleRate, 16000);
    assert.equal(stats.channels, 1);
    assert.equal(stats.bitsPerSample, 16);
    assert.ok(Math.abs(stats.durationMs - 2000) <= 100, `expected ~2000ms, got ${stats.durationMs}`);
    assert.ok(stats.rms > 0.05, `expected non-zero RMS, got ${stats.rms}`);

    // Quiet voice boost runs cleanly on decoded WAV
    const boosted = processQuietVoiceWav(decoded.wavBuf, true);
    assert.equal(boosted.enabled, true);
    assert.equal(boosted.reason, 'boosted');

    // Corrupt Ogg Opus throws AudioDecodeError
    await assert.rejects(
      () => decodeUploadedAudioToWav(Buffer.from('not-ogg-opus-bytes'), 'audio/ogg; codecs=opus'),
      AudioDecodeError,
    );

    // Bridge HTTP integration test with mock STT
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-v029-'));
    const logs: string[] = [];
    const logger = createLogger((line) => logs.push(line));
    const token = 'dummy-v029-test-token-012345';
    const cfg = loadConfig({
      host: '127.0.0.1',
      port: 0,
      pairingToken: token,
      pairingTokenFile: path.join(tmpDir, '.pairing-token'),
      browserMode: 'persistent',
      browserProfileDir: path.join(tmpDir, 'profile'),
      dataDir: path.join(tmpDir, 'data'),
      headless: true,
      browserAutostart: false,
      sttAdapter: 'mock',
      mockSttText: 'decoded ok',
      sttProvider: 'local',
      suppressPairingBanner: true,
      sessionCheckIntervalMin: 0,
    });
    const srv = await createBridgeServer(cfg, logger);
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const authHeaders = { Authorization: `Bearer ${token}` };

    try {
      // 1. Ogg Opus upload with confirm=1 (skips browser send)
      const opusRes = await fetch(`${baseUrl}/api/voice-prompt?confirm=1`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'audio/ogg; codecs=opus',
          'X-Evwt-Audio-Format': 'auto',
          'X-Evwt-Audio-Fallback': '0',
        },
        body: new Uint8Array(sample.ogg),
      });
      assert.equal(opusRes.status, 200);
      const opusJson = (await opusRes.json()) as { transcript: string };
      assert.equal(opusJson.transcript, 'decoded ok');
      const opusLog = logs.find((l) => l.includes('[voice-upload] fmt=opus'));
      assert.ok(opusLog, `expected opus [voice-upload] log, got:\n${logs.join('\n')}`);
      assert.ok(opusLog.includes('requested=auto'));
      assert.ok(opusLog.includes('fallback=false'));
      assert.ok(opusLog.includes(`bytes=${sample.ogg.byteLength}`));
      assert.ok(opusLog.includes('pcm='));
      assert.ok(opusLog.includes('upload_recv='));
      assert.ok(opusLog.includes('decode='));

      // 2. Legacy WAV upload still works
      const wavBuf = pcm16ToWav(Buffer.alloc(3200), 16000, 1);
      const wavRes = await fetch(`${baseUrl}/api/voice-prompt?confirm=1`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'audio/wav' },
        body: new Uint8Array(wavBuf),
      });
      assert.equal(wavRes.status, 200);
      const wavLog = logs.find((l) => l.includes('[voice-upload] fmt=wav'));
      assert.ok(wavLog);
      assert.ok(wavLog.includes('decode=0'));

      // 3. Corrupt Ogg returns HTTP 400
      const badRes = await fetch(`${baseUrl}/api/voice-prompt?confirm=1`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'audio/ogg; codecs=opus',
          'X-Evwt-Audio-Format': 'auto',
          'X-Evwt-Audio-Fallback': '0',
        },
        body: new Uint8Array(Buffer.from('corrupt-ogg')),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
