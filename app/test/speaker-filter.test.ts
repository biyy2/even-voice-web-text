import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AudioInputSource,
  AudioSpeakerRole,
  OsEventTypeList,
  StartUpPageCreateResult,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { BridgeApiClient, type PromptResult } from '../src/api.js';
import { G2HudController } from '../src/hud.js';
import {
  createSpeakerDiagnostics,
  formatSpeakerDiagParam,
  normalizeSpeakerRole,
  recordSpeakerAudioFrame,
  resolveSpeakerFilterMode,
  selectSpeakerFilteredPcm,
} from '../src/shared.js';

function makeFilledPcm(length: number, fillByte: number): Uint8Array {
  const buf = new Uint8Array(length);
  buf.fill(fillByte);
  return buf;
}

function extractWavPcm(wav: ArrayBuffer): Uint8Array {
  assert.ok(wav.byteLength >= 44, 'WAV must include 44-byte header');
  return new Uint8Array(wav, 44);
}

function createHarness(opts: {
  quietVoiceBoost: boolean;
  clientLogImpl?: (payload: { tag?: string; spk?: string; reason?: string; message?: string }) => Promise<{ ok: boolean }>;
  omitClientLog?: boolean;
}) {
  const shownTexts: string[] = [];
  const voiceCalls: Array<{
    wav: ArrayBuffer;
    opts?: {
      lang?: string;
      mode?: string;
      profile?: string;
      sessionId?: string;
      quietVoiceBoost?: boolean;
      quietVoiceStt?: string;
      confirm?: boolean;
      spk?: string;
    };
  }> = [];
  const clientLogs: Array<{ tag?: string; spk?: string; reason?: string; message?: string }> = [];
  let eventHandler: ((ev: EvenHubEvent) => void) | null = null;

  const bridge = {
    createStartUpPageContainer: async () => StartUpPageCreateResult.success,
    rebuildPageContainer: async () => true,
    onEvenHubEvent(cb: (ev: EvenHubEvent) => void) {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    },
    async textContainerUpgrade(payload: { content?: string }) {
      shownTexts.push(payload.content ?? '');
      return true;
    },
    async audioControl() {
      return true;
    },
  } as unknown as EvenAppBridge;

  const apiObj: Record<string, unknown> = {
    hasConfig: () => true,
    voicePrompt: async (
      wav: ArrayBuffer,
      vpOpts?: {
        lang?: string;
        mode?: string;
        profile?: string;
        sessionId?: string;
        quietVoiceBoost?: boolean;
        quietVoiceStt?: string;
        confirm?: boolean;
        spk?: string;
      },
    ): Promise<PromptResult> => {
      voiceCalls.push({ wav, opts: vpOpts });
      return {
        authRequired: false,
        transcript: 'Hello',
        answer: 'World',
        pages: ['World\n1/1'],
        sources: null,
        profile: 'chatgpt',
      };
    },
    getPromptProgress: async () => ({ active: false, requestId: 0, seq: 0, text: '', done: true }),
    getSessions: async () => ({ sessions: [], activeSessionId: null, maxSessions: 4 }),
    getBookmarks: async () => ({ bookmarks: [] }),
  };

  if (!opts.omitClientLog) {
    apiObj.clientLog = async (payload: { tag?: string; spk?: string; reason?: string; message?: string }) => {
      clientLogs.push(payload);
      if (opts.clientLogImpl) return opts.clientLogImpl(payload);
      return { ok: true };
    };
  }

  const hud = new G2HudController(bridge, apiObj as unknown as BridgeApiClient, {
    getSiteLabel: () => 'TestSite',
    isConnected: () => true,
    getPromptMode: () => 'concise',
    getWhisperLang: () => 'ko',
    getQuietVoiceBoost: () => opts.quietVoiceBoost,
  });

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };

  const emit = async (ev: EvenHubEvent) => {
    eventHandler?.(ev);
    await settle();
  };

  return { hud, shownTexts, voiceCalls, clientLogs, emit, settle };
}

