import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createBridgeServer, formatSpeakerLogLine, formatTimingLogLine } from '../src/server.js';
import { pcm16ToWav } from '../src/wav.js';

const TEST_PAIRING_TOKEN = 'dummy-speaker-log-test-token-012345';
const TEST_FAKE_GEMINI_KEY = 'TEST_FAKE_SPEAKER_GEMINI_KEY_12345';

interface LogRecord {
  level: string;
  msg: string;
}

function makeTestWav(): Buffer {
  const pcm = Buffer.alloc(3200);
  return pcm16ToWav(pcm, 16000, 1);
}

describe('formatSpeakerLogLine', () => {
  it('formats structured speaker diagnostics and annotates zero-self cases', () => {
    assert.equal(
      formatSpeakerLogLine('self:12,other:3,unknown:1;dir:0=10,null=6'),
      '[speaker] self=12 other=3 unknown=1 dir={0:10, null:6}',
    );
    assert.equal(
      formatSpeakerLogLine('self:0,other:5,unknown:2;dir:1=5,null=2', { reason: 'zero_self_frames' }),
      '[speaker] self=0 other=5 unknown=2 dir={1:5, null:2} (0 self frames)',
    );
    assert.equal(
      formatSpeakerLogLine('self:0,other:0,unknown:0;dir:none'),
      '[speaker] self=0 other=0 unknown=0 dir={} (0 self frames)',
    );
    assert.equal(
      formatSpeakerLogLine('self:24,other:140,unknown:0;dir:0=24,1=140;mode:unfiltered'),
      '[speaker] self=24 other=140 unknown=0 dir={0:24, 1:140} mode=unfiltered',
    );
    assert.equal(
      formatSpeakerLogLine('self:3,other:1,unknown:1;dir:0=3,1=1,null=1;mode:filtered'),
      '[speaker] self=3 other=1 unknown=1 dir={0:3, 1:1, null:1} mode=filtered',
    );
    assert.equal(
      formatSpeakerLogLine('self:0,other:1,unknown:0;dir:1=1;mode:unfiltered', { reason: 'short_audio' }),
      '[speaker] self=0 other=1 unknown=0 dir={1:1} mode=unfiltered (short audio, skipped STT)',
    );
  });

  it('formats timing logs safely as a single sanitized line', () => {
    assert.equal(
      formatTimingLogLine('rec=8200 stop_to_upload=15 upload=400 resp_to_display=30 confirm_wait=3100'),
      '[timing] rec=8200 stop_to_upload=15 upload=400 resp_to_display=30 confirm_wait=3100',
    );
    const injected = 'rec=100\r\nFAKE_TIMING\t' + 'x'.repeat(400);
    const line = formatTimingLogLine(injected);
    assert.ok(line !== null);
    assert.ok(line.startsWith('[timing] '));
    assert.ok(!line.includes('\n'));
    assert.ok(!line.includes('\r'));
    assert.ok(line.length <= '[timing] '.length + 256);
    assert.equal(formatTimingLogLine('   \r\n\t  '), null);
  });

  it('sanitizes newlines/control characters and bounds length', () => {
    const injected = 'self:1\r\n[FAKE] injected\tvalue ' + 'x'.repeat(400);
    const line = formatSpeakerLogLine(injected);
    assert.ok(line !== null);
    assert.ok(!line.includes('\n'));
    assert.ok(!line.includes('\r'));
    assert.ok(line.startsWith('[speaker] '));
    assert.ok(line.length <= '[speaker] '.length + 256);
  });
});

