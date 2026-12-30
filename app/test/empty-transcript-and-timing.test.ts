import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  AudioSpeakerRole,
  OsEventTypeList,
  StartUpPageCreateResult,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { BridgeApiError, type BridgeApiClient, type PromptResult } from '../src/api.js';
import { G2HudController, type HudTimerApi } from '../src/hud.js';
import { setLocale } from '../src/i18n/index.js';
import {
  applyStatusEvent,
  createInitialReplyState,
  formatVoiceTimingMessage,
  isEmptySpeechMessage,
} from '../src/shared.js';

afterEach(() => {
  setLocale('en');
});

function createClock(start = 10_000) {
  let now = start;
  return {
    timers: {
      now: () => now,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    } satisfies HudTimerApi,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function createHarness(opts: {
  voicePromptImpl: () => Promise<PromptResult>;
  clientLogImpl?: (payload: { tag?: string; message?: string }) => Promise<{ ok: boolean }>;
  confirmBeforeSend?: boolean;
  clock?: ReturnType<typeof createClock>;
  displayDelayMs?: number;
}) {
  const shownTexts: string[] = [];
  const statusChanges: string[] = [];
  const voiceOutcomes: Array<{ kind: 'empty_speech' | 'error'; message: string }> = [];
  const clientLogs: Array<{ tag?: string; spk?: string; reason?: string; message?: string }> = [];
  let micOpened = 0;
  let eventHandler: ((ev: EvenHubEvent) => void) | null = null;

  const bridge = {
    createStartUpPageContainer: async () => StartUpPageCreateResult.success,
    rebuildPageContainer: async (payload: unknown) => {
      if (opts.displayDelayMs && opts.clock) {
        await Promise.resolve();
        opts.clock.advance(opts.displayDelayMs);
      }
      const content = (payload as { textObject?: Array<{ content?: string }> })?.textObject?.[0]?.content ?? '';
      shownTexts.push(content);
      return true;
    },
    onEvenHubEvent(cb: (ev: EvenHubEvent) => void) {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    },
    async textContainerUpgrade(payload: { content?: string }) {
      if (opts.displayDelayMs && opts.clock) {
        await Promise.resolve();
        opts.clock.advance(opts.displayDelayMs);
      }
      shownTexts.push(payload.content ?? '');
      return true;
    },
    async audioControl(open: boolean) {
      if (open) micOpened += 1;
      return true;
    },
  } as unknown as EvenAppBridge;

  const api = {
    hasConfig: () => true,
    voicePrompt: () => opts.voicePromptImpl(),
    textPrompt: async (text: string) => ({
      authRequired: false,
      transcript: text,
      answer: 'OK',
      pages: ['OK\n1/1'],
      sources: null,
      profile: 'chatgpt',
    }),
    getPromptProgress: async () => ({ active: false, requestId: 0, seq: 0, text: '', done: true }),
    getSessions: async () => ({ sessions: [], activeSessionId: null, maxSessions: 4 }),
    getBookmarks: async () => ({ bookmarks: [] }),
    clientLog: async (payload: { tag?: string; spk?: string; reason?: string; message?: string }) => {
      clientLogs.push(payload);
      if (opts.clientLogImpl) return opts.clientLogImpl(payload);
      return { ok: true };
    },
  } as unknown as BridgeApiClient;

  const hud = new G2HudController(
    bridge,
    api,
    {
      getSiteLabel: () => 'ChatGPT',
      isConnected: () => true,
      getPromptMode: () => 'concise',
      getWhisperLang: () => 'ko',
      getConfirmBeforeSend: () => opts.confirmBeforeSend ?? false,
      onStatusChange: (text) => statusChanges.push(text),
      onVoiceOutcome: (outcome) => voiceOutcomes.push(outcome),
    },
    opts.clock ? { timers: opts.clock.timers } : undefined,
  );

  const flush = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };

  const emit = async (ev: EvenHubEvent) => {
    eventHandler?.(ev);
    await flush();
  };

  const recordAndStop = async (recordMs = 0) => {
    await hud.init();
    await emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    if (recordMs > 0) opts.clock?.advance(recordMs);
    await emit({
      audioEvent: { audioPcm: new Uint8Array(4000), speakerRole: AudioSpeakerRole.Self },
    } as unknown as EvenHubEvent);
    await emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await flush();
  };

  return {
    hud,
    shownTexts,
    statusChanges,
    voiceOutcomes,
    clientLogs,
    getMicOpened: () => micOpened,
    emit,
    flush,
    recordAndStop,
  };
}

describe('empty transcript recovery', () => {
  it('detects empty speech messages cleanly', () => {
    assert.equal(isEmptySpeechMessage('Filtered empty or non-speech transcript'), true);
    assert.equal(isEmptySpeechMessage('No speech detected'), true);
    assert.equal(isEmptySpeechMessage('anything', 'empty_speech'), true);
    assert.equal(isEmptySpeechMessage('Network timeout', 'timeout'), false);
  });

  it('returns to idle with Korean message on empty_speech error and ignores stale transcribing SSE', async () => {
    setLocale('ko');
    const clock = createClock(1000);
    const h = createHarness({
      clock,
      voicePromptImpl: async () => {
        clock.advance(400);
        throw new BridgeApiError('Filtered empty or non-speech transcript', 400, {
          code: 'empty_speech',
          emptySpeech: true,
        });
      },
    });

    await h.recordAndStop(8200);
    const screen = h.shownTexts.at(-1)!;
    assert.ok(screen.includes('인식된 말이 없어요'), screen);
    assert.deepEqual(h.voiceOutcomes, [{ kind: 'empty_speech', message: '인식된 말이 없어요' }]);
    assert.equal(h.statusChanges.at(-1), '인식된 말이 없어요');

    // Stale SSE 'transcribing' arriving right after fast empty result must NOT stick the HUD
    const countBefore = h.shownTexts.length;
    await h.hud.mirrorBridgeStatus('transcribing', 'Transcribing...');
    assert.equal(h.shownTexts.length, countBefore);

    // Next tap opens the mic (confirms HUD is back in idle, not stuck in busy)
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h.getMicOpened(), 2);
    assert.equal(h.clientLogs.filter((l) => l.tag === 'timing').length, 1);
    h.hud.dispose();
  });

  it('returns to idle with message on HTTP 200 empty transcript and on generic error', async () => {
    setLocale('ko');
    const hEmpty200 = createHarness({
      voicePromptImpl: async () => ({
        authRequired: false,
        transcript: '',
        answer: '',
        pages: [],
        sources: null,
        profile: 'chatgpt',
      }),
    });
    await hEmpty200.recordAndStop();
    assert.ok(hEmpty200.shownTexts.at(-1)!.includes('인식된 말이 없어요'));
    assert.equal(hEmpty200.voiceOutcomes[0]?.kind, 'empty_speech');
    await hEmpty200.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(hEmpty200.getMicOpened(), 2);
    hEmpty200.hud.dispose();

    const hErr = createHarness({
      voicePromptImpl: async () => {
        throw new BridgeApiError('Server exploded', 500);
      },
    });
    await hErr.recordAndStop();
    assert.ok(hErr.shownTexts.at(-1)!.includes('Server exploded'));
    assert.deepEqual(hErr.voiceOutcomes, [{ kind: 'error', message: 'Server exploded' }]);
    await hErr.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(hErr.getMicOpened(), 2);
    hErr.hud.dispose();
  });

  it('leaves busy on idle SSE and transitions WebView replyState on Filtered empty message', async () => {
    setLocale('ko');
    const h = createHarness({
      voicePromptImpl: () => new Promise<PromptResult>(() => {}),
    });
    await h.recordAndStop();
    await h.hud.mirrorBridgeStatus('idle', 'Filtered empty or non-speech transcript', null, null, 'empty_speech');
    assert.ok(h.shownTexts.at(-1)!.includes('인식된 말이 없어요'));
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h.getMicOpened(), 2);
    h.hud.dispose();

    const base = { ...createInitialReplyState(), status: 'sending' as const, origin: 'sse' as const };
    const next = applyStatusEvent(base, {
      phase: 'idle',
      message: 'Filtered empty or non-speech transcript',
      ts: 't1',
    });
    assert.equal(next.state.status, 'empty');
    assert.equal(next.state.statusDetail, '인식된 말이 없어요');
  });
});