describe('speaker role & diagnostics helpers', () => {
  it('normalizes raw speaker roles safely and treats missing/unknown values as unknown', () => {
    assert.equal(normalizeSpeakerRole(AudioSpeakerRole.Self), 'self');
    assert.equal(normalizeSpeakerRole('self'), 'self');
    assert.equal(normalizeSpeakerRole('  SELF '), 'self');
    assert.equal(normalizeSpeakerRole(AudioSpeakerRole.Other), 'other');
    assert.equal(normalizeSpeakerRole(' Other '), 'other');
    assert.equal(normalizeSpeakerRole(AudioSpeakerRole.Unknown), 'unknown');
    assert.equal(normalizeSpeakerRole(''), 'unknown');
    assert.equal(normalizeSpeakerRole(undefined), 'unknown');
    assert.equal(normalizeSpeakerRole(null), 'unknown');
    assert.equal(normalizeSpeakerRole(123), 'unknown');
    assert.equal(normalizeSpeakerRole('bystander'), 'unknown');
  });

  it('counts frames by role and summarizes distinct numeric directions plus null/missing', () => {
    const diag = createSpeakerDiagnostics();
    assert.equal(recordSpeakerAudioFrame(diag, { speakerRole: 'self', direction: 0 }), 'self');
    assert.equal(recordSpeakerAudioFrame(diag, { speakerRole: 'self', direction: 1 }), 'self');
    assert.equal(recordSpeakerAudioFrame(diag, { speakerRole: 'other', direction: 0 }), 'other');
    assert.equal(recordSpeakerAudioFrame(diag, { speakerRole: 'unknown', direction: null }), 'unknown');
    assert.equal(recordSpeakerAudioFrame(diag, {}), 'unknown');
    assert.deepEqual(diag, {
      self: 2,
      other: 1,
      unknown: 2,
      directions: { '0': 2, '1': 1, null: 2 },
    });
    assert.equal(formatSpeakerDiagParam(diag), 'self:2,other:1,unknown:2;dir:0=2,1=1,null=2');
    assert.equal(
      formatSpeakerDiagParam(diag, 'unfiltered'),
      'self:2,other:1,unknown:2;dir:0=2,1=1,null=2;mode:unfiltered',
    );
    assert.equal(
      formatSpeakerDiagParam(diag, 'filtered'),
      'self:2,other:1,unknown:2;dir:0=2,1=1,null=2;mode:filtered',
    );
  });

  it('applies 60% threshold for filtered vs unfiltered selection including self=24 other=140', () => {
    const exactly60 = { self: 3, other: 1, unknown: 1, directions: {} };
    assert.equal(resolveSpeakerFilterMode(exactly60), 'filtered');

    const below60 = { self: 24, other: 140, unknown: 0, directions: {} };
    assert.equal(resolveSpeakerFilterMode(below60), 'unfiltered');

    const frames = [
      { role: 'self' as const, pcm: makeFilledPcm(100, 0x11) },
      { role: 'other' as const, pcm: makeFilledPcm(100, 0x22) },
      { role: 'self' as const, pcm: makeFilledPcm(100, 0x11) },
      { role: 'self' as const, pcm: makeFilledPcm(100, 0x11) },
      { role: 'unknown' as const, pcm: makeFilledPcm(100, 0x33) },
    ];
    const filtered = selectSpeakerFilteredPcm(frames, exactly60);
    assert.equal(filtered.mode, 'filtered');
    assert.equal(filtered.pcm.byteLength, 300);
    assert.ok(filtered.pcm.every((b) => b === 0x11));

    const unfilteredDiag = { self: 2, other: 2, unknown: 1, directions: {} };
    const unfiltered = selectSpeakerFilteredPcm(frames, unfilteredDiag);
    assert.equal(unfiltered.mode, 'unfiltered');
    assert.equal(unfiltered.pcm.byteLength, 500);
  });
});