describe('bridge speaker diagnostic logging endpoints', () => {
  it('logs speaker summary on /api/voice-prompt and handles authenticated /api/client-log without calling STT', async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-speaker-log-'));
    const dataDir = path.join(tmpDir, 'data');
    const logs: LogRecord[] = [];
    let sttCalls = 0;

    const sttFetch: typeof fetch = async () => {
      sttCalls += 1;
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
    });

    const logger = createLogger((line) => {
      try {
        const parsed = JSON.parse(line) as LogRecord;
        logs.push(parsed);
      } catch {
        // ignore non-JSON
      }
    });

    const handle = await createBridgeServer(cfg, logger, { sttFetch });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const authHeaders = { Authorization: `Bearer ${TEST_PAIRING_TOKEN}` };

    try {
      // 1. /api/voice-prompt with spk query param including mode logs formatted [speaker] line
      const vpRes = await fetch(
        `${baseUrl}/api/voice-prompt?spk=${encodeURIComponent('self:24,other:140,unknown:0;dir:0=24,1=140;mode:unfiltered')}`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'audio/wav' },
          body: new Uint8Array(makeTestWav()),
        },
      );
      assert.equal(vpRes.status, 400); // empty transcript in mock STT
      assert.equal(sttCalls, 1);
      const vpSpeakerLog = logs.find(
        (l) =>
          l.level === 'info' &&
          l.msg === '[speaker] self=24 other=140 unknown=0 dir={0:24, 1:140} mode=unfiltered',
      );
      assert.ok(vpSpeakerLog, `expected formatted speaker log, got: ${JSON.stringify(logs)}`);

      // 2. /api/client-log requires Bearer auth
      const unauthRes = await fetch(`${baseUrl}/api/client-log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: 'speaker', spk: 'self:0,other:1,unknown:0;dir:1=1' }),
      });
      assert.equal(unauthRes.status, 401);
      assert.equal(sttCalls, 1);

      // 3. /api/client-log logs zero-self summary without calling STT
      const zeroRes = await fetch(`${baseUrl}/api/client-log`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag: 'speaker',
          spk: 'self:0,other:5,unknown:2;dir:1=5,null=2',
          reason: 'zero_self_frames',
        }),
      });
      assert.equal(zeroRes.status, 200);
      assert.equal(sttCalls, 1, 'client-log must never invoke STT');
      const zeroLog = logs.find(
        (l) =>
          l.level === 'info' &&
          l.msg === '[speaker] self=0 other=5 unknown=2 dir={1:5, null:2} (0 self frames)',
      );
      assert.ok(zeroLog, `expected zero-self speaker log, got: ${JSON.stringify(logs)}`);

      // 4. /api/client-log sanitizes newlines and bounds length
      const injectRes = await fetch(`${baseUrl}/api/client-log`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag: 'speaker',
          spk: 'self:1\r\nFAKE_LOG_LINE\n' + 'a'.repeat(400),
        }),
      });
      assert.equal(injectRes.status, 200);
      const injectLog = logs.find((l) => l.level === 'info' && l.msg.includes('FAKE_LOG_LINE'));
      assert.ok(injectLog);
      assert.ok(!injectLog.msg.includes('\n'));
      assert.ok(!injectLog.msg.includes('\r'));
      assert.ok(injectLog.msg.length <= '[speaker] '.length + 256);

      // 5. /api/client-log logs [timing] payload as one sanitized line without calling STT
      const timingRes = await fetch(`${baseUrl}/api/client-log`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag: 'timing',
          message: 'rec=8200 stop_to_upload=15 upload=400 resp_to_display=30 confirm_wait=3100',
        }),
      });
      assert.equal(timingRes.status, 200);
      assert.equal(sttCalls, 1);
      const timingLog = logs.find(
        (l) =>
          l.level === 'info' &&
          l.msg === '[timing] rec=8200 stop_to_upload=15 upload=400 resp_to_display=30 confirm_wait=3100',
      );
      assert.ok(timingLog, `expected [timing] log line, got: ${JSON.stringify(logs)}`);

      const timingInjectRes = await fetch(`${baseUrl}/api/client-log`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag: 'timing',
          message: 'rec=10\r\nBAD_LINE\n' + 'z'.repeat(400),
        }),
      });
      assert.equal(timingInjectRes.status, 200);
      const timingInjectLog = logs.find((l) => l.level === 'info' && l.msg.startsWith('[timing] rec=10'));
      assert.ok(timingInjectLog);
      assert.ok(!timingInjectLog.msg.includes('\n'));
      assert.ok(!timingInjectLog.msg.includes('\r'));
      assert.ok(timingInjectLog.msg.length <= '[timing] '.length + 256);
    } finally {
      await handle.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
