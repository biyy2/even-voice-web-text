import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AudioSpeakerRole,
  CreateStartUpPageContainer,
  OsEventTypeList,
  StartUpPageCreateResult,
  validateEvenHubPageContainer,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import {
  BridgeApiClient,
  type Bookmark,
  type BridgeApiClient as BridgeApiClientType,
  type PromptResult,
  type SessionSummary,
} from '../src/api.js';
import { G2HudController, type HudTimerApi } from '../src/hud.js';
import { setLocale, SUPPORTED_LOCALES, t } from '../src/i18n/index.js';
import {
  createHudConfirmState,
  DEFAULT_CONFIRM_AUTO_SECONDS,
  DEFAULT_CONFIRM_BEFORE_SEND,
  getHudMenuItems,
  getHudOsMenuItems,
  HUD_MENU_IDS,
  moveHudConfirmSelection,
  normalizeConfirmAutoSeconds,
  normalizeConfirmBeforeSend,
  parseStoredConfig,
  renderHudConfirmPrompt,
  stringDisplayWidth,
} from '../src/shared.js';
import { AppStorage } from '../src/storage.js';

afterEach(() => {
  setLocale('en');
});

interface FakeTimers extends HudTimerApi {
  advanceBy(ms: number): void;
  activeIntervalCount(): number;
}

function createFakeTimers(initialNow = 1_000): FakeTimers {
  let currentNow = initialNow;
  let nextId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number; nextAt: number }>();
  const timeouts = new Map<number, { fn: () => void; fireAt: number }>();
  return {
    now: () => currentNow,
    setInterval(fn: () => void, ms: number) {
      const id = nextId++;
      intervals.set(id, { fn, ms, nextAt: currentNow + ms });
      return id;
    },
    clearInterval(handle: unknown) {
      if (typeof handle === 'number') intervals.delete(handle);
    },
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timeouts.set(id, { fn, fireAt: currentNow + ms });
      return id;
    },
    clearTimeout(handle: unknown) {
      if (typeof handle === 'number') timeouts.delete(handle);
    },
    advanceBy(ms: number) {
      const target = currentNow + ms;
      while (true) {
        let kind: 'interval' | 'timeout' | null = null;
        let id: number | null = null;
        let at = Infinity;
        for (const [k, entry] of intervals.entries()) {
          if (entry.nextAt <= target && entry.nextAt < at) {
            at = entry.nextAt;
            id = k;
            kind = 'interval';
          }
        }
        for (const [k, entry] of timeouts.entries()) {
          if (entry.fireAt <= target && entry.fireAt < at) {
            at = entry.fireAt;
            id = k;
            kind = 'timeout';
          }
        }
        if (id === null || kind === null) break;
        currentNow = at;
        if (kind === 'interval') {
          const entry = intervals.get(id);
          if (!entry) continue;
          entry.nextAt += entry.ms;
          entry.fn();
        } else {
          const entry = timeouts.get(id);
          if (!entry) continue;
          timeouts.delete(id);
          entry.fn();
        }
      }
      currentNow = target;
    },
    activeIntervalCount() {
      return intervals.size;
    },
  };
}

interface ConfirmHarnessOptions {
  confirmBeforeSend?: boolean;
  confirmAutoSeconds?: number;
  timers?: HudTimerApi;
  promptMode?: 'concise' | 'detailed';
  sessionId?: string | null;
  voicePromptImpl?: (
    wav?: ArrayBuffer,
    opts?: {
      lang?: string;
      mode?: string;
      profile?: string;
      sessionId?: string;
      quietVoiceBoost?: boolean;
      quietVoiceStt?: string;
      confirm?: boolean;
    },
  ) => Promise<PromptResult>;
  textPromptImpl?: (
    text: string,
    opts?: { mode?: string; profile?: string; sessionId?: string },
  ) => Promise<PromptResult>;
  sessions?: SessionSummary[];
  bookmarks?: Bookmark[];
}