describe('G2HudController relaxed 60% self-speaker filter and diagnostics', () => {
  for (const quietVoiceBoost of [false, true]) {
    it(`filters to self when >=60% and resets diagnostics per recording (whisper=${quietVoiceBoost ? 'on' : 'off'})`, async () => {
      const h = createHarness({ quietVoiceBoost });
      await h.hud.init();

      // Recording 1: 3 self + 1 other + 1 unknown = 60% self -> filtered
      await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
      for (let i = 0; i < 3; i += 1) {
        await h.emit({
          audioEvent: {
            audioPcm: makeFilledPcm(1200, 0x11),
            source: AudioInputSource.Glasses,
            direction: 0,
            speakerRole: AudioSpeakerRole.Self,
          },
        } as EvenHubEvent);
      }
      await h.emit({
        audioEvent: {
          audioPcm: makeFilledPcm(1200, 0x22),
          source: AudioInputSource.Glasses,
          direction: 1,
          speakerRole: AudioSpeakerRole.Other,
        },
      } as EvenHubEvent);
      await h.emit({
        audioEvent: {
          audioPcm: makeFilledPcm(1200, 0x33),
          source: AudioInputSource.Glasses,
          direction: null,
          speakerRole: AudioSpeakerRole.Unknown,
        },
      } as EvenHubEvent);
      await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);

      assert.equal(h.voiceCalls.length, 1);
      assert.equal(h.clientLogs.filter((l) => l.tag === 'speaker').length, 0);
      assert.equal(h.clientLogs.filter((l) => l.tag === 'timing').length, 1);
      assert.equal(h.voiceCalls[0]!.opts?.quietVoiceBoost, quietVoiceBoost);
      assert.equal(h.voiceCalls[0]!.opts?.spk, 'self:3,other:1,unknown:1;dir:0=3,1=1,null=1;mode:filtered');

      const pcm1 = extractWavPcm(h.voiceCalls[0]!.wav);
      assert.equal(pcm1.byteLength, 3600);
      assert.ok(pcm1.every((b) => b === 0x11));

      // Recording 2: counters must reset
      await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
      await h.emit({
        audioEvent: {
          audioPcm: makeFilledPcm(3200, 0x66),
          source: AudioInputSource.Glasses,
          direction: 2,
          speakerRole: AudioSpeakerRole.Self,
        },
      } as EvenHubEvent);
      await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);

      assert.equal(h.voiceCalls.length, 2);
      assert.equal(h.voiceCalls[1]!.opts?.spk, 'self:1,other:0,unknown:0;dir:2=1;mode:filtered');
      assert.equal(h.clientLogs.filter((l) => l.tag === 'timing').length, 2);
      h.hud.dispose();
    });
  }

  it('sends ALL frames unfiltered when self < 60% including self=24 other=140 and zero-self recordings', async () => {
    const h = createHarness({ quietVoiceBoost: false });
    await h.hud.init();

    // Case 1: self=24, other=140 -> 14.6% self -> unfiltered
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    for (let i = 0; i < 24; i += 1) {
      await h.emit({
        audioEvent: {
          audioPcm: makeFilledPcm(100, 0x11),
          source: AudioInputSource.Glasses,
          direction: 0,
          speakerRole: AudioSpeakerRole.Self,
        },
      } as EvenHubEvent);
    }
    for (let i = 0; i < 140; i += 1) {
      await h.emit({
        audioEvent: {
          audioPcm: makeFilledPcm(100, 0x22),
          source: AudioInputSource.Glasses,
          direction: 1,
          speakerRole: AudioSpeakerRole.Other,
        },
      } as EvenHubEvent);
    }
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);

    assert.equal(h.voiceCalls.length, 1);
    assert.equal(h.voiceCalls[0]!.opts?.spk, 'self:24,other:140,unknown:0;dir:0=24,1=140;mode:unfiltered');
    const pcm1 = extractWavPcm(h.voiceCalls[0]!.wav);
    assert.equal(pcm1.byteLength, 16400);
    assert.ok(pcm1.subarray(0, 2400).every((b) => b === 0x11));
    assert.ok(pcm1.subarray(2400).every((b) => b === 0x22));

    // Case 2: zero-self with enough audio is NO LONGER dropped
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await h.emit({
      audioEvent: {
        audioPcm: makeFilledPcm(4000, 0xaa),
        source: AudioInputSource.Glasses,
        direction: 1,
        speakerRole: AudioSpeakerRole.Other,
      },
    } as EvenHubEvent);
    await h.emit({
      audioEvent: {
        audioPcm: makeFilledPcm(4000, 0xbb),
        source: AudioInputSource.Glasses,
      },
    } as unknown as EvenHubEvent);
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);

    assert.equal(h.voiceCalls.length, 2);
    assert.equal(h.voiceCalls[1]!.opts?.spk, 'self:0,other:1,unknown:1;dir:1=1,null=1;mode:unfiltered');
    assert.equal(extractWavPcm(h.voiceCalls[1]!.wav).byteLength, 8000);
    assert.equal(h.clientLogs.filter((l) => l.tag === 'speaker').length, 0);
    h.hud.dispose();
  });

  it('skips voicePrompt only for truly short/empty audio and logs short_audio with mode', async () => {
    const h = createHarness({ quietVoiceBoost: false });
    await h.hud.init();

    // Case 1: no prior answer pages -> returns to Ready/idle
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await h.emit({
      audioEvent: {
        audioPcm: makeFilledPcm(1000, 0xaa),
        source: AudioInputSource.Glasses,
        direction: 1,
        speakerRole: AudioSpeakerRole.Other,
      },
    } as EvenHubEvent);
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);

    assert.equal(h.voiceCalls.length, 0);
    assert.deepEqual(h.clientLogs, [
      {
        tag: 'speaker',
        spk: 'self:0,other:1,unknown:0;dir:1=1;mode:unfiltered',
        reason: 'short_audio',
      },
    ]);
    assert.ok((h.shownTexts[h.shownTexts.length - 1] ?? '').includes('Ready'));

    // Case 2: prior answer page exists -> restores previous answer page
    await h.hud.showAnswerPages(['Previous answer\n1/1'], { question: 'Prev Q', answer: 'Previous answer' });
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);

    assert.equal(h.voiceCalls.length, 0);
    assert.equal(h.clientLogs.length, 2);
    assert.equal(h.clientLogs[1]!.spk, 'self:0,other:0,unknown:0;dir:none;mode:unfiltered');
    assert.equal(h.clientLogs[1]!.reason, 'short_audio');
    assert.ok((h.shownTexts[h.shownTexts.length - 1] ?? '').includes('Previous answer'));
    h.hud.dispose();
  });

  it('does not crash if clientLog rejects or is unavailable', async () => {
    const hReject = createHarness({
      quietVoiceBoost: false,
      clientLogImpl: async () => {
        throw new Error('network down');
      },
    });
    await hReject.hud.init();
    await hReject.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await hReject.emit({
      audioEvent: {
        audioPcm: makeFilledPcm(1000, 0xaa),
        source: AudioInputSource.Glasses,
        direction: 1,
        speakerRole: AudioSpeakerRole.Other,
      },
    } as EvenHubEvent);
    await hReject.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(hReject.voiceCalls.length, 0);
    assert.equal(hReject.clientLogs.length, 1);
    hReject.hud.dispose();

    const hOmit = createHarness({ quietVoiceBoost: false, omitClientLog: true });
    await hOmit.hud.init();
    await hOmit.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await hOmit.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(hOmit.voiceCalls.length, 0);
    hOmit.hud.dispose();
  });
});