describe('voice timing diagnostics', () => {
  it('formats timing payload with encode and optional confirm_wait', () => {
    assert.equal(
      formatVoiceTimingMessage({
        recMs: 8200.4,
        stopToUploadMs: 15,
        encodeMs: 9.2,
        uploadMs: 400,
        respToDisplayMs: 30,
      }),
      'rec=8200 stop_to_upload=15 encode=9 upload=400 resp_to_display=30',
    );
    assert.equal(
      formatVoiceTimingMessage({
        recMs: 8200,
        stopToUploadMs: 15,
        encodeMs: 10,
        uploadMs: 400,
        respToDisplayMs: 30,
        confirmWaitMs: 3100,
      }),
      'rec=8200 stop_to_upload=15 encode=10 upload=400 resp_to_display=30 confirm_wait=3100',
    );
    assert.equal(
      formatVoiceTimingMessage({
        recMs: 8200,
        stopToUploadMs: 15,
        uploadMs: 400,
        respToDisplayMs: 30,
      }),
      'rec=8200 stop_to_upload=15 upload=400 resp_to_display=30',
    );
  });

  it('sends one fire-and-forget timing log per voice request and survives clientLog failure', async () => {
    const clock = createClock(5000);
    const h = createHarness({
      clock,
      displayDelayMs: 45,
      voicePromptImpl: async () => {
        clock.advance(400);
        return {
          authRequired: false,
          transcript: '질문',
          answer: '답변',
          pages: ['답변\n1/1'],
          sources: null,
          profile: 'chatgpt',
        };
      },
      clientLogImpl: async () => {
        throw new Error('log failed');
      },
    });
    await h.recordAndStop(8200);
    const timingLogs = h.clientLogs.filter((l) => l.tag === 'timing');
    assert.equal(timingLogs.length, 1);
    assert.equal(
      timingLogs[0]!.message,
      'rec=8245 stop_to_upload=45 encode=0 upload=400 resp_to_display=45 fmt=wav bytes=4044 pcm=4000',
    );
    assert.ok(h.shownTexts.at(-1)!.includes('답변'));
    h.hud.dispose();
  });

  it('measures resp_to_display until SDK display promise resolves on confirm, idle, and error paths', async () => {
    // 1. Confirm screen path
    const confirmClock = createClock(1000);
    const hConfirm = createHarness({
      clock: confirmClock,
      confirmBeforeSend: true,
      displayDelayMs: 70,
      voicePromptImpl: async () => {
        confirmClock.advance(250);
        return {
          authRequired: false,
          pendingConfirmation: true,
          transcript: '확인할 질문',
          answer: '',
          pages: [],
          sources: null,
          profile: 'chatgpt',
        };
      },
    });
    await hConfirm.recordAndStop(3000);
    assert.equal(hConfirm.hud.hasPendingConfirmation(), true);
    confirmClock.advance(1200);
    await hConfirm.hud.discardPendingPrompt();
    await hConfirm.flush();
    const confirmLogs = hConfirm.clientLogs.filter((l) => l.tag === 'timing');
    assert.equal(confirmLogs.length, 1);
    assert.ok(confirmLogs[0]!.message!.includes('resp_to_display=70'), confirmLogs[0]!.message);
    assert.ok(confirmLogs[0]!.message!.includes('confirm_wait=1200'), confirmLogs[0]!.message);
    assert.ok(confirmLogs[0]!.message!.includes('encode='), confirmLogs[0]!.message);
    hConfirm.hud.dispose();

    // 2. Idle / no-speech path (empty HTTP 200)
    const idleClock = createClock(2000);
    const hIdle = createHarness({
      clock: idleClock,
      displayDelayMs: 55,
      voicePromptImpl: async () => {
        idleClock.advance(180);
        return {
          authRequired: false,
          transcript: '',
          answer: '',
          pages: [],
          sources: null,
          profile: 'chatgpt',
        };
      },
    });
    await hIdle.recordAndStop(1500);
    const idleLogs = hIdle.clientLogs.filter((l) => l.tag === 'timing');
    assert.equal(idleLogs.length, 1);
    assert.ok(idleLogs[0]!.message!.includes('resp_to_display=55'), idleLogs[0]!.message);
    assert.ok(idleLogs[0]!.message!.includes('encode='), idleLogs[0]!.message);
    hIdle.hud.dispose();

    // 3. Error path
    const errClock = createClock(3000);
    const hErr = createHarness({
      clock: errClock,
      displayDelayMs: 65,
      voicePromptImpl: async () => {
        errClock.advance(190);
        throw new BridgeApiError('Boom', 500);
      },
    });
    await hErr.recordAndStop(2000);
    const errLogs = hErr.clientLogs.filter((l) => l.tag === 'timing');
    assert.equal(errLogs.length, 1);
    assert.ok(errLogs[0]!.message!.includes('resp_to_display=65'), errLogs[0]!.message);
    assert.ok(errLogs[0]!.message!.includes('encode='), errLogs[0]!.message);
    hErr.hud.dispose();
  });
});