function createConfirmHarness(opts: ConfirmHarnessOptions = {}) {
  const shownTexts: string[] = [];
  const statusChanges: string[] = [];
  const confirmChanges: Array<{ pending: { transcript: string } | null; reason?: string }> = [];
  const countdownChanges: Array<number | null> = [];
  const confirmedReplies: PromptResult[] = [];
  const voiceCalls: Array<Record<string, unknown>> = [];
  const textCalls: Array<{ text: string; opts?: { mode?: string; profile?: string; sessionId?: string } }> = [];
  const clientLogs: Array<{ tag?: string; spk?: string; reason?: string; message?: string }> = [];
  const sttTimings: Array<{ durationMs: number; provider: string }> = [];
  let eventHandler: ((ev: EvenHubEvent) => void) | null = null;
  let shutdownCalled = 0;

  const bridge = {
    createStartUpPageContainer: async (payload: CreateStartUpPageContainer) => {
      const validation = validateEvenHubPageContainer(payload);
      assert.equal(validation.valid, true);
      return StartUpPageCreateResult.success;
    },
    rebuildPageContainer: async (payload: unknown) => {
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
      shownTexts.push(payload.content ?? '');
      return true;
    },
    async audioControl() {
      return true;
    },
    async shutDownPageContainer() {
      shutdownCalled += 1;
      return true;
    },
  } as unknown as EvenAppBridge;

  const api = {
    hasConfig: () => true,
    voicePrompt: (
      wav?: ArrayBuffer,
      vpOpts?: {
        lang?: string;
        mode?: string;
        profile?: string;
        sessionId?: string;
        quietVoiceBoost?: boolean;
        quietVoiceStt?: string;
        confirm?: boolean;
      },
    ) => {
      voiceCalls.push({ ...(vpOpts ?? {}) });
      return (
        opts.voicePromptImpl?.(wav, vpOpts) ??
        Promise.resolve({
          authRequired: false,
          pendingConfirmation: true,
          transcript: '오늘 날씨 알려줘',
          answer: '',
          pages: [],
          sources: null,
          profile: 'chatgpt',
          sttDurationMs: 850,
          sttProvider: 'elevenlabs',
        })
      );
    },
    textPrompt: (text: string, tpOpts?: { mode?: string; profile?: string; sessionId?: string }) => {
      textCalls.push({ text, opts: tpOpts });
      return (
        opts.textPromptImpl?.(text, tpOpts) ??
        Promise.resolve({
          authRequired: false,
          transcript: text,
          answer: '맑습니다.',
          pages: ['맑습니다.\n1/1'],
          sources: null,
          profile: 'chatgpt',
        })
      );
    },
    newChat: async () => ({ ok: true, profile: 'chatgpt' }),
    getHistory: async () => ({ items: [] }),
    getPromptProgress: async () => ({ active: false, requestId: 0, seq: 0, text: '', done: true }),
    getSessions: async () => ({
      sessions: opts.sessions ?? [],
      activeSessionId: opts.sessionId ?? null,
      maxSessions: 4,
    }),
    getBookmarks: async () => ({ bookmarks: opts.bookmarks ?? [] }),
    clientLog: async (payload: { tag?: string; spk?: string; reason?: string; message?: string }) => {
      clientLogs.push(payload);
      return { ok: true };
    },
    activateSession: async () => ({ ok: true }),
    openSession: async () => ({ ok: true }),
  } as unknown as BridgeApiClientType;

  const hud = new G2HudController(
    bridge,
    api,
    {
      getSiteLabel: () => 'ChatGPT',
      isConnected: () => true,
      getPromptMode: () => opts.promptMode ?? 'concise',
      getWhisperLang: () => 'ko',
      getConfirmBeforeSend: () => opts.confirmBeforeSend ?? true,
      getConfirmAutoSeconds: () => opts.confirmAutoSeconds ?? DEFAULT_CONFIRM_AUTO_SECONDS,
      getShowSttTime: () => true,
      getActiveSessionId: () => opts.sessionId ?? 'sess-1',
      getActiveSiteUrl: () => 'https://chatgpt.com',
      getSessions: () => opts.sessions ?? [],
      getBookmarks: () => opts.bookmarks ?? [],
      onPendingConfirmationChange: (pending, reason) => confirmChanges.push({ pending, reason }),
      onPendingConfirmationCountdown: (sec) => countdownChanges.push(sec),
      onConfirmedReply: (res) => confirmedReplies.push(res),
      onSttTiming: (durationMs, provider) => sttTimings.push({ durationMs, provider }),
      onStatusChange: (text) => statusChanges.push(text),
    },
    opts.timers ? { timers: opts.timers } : undefined,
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

  const recordAndStop = async () => {
    await hud.init();
    await emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const pcm = new Uint8Array(4000);
    await emit({ audioEvent: { audioPcm: pcm, speakerRole: AudioSpeakerRole.Self } } as unknown as EvenHubEvent);
    await emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await flush();
  };

  return {
    hud,
    shownTexts,
    statusChanges,
    confirmChanges,
    countdownChanges,
    confirmedReplies,
    voiceCalls,
    textCalls,
    clientLogs,
    sttTimings,
    getShutdownCalled: () => shutdownCalled,
    emit,
    flush,
    recordAndStop,
  };
}

describe('confirmBeforeSend config, storage, and API param', () => {
  it('defaults OFF, normalizes values, and persists via evwt_confirm_before_send', async () => {
    assert.equal(DEFAULT_CONFIRM_BEFORE_SEND, false);
    assert.equal(normalizeConfirmBeforeSend(undefined), false);
    assert.equal(normalizeConfirmBeforeSend(''), false);
    assert.equal(normalizeConfirmBeforeSend('0'), false);
    assert.equal(normalizeConfirmBeforeSend('false'), false);
    assert.equal(normalizeConfirmBeforeSend('1'), true);
    assert.equal(normalizeConfirmBeforeSend('true'), true);
    assert.equal(normalizeConfirmBeforeSend(true), true);
    assert.equal(parseStoredConfig({}).confirmBeforeSend, false);
    assert.equal(parseStoredConfig({ confirmBeforeSend: '1' }).confirmBeforeSend, true);

    const map = new Map<string, string>();
    const storage = new AppStorage();
    storage.attachBridge({
      getLocalStorage: async (k: string) => map.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        map.set(k, v);
      },
    } as never);
    const initial = await storage.loadConfig();
    assert.equal(initial.confirmBeforeSend, false);
    await storage.saveConfig({ ...initial, confirmBeforeSend: true });
    assert.equal(map.get('evwt_confirm_before_send'), '1');
    assert.equal((await storage.loadConfig()).confirmBeforeSend, true);
    await storage.saveConfig({ ...initial, confirmBeforeSend: false });
    assert.equal(map.get('evwt_confirm_before_send'), '0');
    assert.equal((await storage.loadConfig()).confirmBeforeSend, false);
  });

  it('sends confirm=1 only when confirm is true', async () => {
    const urls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({ authRequired: false, transcript: 'hi', answer: 'a', pages: ['a'], sources: null, profile: 'generic' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const client = new BridgeApiClient();
      client.configure('http://127.0.0.1:8788', 'TEST_TOKEN');
      const wav = new ArrayBuffer(44);
      await client.voicePrompt(wav, { lang: 'ko', confirm: true });
      await client.voicePrompt(wav, { lang: 'ko', confirm: false });
      await client.voicePrompt(wav, { lang: 'ko' });
      assert.ok(urls[0]!.includes('confirm=1'));
      assert.ok(!urls[1]!.includes('confirm='));
      assert.ok(!urls[2]!.includes('confirm='));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps the setting WebView-only (not in G2 menu)', () => {
    assert.equal(getHudMenuItems('ko').length, 4);
    assert.equal(getHudOsMenuItems('ko').length, 4);
    const uiSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ui.ts'), 'utf8');
    assert.ok(uiSrc.includes('id="set-confirm-before-send"'));
    assert.ok(uiSrc.includes('id="set-confirm-auto-seconds"'));
    assert.ok(uiSrc.includes('id="confirm-prompt-bar"'));
    assert.ok(uiSrc.includes('id="btn-confirm-send-yes"'));
    assert.ok(uiSrc.includes('id="btn-confirm-send-no"'));
  });

  it('normalizes and persists confirmAutoSeconds (default 3, clamped 0..30)', async () => {
    assert.equal(DEFAULT_CONFIRM_AUTO_SECONDS, 3);
    assert.equal(normalizeConfirmAutoSeconds(undefined), 3);
    assert.equal(normalizeConfirmAutoSeconds(''), 3);
    assert.equal(normalizeConfirmAutoSeconds('abc'), 3);
    assert.equal(normalizeConfirmAutoSeconds(NaN), 3);
    assert.equal(normalizeConfirmAutoSeconds(0), 0);
    assert.equal(normalizeConfirmAutoSeconds('0'), 0);
    assert.equal(normalizeConfirmAutoSeconds(30), 30);
    assert.equal(normalizeConfirmAutoSeconds(-5), 0);
    assert.equal(normalizeConfirmAutoSeconds(99), 30);
    assert.equal(normalizeConfirmAutoSeconds('4.6'), 5);
    assert.equal(parseStoredConfig({}).confirmAutoSeconds, 3);
    assert.equal(parseStoredConfig({ confirmAutoSeconds: '0' }).confirmAutoSeconds, 0);
    assert.equal(parseStoredConfig({ confirmAutoSeconds: '12' }).confirmAutoSeconds, 12);

    const map = new Map<string, string>();
    const storage = new AppStorage();
    storage.attachBridge({
      getLocalStorage: async (k: string) => map.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        map.set(k, v);
      },
    } as never);
    const initial = await storage.loadConfig();
    assert.equal(initial.confirmAutoSeconds, 3);
    await storage.saveConfig({ ...initial, confirmAutoSeconds: 7 });
    assert.equal(map.get('evwt_confirm_auto_seconds'), '7');
    assert.equal((await storage.loadConfig()).confirmAutoSeconds, 7);
    await storage.saveConfig({ ...initial, confirmAutoSeconds: 0 });
    assert.equal(map.get('evwt_confirm_auto_seconds'), '0');
    assert.equal((await storage.loadConfig()).confirmAutoSeconds, 0);
  });
});

describe('renderHudConfirmPrompt', () => {
  it('defaults highlight to Yes, scrolls to No, and truncates long transcripts within 6 lines without mutating state', () => {
    setLocale('ko');
    const longTranscript =
      '이것은 아주 긴 음성 인식 문장 테스트입니다. ' +
      '여러 줄로 넘어가더라도 G2 화면 6줄 안에 들어가야 하며, ' +
      '예와 아니오 선택지가 항상 화면 아래에 모두 보여야 하고 실제 전송되는 전체 문장은 잘리지 않아야 합니다.';
    const state = createHudConfirmState(longTranscript);
    assert.equal(state.selectedIndex, 0);

    const renderedYes = renderHudConfirmPrompt(state, { maxCols: 42, maxLines: 6, locale: 'ko' });
    const lines = renderedYes.split('\n');
    assert.ok(lines.length <= 6, `expected <= 6 lines, got ${lines.length}:\n${renderedYes}`);
    assert.equal(lines[lines.length - 2], '> 1. 예');
    assert.equal(lines[lines.length - 1], '  2. 아니오');
    assert.ok(lines[lines.length - 3]!.endsWith('...'));
    assert.equal(state.transcript, longTranscript);

    const movedNo = moveHudConfirmSelection(state, 1);
    assert.equal(movedNo.selectedIndex, 1);
    assert.equal(moveHudConfirmSelection(movedNo, 1), movedNo);
    const renderedNo = renderHudConfirmPrompt(movedNo, { maxCols: 42, maxLines: 6, locale: 'ko' });
    assert.ok(renderedNo.includes('  1. 예\n> 2. 아니오'));

    for (const locale of SUPPORTED_LOCALES) {
      const s = createHudConfirmState('Sample voice transcript for confirmation screen');
      const out = renderHudConfirmPrompt(s, { maxCols: 42, maxLines: 6, locale });
      const ls = out.split('\n');
      assert.ok(ls.length <= 6, `${locale} confirm exceeded 6 lines`);
      for (const l of ls) {
        assert.ok(stringDisplayWidth(l) <= 42, `${locale} confirm line > 42 cols: "${l}"`);
      }
      assert.ok(out.includes(t('hud.confirm.yes', undefined, locale)));
      assert.ok(out.includes(t('hud.confirm.no', undefined, locale)));
    }
  });
});

describe('G2HudController confirm-before-send flow', () => {
  it('ON + Yes: sends confirm=1, waits for confirmation, sends full transcript once with mode/session, ignores duplicate clicks', async () => {
    setLocale('ko');
    const longTranscript = '아주 긴 질문 '.repeat(25).trim();
    const h = createConfirmHarness({
      confirmBeforeSend: true,
      promptMode: 'detailed',
      sessionId: 'sess-xyz',
      voicePromptImpl: async () => ({
        authRequired: false,
        pendingConfirmation: true,
        transcript: longTranscript,
        answer: '',
        pages: [],
        sources: null,
        profile: 'chatgpt',
        sttDurationMs: 1200,
        sttProvider: 'elevenlabs',
      }),
    });
    await h.recordAndStop();

    assert.equal(h.voiceCalls.length, 1);
    assert.equal(h.voiceCalls[0]!.confirm, true);
    assert.equal(h.textCalls.length, 0);
    assert.equal(h.hud.hasPendingConfirmation(), true);
    assert.deepEqual(h.confirmChanges[0], { pending: { transcript: longTranscript }, reason: undefined });
    assert.deepEqual(h.sttTimings, [{ durationMs: 1200, provider: 'elevenlabs' }]);
    const confirmScreen = h.shownTexts.at(-1)!;
    assert.ok(confirmScreen.includes('> 1. 예'));
    assert.ok(confirmScreen.includes('  2. 아니오'));

    // Duplicate clicks on G2 + WebView while confirming must only send once.
    const p1 = h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const p2 = h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const p3 = h.hud.confirmPendingPrompt();
    await Promise.all([p1, p2, p3]);
    await h.flush();

    assert.equal(h.textCalls.length, 1);
    assert.equal(h.textCalls[0]!.text, longTranscript);
    assert.deepEqual(h.textCalls[0]!.opts, { mode: 'detailed', sessionId: 'sess-xyz' });
    assert.equal(h.confirmedReplies.length, 1);
    assert.equal(h.confirmedReplies[0]!.answer, '맑습니다.');
    assert.equal(h.hud.hasPendingConfirmation(), false);
    assert.ok(h.shownTexts.at(-1)!.includes('STT: 1.2s'));
    assert.ok(h.shownTexts.at(-1)!.includes('아주 긴 질문'));
    // Scroll to subsequent pages if the long Q pushed the answer past page 1
    for (let i = 0; i < 4 && !h.shownTexts.at(-1)!.includes('맑습니다.'); i += 1) {
      await h.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    }
    assert.ok(h.shownTexts.at(-1)!.includes('맑습니다.'));
  });

  it('ON + No: scroll down + click discards without sending', async () => {
    setLocale('ko');
    const h = createConfirmHarness({ confirmBeforeSend: true });
    await h.recordAndStop();

    await h.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(h.shownTexts.at(-1)!.includes('> 2. 아니오'));

    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h.textCalls.length, 0);
    assert.equal(h.hud.hasPendingConfirmation(), false);
    assert.deepEqual(h.confirmChanges.at(-1), { pending: null, reason: 'discarded' });
    assert.ok(h.statusChanges.at(-1) === t('confirm.discarded'));
  });

  it('ON + Double-tap: discards without sending, opening menu, or exiting app', async () => {
    setLocale('ko');
    const h = createConfirmHarness({ confirmBeforeSend: true });
    await h.recordAndStop();

    await h.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h.textCalls.length, 0);
    assert.equal(h.getShutdownCalled(), 0);
    assert.equal(h.hud.hasPendingConfirmation(), false);
    assert.ok(!h.shownTexts.at(-1)!.includes(t('hud.menu.header')));
    assert.deepEqual(h.confirmChanges.at(-1), { pending: null, reason: 'discarded' });
  });

  it('protects confirmation screen from header/status refreshes and discards on OS menu actions', async () => {
    setLocale('ko');
    const h = createConfirmHarness({
      confirmBeforeSend: true,
      sessions: [{ sessionId: 's1', url: 'https://chatgpt.com', title: 'ChatGPT', active: true, profile: 'chatgpt', profileDisplay: 'ChatGPT', authRequired: false, authKind: null, busy: false, createdAt: 1, lastUsedAt: 1 }],
    });
    await h.recordAndStop();
    const before = h.shownTexts.at(-1)!;
    const countBefore = h.shownTexts.length;

    await h.hud.refreshHeader();
    await h.hud.mirrorBridgeStatus('idle', 'Awaiting confirmation');
    await h.hud.mirrorBridgeStatus('idle', 'Ready');
    assert.equal(h.shownTexts.length, countBefore);
    assert.equal(h.shownTexts.at(-1), before);
    assert.equal(h.hud.hasPendingConfirmation(), true);

    await h.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.NEW_CHAT } } as EvenHubEvent);
    assert.equal(h.hud.hasPendingConfirmation(), false);
    assert.equal(h.textCalls.length, 0);
    assert.deepEqual(h.confirmChanges.at(-1), { pending: null, reason: 'cleared' });

    // Also test SWITCH_SITE clears pending confirmation
    const h2 = createConfirmHarness({
      confirmBeforeSend: true,
      sessions: [{ sessionId: 's1', url: 'https://chatgpt.com', title: 'ChatGPT', active: true, profile: 'chatgpt', profileDisplay: 'ChatGPT', authRequired: false, authKind: null, busy: false, createdAt: 1, lastUsedAt: 1 }],
    });
    await h2.recordAndStop();
    await h2.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.SWITCH_SITE } } as EvenHubEvent);
    assert.equal(h2.hud.hasPendingConfirmation(), false);
    assert.equal(h2.textCalls.length, 0);
  });

  it('ON + fail-safe: does not send extra textPrompt when bridge omits pendingConfirmation', async () => {
    const h = createConfirmHarness({
      confirmBeforeSend: true,
      voicePromptImpl: async () => ({
        authRequired: false,
        transcript: 'hello',
        answer: '',
        pages: [],
        sources: null,
        profile: 'chatgpt',
      }),
    });
    await h.recordAndStop();
    assert.equal(h.textCalls.length, 0);
    assert.equal(h.hud.hasPendingConfirmation(), false);
  });

  it('OFF: omits confirm param and directly displays answer without calling textPrompt', async () => {
    const h = createConfirmHarness({
      confirmBeforeSend: false,
      voicePromptImpl: async () => ({
        authRequired: false,
        transcript: '바로 질문',
        answer: '바로 답변',
        pages: ['바로 답변\n1/1'],
        sources: null,
        profile: 'chatgpt',
      }),
    });
    await h.recordAndStop();
    assert.equal(h.voiceCalls.length, 1);
    assert.equal('confirm' in h.voiceCalls[0]!, false);
    assert.equal(h.textCalls.length, 0);
    assert.equal(h.hud.hasPendingConfirmation(), false);
    assert.ok(h.shownTexts.at(-1)!.includes('바로 답변'));
  });
});