describe('BridgeApiClient speaker diagnostics transport', () => {
  it('passes spk query param on voicePrompt and posts authenticated JSON to /api/client-log', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const client = new BridgeApiClient();
      client.configure('http://127.0.0.1:8788', 'TEST_TOKEN');

      await client.voicePrompt(new ArrayBuffer(64), {
        lang: 'ko',
        quietVoiceBoost: false,
        spk: 'self:12,other:3,unknown:1;dir:0=10,null=6',
      });
      await client.clientLog({
        tag: 'speaker',
        spk: 'self:0,other:5,unknown:2;dir:1=5,null=2',
        reason: 'zero_self_frames',
      });

      assert.equal(calls.length, 2);
      const vpUrl = new URL(calls[0]!.url);
      assert.equal(vpUrl.pathname, '/api/voice-prompt');
      assert.equal(vpUrl.searchParams.get('spk'), 'self:12,other:3,unknown:1;dir:0=10,null=6');

      const logUrl = new URL(calls[1]!.url);
      assert.equal(logUrl.pathname, '/api/client-log');
      assert.equal(calls[1]!.method, 'POST');
      assert.equal(calls[1]!.headers.get('Authorization'), 'Bearer TEST_TOKEN');
      assert.equal(calls[1]!.headers.get('Content-Type'), 'application/json');
      assert.deepEqual(JSON.parse(String(calls[1]!.body)), {
        tag: 'speaker',
        spk: 'self:0,other:5,unknown:2;dir:1=5,null=2',
        reason: 'zero_self_frames',
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