describe('G2HudController confirm auto-send countdown', () => {
  it('auto-sends once after N seconds (3s -> 2s -> 1s), mirrors countdown, clears timer, and logs confirm_wait', async () => {
    setLocale('ko');
    const timers = createFakeTimers(10_000);
    const h = createConfirmHarness({
      confirmBeforeSend: true,
      confirmAutoSeconds: 3,
      timers,
    });
    await h.recordAndStop();

    assert.equal(h.shownTexts.at(-1)!.includes('> 1. 예 (3s)'), true);
    assert.equal(h.countdownChanges.at(-1), 3);
    assert.equal(h.textCalls.length, 0);
    assert.equal(timers.activeIntervalCount(), 1);

    timers.advanceBy(1000);
    await h.flush();
    assert.equal(h.shownTexts.at(-1)!.includes('> 1. 예 (2s)'), true);
    assert.equal(h.countdownChanges.at(-1), 2);
    assert.equal(h.textCalls.length, 0);

    timers.advanceBy(1000);
    await h.flush();
    assert.equal(h.shownTexts.at(-1)!.includes('> 1. 예 (1s)'), true);
    assert.equal(h.countdownChanges.at(-1), 1);
    assert.equal(h.textCalls.length, 0);

    timers.advanceBy(1000);
    await h.flush();
    assert.equal(h.textCalls.length, 1);
    assert.equal(h.textCalls[0]!.text, '오늘 날씨 알려줘');
    assert.equal(h.hud.hasPendingConfirmation(), false);
    assert.equal(h.countdownChanges.at(-1), null);
    assert.equal(timers.activeIntervalCount(), 0);

    // Extra ticks or clicks must not double-send
    timers.advanceBy(5000);
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h.textCalls.length, 1);

    const timingLogs = h.clientLogs.filter((l) => l.tag === 'timing');
    assert.equal(timingLogs.length, 1);
    assert.ok(timingLogs[0]!.message!.includes('confirm_wait=3000'), timingLogs[0]!.message);
    h.hud.dispose();
  });

  it('cancels countdown on scroll down and scroll up (even at index 0) and switches to manual mode', async () => {
    setLocale('ko');
    const timersDown = createFakeTimers(20_000);
    const hDown = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 3, timers: timersDown });
    await hDown.recordAndStop();
    assert.ok(hDown.shownTexts.at(-1)!.includes('> 1. 예 (3s)'));

    await hDown.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    const afterDown = hDown.shownTexts.at(-1)!;
    assert.ok(afterDown.includes('  1. 예\n> 2. 아니오'));
    assert.ok(!afterDown.includes('3s'));
    assert.equal(hDown.countdownChanges.at(-1), null);
    assert.equal(timersDown.activeIntervalCount(), 0);

    timersDown.advanceBy(10_000);
    await hDown.flush();
    assert.equal(hDown.textCalls.length, 0);
    assert.equal(hDown.hud.hasPendingConfirmation(), true);

    // Move back up to Yes and click manually
    await hDown.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } } as EvenHubEvent);
    assert.ok(hDown.shownTexts.at(-1)!.includes('> 1. 예'));
    assert.ok(!hDown.shownTexts.at(-1)!.includes('s)'));
    await hDown.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(hDown.textCalls.length, 1);
    hDown.hud.dispose();

    // Scroll UP at index 0 also cancels countdown and strips countdown text
    const timersUp = createFakeTimers(30_000);
    const hUp = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 3, timers: timersUp });
    await hUp.recordAndStop();
    assert.ok(hUp.shownTexts.at(-1)!.includes('> 1. 예 (3s)'));

    await hUp.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } } as EvenHubEvent);
    const afterUp = hUp.shownTexts.at(-1)!;
    assert.ok(afterUp.includes('> 1. 예\n  2. 아니오'));
    assert.ok(!afterUp.includes('3s'));
    assert.equal(timersUp.activeIntervalCount(), 0);
    assert.equal(hUp.countdownChanges.at(-1), null);

    timersUp.advanceBy(10_000);
    await hUp.flush();
    assert.equal(hUp.textCalls.length, 0);
    hUp.hud.dispose();
  });

  it('disables auto-send when confirmAutoSeconds is 0', async () => {
    setLocale('ko');
    const timers = createFakeTimers(40_000);
    const h = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 0, timers });
    await h.recordAndStop();

    const screen = h.shownTexts.at(-1)!;
    assert.ok(screen.includes('> 1. 예\n  2. 아니오'));
    assert.ok(!screen.includes('s)'));
    assert.equal(h.countdownChanges.at(-1), null);
    assert.equal(timers.activeIntervalCount(), 0);

    timers.advanceBy(60_000);
    await h.flush();
    assert.equal(h.textCalls.length, 0);
    assert.equal(h.hud.hasPendingConfirmation(), true);

    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h.textCalls.length, 1);
    h.hud.dispose();
  });

  it('prevents double send and clears timers on No, double-tap, menu action, and dispose', async () => {
    setLocale('ko');
    // Manual click right before expiry
    const tRace = createFakeTimers(50_000);
    const hRace = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 2, timers: tRace });
    await hRace.recordAndStop();
    tRace.advanceBy(1000);
    await hRace.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    tRace.advanceBy(5000);
    await hRace.flush();
    assert.equal(hRace.textCalls.length, 1);
    assert.equal(tRace.activeIntervalCount(), 0);
    hRace.hud.dispose();

    // No click clears timer
    const tNo = createFakeTimers(60_000);
    const hNo = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 3, timers: tNo });
    await hNo.recordAndStop();
    await hNo.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await hNo.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    tNo.advanceBy(10_000);
    await hNo.flush();
    assert.equal(hNo.textCalls.length, 0);
    assert.equal(tNo.activeIntervalCount(), 0);
    hNo.hud.dispose();

    // Double-tap clears timer
    const tDbl = createFakeTimers(70_000);
    const hDbl = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 3, timers: tDbl });
    await hDbl.recordAndStop();
    assert.equal(tDbl.activeIntervalCount(), 1);
    await hDbl.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.equal(tDbl.activeIntervalCount(), 0);
    tDbl.advanceBy(10_000);
    await hDbl.flush();
    assert.equal(hDbl.textCalls.length, 0);
    hDbl.hud.dispose();

    // Menu action clears timer
    const tMenu = createFakeTimers(80_000);
    const hMenu = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 3, timers: tMenu });
    await hMenu.recordAndStop();
    assert.equal(tMenu.activeIntervalCount(), 1);
    await hMenu.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.NEW_CHAT } } as EvenHubEvent);
    assert.equal(tMenu.activeIntervalCount(), 0);
    tMenu.advanceBy(10_000);
    await hMenu.flush();
    assert.equal(hMenu.textCalls.length, 0);
    hMenu.hud.dispose();

    // Dispose clears timer
    const tDisp = createFakeTimers(90_000);
    const hDisp = createConfirmHarness({ confirmBeforeSend: true, confirmAutoSeconds: 3, timers: tDisp });
    await hDisp.recordAndStop();
    assert.equal(tDisp.activeIntervalCount(), 1);
    hDisp.hud.dispose();
    assert.equal(tDisp.activeIntervalCount(), 0);
    tDisp.advanceBy(10_000);
    await hDisp.flush();
    assert.equal(hDisp.textCalls.length, 0);
  });
});
