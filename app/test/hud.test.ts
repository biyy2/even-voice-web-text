import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  AudioInputSource,
  AudioSpeakerRole,
  CreateStartUpPageContainer,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  validateEvenHubPageContainer,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import {
  BridgeApiError,
  type Bookmark,
  type BridgeApiClient,
  type HistoryItem,
  type PromptProgressResponse,
  type PromptResult,
  type SessionSummary,
} from '../src/api.js';
import { G2HudController, MAX_RECORD_MS, type HudTimerApi } from '../src/hud.js';
import { setLocale } from '../src/i18n/index.js';
import { HUD_MENU_IDS, QuietVoiceBoostSync, SiteSwitchCoordinator, type HistoryScope } from '../src/shared.js';
import { AppStorage } from '../src/storage.js';

afterEach(() => {
  setLocale('en');
});

interface FakeTimerController extends HudTimerApi {
  advanceBy(ms: number): void;
  setNow(ms: number): void;
  activeIntervalCount(): number;
  activeTimeoutCount(): number;
  fireAllIntervals(): void;
}

function createFakeTimers(initialNow = 1_000_000): FakeTimerController {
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
      if (typeof handle === 'number') {
        intervals.delete(handle);
      }
    },
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timeouts.set(id, { fn, fireAt: currentNow + ms });
      return id;
    },
    clearTimeout(handle: unknown) {
      if (typeof handle === 'number') {
        timeouts.delete(handle);
      }
    },
    advanceBy(ms: number) {
      const target = currentNow + ms;
      while (true) {
        let earliestKind: 'interval' | 'timeout' | null = null;
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, entry] of intervals.entries()) {
          if (entry.nextAt <= target && entry.nextAt < earliestAt) {
            earliestAt = entry.nextAt;
            earliestId = id;
            earliestKind = 'interval';
          }
        }
        for (const [id, entry] of timeouts.entries()) {
          if (entry.fireAt <= target && entry.fireAt < earliestAt) {
            earliestAt = entry.fireAt;
            earliestId = id;
            earliestKind = 'timeout';
          }
        }
        if (earliestId === null || earliestKind === null) break;
        currentNow = earliestAt;
        if (earliestKind === 'interval') {
          const entry = intervals.get(earliestId);
          if (!entry) continue;
          entry.nextAt += entry.ms;
          entry.fn();
        } else {
          const entry = timeouts.get(earliestId);
          if (!entry) continue;
          timeouts.delete(earliestId);
          entry.fn();
        }
      }
      currentNow = target;
    },
    setNow(ms: number) {
      currentNow = ms;
    },
    activeIntervalCount() {
      return intervals.size;
    },
    activeTimeoutCount() {
      return timeouts.size;
    },
    fireAllIntervals() {
      for (const entry of [...intervals.values()]) {
        entry.fn();
      }
    },
  };
}

interface HarnessOptions {
  voicePromptImpl?: (
    wav?: ArrayBuffer,
    opts?: {
      lang?: string;
      mode?: string;
      profile?: string;
      sessionId?: string;
      quietVoiceBoost?: boolean;
      quietVoiceStt?: string;
    },
  ) => Promise<PromptResult>;
  getPromptProgressImpl?: (sessionId?: string) => Promise<PromptProgressResponse>;
  getHistoryImpl?: (limit?: number, opts?: { site?: string; sessionId?: string }) => Promise<{ items: HistoryItem[] }>;
  sessions?: SessionSummary[];
  bookmarks?: Bookmark[];
  historyItems?: HistoryItem[];
  historyScope?: HistoryScope;
  getHistoryScope?: () => HistoryScope;
  getQuietVoiceBoost?: () => boolean;
  getQuietVoiceStt?: () => string;
  onToggleQuietVoiceBoost?: () => Promise<boolean> | boolean | void;
  hasConfig?: boolean;
  activeSiteUrl?: string;
  getActiveSiteUrl?: () => string;
  isConnected?: () => boolean;
  createPageImpl?: (payload: CreateStartUpPageContainer) => Promise<StartUpPageCreateResult>;
  maxRecordMs?: number;
  waitingTickMs?: number;
  progressPollMs?: number;
  streamingThrottleMs?: number;
  timers?: HudTimerApi;
  upgradeImpl?: (content: string) => Promise<boolean>;
  getSessions?: () => SessionSummary[];
  getSiteLabel?: () => string;
  getPromptMode?: () => 'concise' | 'detailed';
  onSwitchSite?: (target: { sessionId?: string; url: string }) => Promise<void>;
  onStreamingText?: (text: string, question: string) => void;
}

function createMockHudHarness(opts: HarnessOptions = {}) {
  const shownTexts: string[] = [];
  const startupPages: CreateStartUpPageContainer[] = [];
  const rebuiltPages: RebuildPageContainer[] = [];
  const statusChanges: string[] = [];
  const switchedTargets: Array<{ sessionId?: string; url: string }> = [];
  let eventHandler: ((ev: EvenHubEvent) => void) | null = null;
  let createPageCount = 0;
  let micOpenedCount = 0;
  let micClosedCount = 0;
  let shutdownCalled = 0;
  let newChatCalled = 0;
  let voicePromptCalls = 0;
  let activeSiteUrl = opts.activeSiteUrl ?? 'https://chatgpt.com';

  const bridge = {
    createStartUpPageContainer: async (payload: CreateStartUpPageContainer) => {
      createPageCount += 1;
      const validation = validateEvenHubPageContainer(payload);
      assert.equal(
        validation.valid,
        true,
        `createStartUpPageContainer validation failed: ${validation.valid ? '' : validation.message}`,
      );
      startupPages.push(payload);
      if (opts.createPageImpl) {
        return opts.createPageImpl(payload);
      }
      return StartUpPageCreateResult.success;
    },
    rebuildPageContainer: async (payload: RebuildPageContainer) => {
      const validation = validateEvenHubPageContainer(payload);
      assert.equal(
        validation.valid,
        true,
        `rebuildPageContainer validation failed: ${validation.valid ? '' : validation.message}`,
      );
      rebuiltPages.push(payload);
      shownTexts.push(payload.textObject?.[0]?.content ?? '');
      return true;
    },
    onEvenHubEvent(cb: (ev: EvenHubEvent) => void) {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    },
    async textContainerUpgrade(payload: { content?: string }) {
      const content = payload.content ?? '';
      if (opts.upgradeImpl) {
        await opts.upgradeImpl(content);
      }
      shownTexts.push(content);
      return true;
    },
    async audioControl(isOpen: boolean) {
      if (isOpen) micOpenedCount += 1;
      else micClosedCount += 1;
      return true;
    },
    async shutDownPageContainer() {
      shutdownCalled += 1;
      return true;
    },
  } as unknown as EvenAppBridge;

  const api = {
    hasConfig: () => opts.hasConfig ?? true,
    voicePrompt: (
      wav?: ArrayBuffer,
      vpOpts?: {
        lang?: string;
        mode?: string;
        profile?: string;
        sessionId?: string;
        quietVoiceBoost?: boolean;
      quietVoiceStt?: string;
      },
    ) => {
      voicePromptCalls += 1;
      return (
        opts.voicePromptImpl?.(wav, vpOpts) ??
        Promise.resolve({
          authRequired: false,
          transcript: 'Test Q',
          answer: 'Test A',
          pages: ['Test A\n1/1'],
          sources: null,
          profile: 'chatgpt',
        })
      );
    },
    newChat: async () => {
      newChatCalled += 1;
      return { ok: true, profile: 'chatgpt' };
    },
    getHistory: (limit?: number, reqOpts?: { site?: string; sessionId?: string }) =>
      opts.getHistoryImpl
        ? opts.getHistoryImpl(limit, reqOpts)
        : Promise.resolve({ items: opts.historyItems ?? [] }),
    getPromptProgress: (sessionId?: string) =>
      opts.getPromptProgressImpl
        ? opts.getPromptProgressImpl(sessionId)
        : Promise.resolve({ active: false, requestId: 0, seq: 0, text: '', done: true }),
    getSessions: async () => ({
      sessions: opts.sessions ?? [],
      activeSessionId: opts.sessions?.[0]?.sessionId ?? null,
      maxSessions: 4,
    }),
    getBookmarks: async () => ({ bookmarks: opts.bookmarks ?? [] }),
    activateSession: async () => ({ ok: true }),
    openSession: async () => ({ ok: true }),
  } as unknown as BridgeApiClient;

  const hud = new G2HudController(
    bridge,
    api,
    {
      getSiteLabel: opts.getSiteLabel ?? (() => 'Work Portal'),
      isConnected: opts.isConnected ?? (() => true),
      getPromptMode: opts.getPromptMode ?? (() => 'concise'),
      getWhisperLang: () => 'ko',
      getQuietVoiceBoost: opts.getQuietVoiceBoost,
      getQuietVoiceStt: opts.getQuietVoiceStt,
      onToggleQuietVoiceBoost: opts.onToggleQuietVoiceBoost,
      getHistoryScope: opts.getHistoryScope ?? (() => opts.historyScope ?? 'all'),
      getShowSttTime: () => true,
      getActiveSiteUrl: opts.getActiveSiteUrl ?? (() => activeSiteUrl),
      getSessions: opts.getSessions ?? (() => opts.sessions ?? []),
      getBookmarks: () => opts.bookmarks ?? [],
      onSwitchSite: async (target) => {
        switchedTargets.push(target);
        if (opts.onSwitchSite) {
          await opts.onSwitchSite(target);
        }
        activeSiteUrl = target.url;
      },
      onStatusChange: (text) => statusChanges.push(text),
      onStreamingText: opts.onStreamingText,
    },
    {
      ...(opts.maxRecordMs ? { maxRecordMs: opts.maxRecordMs } : {}),
      ...(opts.waitingTickMs ? { waitingTickMs: opts.waitingTickMs } : {}),
      ...(opts.progressPollMs !== undefined ? { progressPollMs: opts.progressPollMs } : {}),
      ...(opts.streamingThrottleMs !== undefined ? { streamingThrottleMs: opts.streamingThrottleMs } : {}),
      ...(opts.timers ? { timers: opts.timers } : {}),
    },
  );

  const emit = async (ev: EvenHubEvent) => {
    eventHandler?.(ev);
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  return {
    hud,
    shownTexts,
    startupPages,
    rebuiltPages,
    statusChanges,
    switchedTargets,
    getCreatePageCount: () => createPageCount,
    getRebuildPageCount: () => rebuiltPages.length,
    getMicOpenedCount: () => micOpenedCount,
    getMicClosedCount: () => micClosedCount,
    getShutdownCalled: () => shutdownCalled,
    getNewChatCalled: () => newChatCalled,
    getVoicePromptCalls: () => voicePromptCalls,
    emit,
    settle,
  };
}

describe('G2HudController immediate question and empty-speech handling', () => {
  it('shows recognized Q: transcript immediately during Thinking... before the AI reply resolves', async () => {
    setLocale('ko');
    let resolveVoice!: (res: PromptResult) => void;
    const harness = createMockHudHarness({
      voicePromptImpl: () =>
        new Promise<PromptResult>((resolve) => {
          resolveVoice = resolve;
        }),
    });

    await harness.hud.init();

    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);
    assert.equal(harness.getMicOpenedCount(), 1);
    await harness.emit({
      audioEvent: {
        audioPcm: new Uint8Array(3200),
        source: AudioInputSource.Glasses,
        direction: null,
        speakerRole: AudioSpeakerRole.Self,
      },
    } as unknown as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);

    await harness.hud.mirrorBridgeStatus('sending', 'Sending prompt...', 650, '오늘 일정 알려줘');
    const duringThinking = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(duringThinking.includes('| 생각 중 |'), `expected Thinking header, got: ${duringThinking}`);
    assert.ok(duringThinking.includes('Q: 오늘 일정 알려줘'), `expected immediate Q: line, got: ${duringThinking}`);

    await harness.hud.mirrorBridgeStatus('waiting', 'Waiting for reply...', 650);
    const duringWaiting = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(duringWaiting.includes('Q: 오늘 일정 알려줘'), `expected Q: retained during waiting, got: ${duringWaiting}`);

    resolveVoice({
      authRequired: false,
      transcript: '오늘 일정 알려줘',
      answer: '오후 2시에 회의가 있습니다.',
      pages: ['오후 2시에 회의가 있습니다.\n1/1'],
      sources: null,
      profile: 'work-portal',
      sttDurationMs: 650,
      sttProvider: 'local',
    });
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }

    const finalScreen = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(finalScreen.includes('Q: 오늘 일정 알려줘'));
    assert.ok(finalScreen.includes('A: 오후 2시에 회의가 있습니다.'));
    harness.hud.dispose();
  });

  it('shows clean empty-speech notice and returns HUD to Ready when [BLANK_AUDIO] is blocked', async () => {
    setLocale('en');
    const harness = createMockHudHarness({
      voicePromptImpl: async () => {
        throw new BridgeApiError('No speech detected in audio', 400, {
          code: 'empty_speech',
          emptySpeech: true,
          sttDurationMs: 320,
          sttProvider: 'local',
        });
      },
    });

    await harness.hud.init();
    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);
    await harness.emit({
      audioEvent: {
        audioPcm: new Uint8Array(3200),
        source: AudioInputSource.Glasses,
        direction: null,
        speakerRole: AudioSpeakerRole.Self,
      },
    } as unknown as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);

    const lastScreen = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(lastScreen.includes('| Ready |'), `expected Ready header, got: ${lastScreen}`);
    assert.ok(lastScreen.includes('No speech detected.'), `expected clean notice, got: ${lastScreen}`);
    assert.ok(!lastScreen.includes('Error:'), `must not show Error prefix: ${lastScreen}`);
    assert.ok(!lastScreen.includes('[BLANK_AUDIO]'), `must not show raw tag: ${lastScreen}`);
    assert.equal(harness.statusChanges[harness.statusChanges.length - 1], 'No speech detected.');

    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);
    assert.equal(harness.getMicOpenedCount(), 2);
    harness.hud.dispose();
  });
});

describe('G2HudController tap-only listening and safety cap', () => {
  it('uses a >= 5 minute safety cap and stays listening through silence until explicit tap', async () => {
    assert.ok(MAX_RECORD_MS >= 5 * 60 * 1000);
    setLocale('en');
    const harness = createMockHudHarness();
    await harness.hud.init();

    // Tap to start recording, emit silent chunk, wait >1.8s (old silence auto-stop was 1.5s)
    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);
    await harness.emit({
      audioEvent: {
        audioPcm: new Uint8Array(3200),
        source: AudioInputSource.Glasses,
        direction: null,
        speakerRole: AudioSpeakerRole.Self,
      },
    } as unknown as EvenHubEvent);

    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(harness.getVoicePromptCalls(), 0, 'silence must NOT auto-stop recording');
    assert.equal(harness.getMicClosedCount(), 0, 'mic must stay open until explicit tap');

    // Explicit tap stops and sends
    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);
    assert.equal(harness.getMicClosedCount(), 1);
    assert.equal(harness.getVoicePromptCalls(), 1);
    harness.hud.dispose();
  });

  it('sends captured audio when the safety cap is reached instead of discarding', async () => {
    setLocale('en');
    const harness = createMockHudHarness({ maxRecordMs: 120 });
    await harness.hud.init();

    await harness.emit({ textEvent: { eventType: 0 } } as EvenHubEvent);
    await harness.emit({
      audioEvent: {
        audioPcm: new Uint8Array(3200),
        source: AudioInputSource.Glasses,
        direction: null,
        speakerRole: AudioSpeakerRole.Self,
      },
    } as unknown as EvenHubEvent);

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(harness.getMicClosedCount(), 1);
    assert.equal(harness.getVoicePromptCalls(), 1);
    harness.hud.dispose();
  });
});

describe('G2HudController double-tap menu, Switch Site submenu, and per-site history', () => {
  it('opens in-HUD menu on double-tap without shutting down, navigates items, and goes back on double-tap', async () => {
    setLocale('en');
    const harness = createMockHudHarness({
      historyScope: 'site',
      activeSiteUrl: 'https://chatgpt.com/c/1',
      sessions: [
        {
          sessionId: 's-1',
          url: 'https://chatgpt.com/c/1',
          title: 'ChatGPT',
          active: true,
          profile: 'chatgpt',
          profileDisplay: 'ChatGPT',
          authRequired: false,
          authKind: null,
          busy: false,
          createdAt: 1,
          lastUsedAt: 2,
        },
        {
          sessionId: 's-2',
          url: 'https://claude.ai/chat/2',
          title: 'Claude',
          active: false,
          profile: 'claude',
          profileDisplay: 'Claude',
          authRequired: false,
          authKind: null,
          busy: false,
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
      bookmarks: [
        { id: 'bm-gemini', name: 'Gemini', url: 'https://gemini.google.com' },
      ],
      historyItems: [
        {
          id: 'h-chat',
          ts: '2026-12-28T05:00:00.000Z',
          url: 'https://chatgpt.com/c/1',
          profile: 'chatgpt',
          prompt: 'GPT only question',
          answer: 'GPT answer',
          pages: ['GPT answer\n1/1'],
          sources: null,
        },
        {
          id: 'h-claude',
          ts: '2026-12-28T05:01:00.000Z',
          url: 'https://claude.ai/chat/2',
          profile: 'claude',
          prompt: 'Claude only question',
          answer: 'Claude answer',
          pages: ['Claude answer\n1/1'],
          sources: null,
        },
      ],
    });

    await harness.hud.init();

    // Double-tap on main HUD opens in-HUD menu (must NOT call shutDownPageContainer)
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.equal(harness.getShutdownCalled(), 0);
    const menuScreen = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(menuScreen.includes('New Chat'));
    assert.ok(menuScreen.includes('Recent History'));
    assert.ok(menuScreen.includes('Switch Site'));
    assert.ok(menuScreen.includes('Whisper: Off'));
    assert.ok(!menuScreen.includes('Toggle Concise'));

    // Scroll down to Recent History -> tap -> verifies site-filtered history
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const histScreen = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(histScreen.includes('GPT only question'));
    assert.ok(!histScreen.includes('Claude only question'));

    // Double-tap in history list goes back to menu with the cursor still on Recent History
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    const backFromHistory = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(backFromHistory.includes('New Chat'));
    assert.ok(backFromHistory.includes('> 2. Recent History'), `expected cursor on Recent History, got: ${backFromHistory}`);

    // Scroll down once to Switch Site -> tap -> opens submenu
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const sitesScreen = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(sitesScreen.includes('ChatGPT'));
    assert.ok(sitesScreen.includes('Claude'));
    assert.ok(sitesScreen.includes('Gemini'));

    // Double-tap in Switch Site returns to menu with the cursor still on Switch Site
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    const backFromSites = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(backFromSites.includes('> 3. Switch Site'), `expected cursor on Switch Site, got: ${backFromSites}`);
    assert.equal(harness.getNewChatCalled(), 0);

    // Re-enter Switch Site, scroll to Claude, tap -> switches session and returns to main HUD
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.deepEqual(harness.switchedTargets, [{ sessionId: 's-2', url: 'https://claude.ai/chat/2' }]);
    assert.ok((harness.shownTexts[harness.shownTexts.length - 1] ?? '').includes('Ready'));

    harness.hud.dispose();
  });
});

describe('G2 Switch Site -> Work Portal end-to-end through SiteSwitchCoordinator', () => {
  const PORTAL_URL = 'https://portal.example.com/assistant';
  const SSO_URL = 'https://sso.example.com/saml2/idp/sso?sp=portal';
  const defaultBookmarks: Bookmark[] = [
    { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com' },
    { id: 'claude', name: 'Claude', url: 'https://claude.ai' },
    { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com' },
    { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai' },
    { id: 'work-portal', name: 'Work Portal', url: PORTAL_URL, profile: 'generic' },
  ];

  function sess(sessionId: string, url: string, profile: string, profileDisplay: string): SessionSummary {
    return {
      sessionId,
      url,
      title: profileDisplay,
      active: false,
      profile,
      profileDisplay,
      authRequired: false,
      authKind: null,
      busy: false,
      createdAt: 1,
      lastUsedAt: 1,
    };
  }

  /**
   * Fake bridge reproducing the real BrowserController outcomes observed with headless Chromium:
   * - fail-restore: goto fails before commit -> new tab closed, previously active Claude tab restored, HTTP 500.
   * - timeout-keep: goto times out after commit -> portal tab kept active, HTTP 500, no sessions broadcast.
   * - sso: portal redirects to sso.example.com -> new tab active, labelled by requested site.
   */
  function createFakeStack(mode: 'ok' | 'sso' | 'fail-restore' | 'timeout-keep') {
    const bridge = {
      sessions: [
        sess('s-1', 'https://claude.ai/chat/1', 'claude', 'Claude'),
        sess('s-2', 'https://chatgpt.com/c/2', 'chatgpt', 'ChatGPT'),
      ],
      active: 's-1' as string | null,
    };
    const payload = () => ({
      sessions: bridge.sessions.map((s) => ({ ...s, active: s.sessionId === bridge.active })),
      activeSessionId: bridge.active,
      maxSessions: 4,
    });
    const app = {
      ...payload(),
      siteLabel: 'Claude',
      statusMessages: [] as string[],
      requests: [] as string[],
    };
    const applyPayload = (p: ReturnType<typeof payload>) => {
      app.sessions = p.sessions;
      app.activeSessionId = p.activeSessionId;
      const active = p.sessions.find((s) => s.sessionId === p.activeSessionId);
      if (active) app.siteLabel = active.profileDisplay;
    };
    const coordinator = new SiteSwitchCoordinator({
      openSession: async (url: string) => {
        app.requests.push(`open:${url}`);
        if (mode === 'fail-restore') {
          throw new BridgeApiError(`page.goto: net::ERR_ABORTED at ${url}`, 500);
        }
        bridge.sessions.push(sess('s-3', mode === 'sso' ? SSO_URL : url, 'generic', 'Work Portal'));
        bridge.active = 's-3';
        if (mode === 'timeout-keep') {
          throw new BridgeApiError('page.goto: Timeout 45000ms exceeded.', 500);
        }
        const p = payload();
        return { ...p, session: p.sessions.find((s) => s.sessionId === 's-3')!, authRequired: false };
      },
      activateSession: async (sessionId: string) => {
        app.requests.push(`activate:${sessionId}`);
        if (!bridge.sessions.some((s) => s.sessionId === sessionId)) {
          throw new BridgeApiError(`Session not found: ${sessionId}`, 404);
        }
        bridge.active = sessionId;
        const p = payload();
        return { ...p, session: p.sessions.find((s) => s.sessionId === sessionId)!, authRequired: false };
      },
      fetchSessions: async () => payload(),
      applyResult: applyPayload,
      applyResync: applyPayload,
      onFailure: (err: unknown) => app.statusMessages.push(err instanceof Error ? err.message : String(err)),
    });
    // Mirrors PhoneControlUi.switchSiteFromHud
    const switchSiteFromHud = async (target: { sessionId?: string; url: string }) => {
      if (target.sessionId) await coordinator.activate(target.sessionId, { throwOnError: true });
      else await coordinator.open(target.url, { throwOnError: true });
    };
    const harness = createMockHudHarness({
      bookmarks: defaultBookmarks,
      getSessions: () => app.sessions,
      getSiteLabel: () => app.siteLabel,
      onSwitchSite: switchSiteFromHud,
    });
    return { bridge, app, coordinator, harness };
  }

  async function pickWorkPortalOnG2(harness: ReturnType<typeof createMockHudHarness>): Promise<string> {
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    await harness.hud.init();
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const initial = last();
    assert.equal(initial.split('\n').length, 6, `site list must fit 6 G2 lines:\n${initial}`);
    assert.ok(initial.includes('> [*] Claude'));
    assert.ok(!initial.includes('Work Portal'), `Work Portal starts below the 4-row window:\n${initial}`);
    for (let i = 0; i < 4; i += 1) {
      await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    }
    const scrolled = last();
    assert.equal(scrolled.split('\n').length, 6);
    assert.ok(scrolled.includes('> [-] Work Portal'), `scrolling must reveal Work Portal:\n${scrolled}`);
    assert.ok(scrolled.includes('2-5 of 5'));
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.settle();
    return last();
  }

  it('opens Work Portal on success and the HUD header shows Work Portal, not Claude', async () => {
    setLocale('en');
    const { bridge, app, harness } = createFakeStack('ok');
    const final = await pickWorkPortalOnG2(harness);
    assert.equal(harness.switchedTargets.length, 1);
    assert.equal(harness.switchedTargets[0]!.url, PORTAL_URL);
    assert.deepEqual(app.requests, [`open:${PORTAL_URL}`]);
    assert.equal(app.activeSessionId, 's-3');
    assert.equal(app.activeSessionId, bridge.active);
    assert.ok(final.includes('Work Portal') && final.includes('Ready'), `got: ${final}`);
    assert.ok(!final.includes('Claude'));
    harness.hud.dispose();
  });

  it('follows an SSO redirect (sso.example.com) and still activates the Work Portal tab', async () => {
    setLocale('en');
    const { bridge, app, harness } = createFakeStack('sso');
    const final = await pickWorkPortalOnG2(harness);
    assert.equal(app.activeSessionId, 's-3');
    assert.equal(bridge.active, 's-3');
    assert.equal(app.sessions.find((s) => s.sessionId === 's-3')!.url, SSO_URL);
    assert.equal(app.siteLabel, 'Work Portal');
    assert.ok(final.includes('Work Portal') && !final.includes('Claude'), `got: ${final}`);
    harness.hud.dispose();
  });

  it('shows "Switch site failed" (not a stale Claude "Ready") when the bridge restores Claude after a failed open', async () => {
    setLocale('en');
    const { bridge, app, harness } = createFakeStack('fail-restore');
    const final = await pickWorkPortalOnG2(harness);
    assert.ok(final.includes('Switch site failed:'), `failure must be visible on G2, got: ${final}`);
    assert.ok(final.includes('ERR_ABORTED'));
    assert.ok(final.split('\n')[0]!.includes('Claude'), 'header truthfully reports the still-active tab');
    assert.equal(app.activeSessionId, 's-1');
    assert.equal(app.activeSessionId, bridge.active);
    assert.equal(app.statusMessages.length, 1);
    harness.hud.dispose();
  });

  it('resyncs to the bridge-activated portal tab after a post-commit timeout so mirror/HUD stop targeting Claude', async () => {
    setLocale('en');
    const { bridge, app, harness } = createFakeStack('timeout-keep');
    const final = await pickWorkPortalOnG2(harness);
    assert.equal(bridge.active, 's-3');
    assert.equal(app.activeSessionId, 's-3', 'app must follow the bridge, otherwise screenshots/prompts keep using Claude');
    assert.equal(app.siteLabel, 'Work Portal');
    assert.ok(final.includes('Switch site failed:') && final.includes('Timeout'), `got: ${final}`);
    assert.ok(final.split('\n')[0]!.includes('Work Portal'));
    harness.hud.dispose();
  });

  it('shows the failure when activating a live tab that no longer exists', async () => {
    setLocale('en');
    const { app, coordinator } = createFakeStack('ok');
    await assert.rejects(coordinator.activate('s-9', { throwOnError: true }), /Session not found: s-9/);
    assert.equal(app.activeSessionId, 's-1');
    assert.deepEqual(app.statusMessages, ['Session not found: s-9']);
  });
});

describe('G2HudController refreshHeader across HUD modes', () => {
  it('updates header immediately on idle, answer (preserving page), recording, busy (transcribing/thinking), and auth', async () => {
    setLocale('en');
    let promptMode: 'concise' | 'detailed' = 'concise';
    const harness = createMockHudHarness({
      getPromptMode: () => promptMode,
      getSiteLabel: () => 'Claude',
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.showIdle();
    assert.ok(last().includes('Concise'), `expected Concise on idle: ${last()}`);

    // idle
    promptMode = 'detailed';
    await harness.hud.refreshHeader();
    assert.ok(last().includes('Full'), `expected Full on idle: ${last()}`);

    // answer (preserve pageIndex === 1)
    promptMode = 'concise';
    await harness.hud.showAnswerPages(['Page one\n1/2', 'Page two\n2/2']);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('Concise') && last().includes('Page two'));
    promptMode = 'detailed';
    await harness.hud.refreshHeader();
    assert.ok(last().includes('Full') && last().includes('Page two'), `expected Full page 2: ${last()}`);

    // recording
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('Full') && last().includes('Listening'));
    promptMode = 'concise';
    await harness.hud.refreshHeader();
    assert.ok(last().includes('Concise') && last().includes('Listening'), `expected Concise recording: ${last()}`);

    // exit recording -> busy/transcribing
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.hud.mirrorBridgeStatus('transcribing', 'Transcribing...');
    assert.ok(last().includes('Concise') && last().includes('Transcribing'));
    promptMode = 'detailed';
    await harness.hud.refreshHeader();
    assert.ok(last().includes('Full') && last().includes('Transcribing'), `expected Full transcribing: ${last()}`);

    // busy/thinking (keeps Q: line)
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 400, 'What is 2+2?');
    assert.ok(last().includes('Full') && last().includes('Thinking') && last().includes('Q: What is 2+2?'), `expected Full thinking + Q: ${last()}`);
    promptMode = 'concise';
    await harness.hud.refreshHeader();
    assert.ok(
      last().includes('Concise') && last().includes('Thinking') && last().includes('Q: What is 2+2?'),
      `expected Concise thinking with Q: ${last()}`,
    );

    // auth (keeps auth message)
    await harness.hud.mirrorBridgeStatus('auth_required', 'Complete login');
    assert.ok(last().includes('Concise') && last().includes('Complete login'));
    promptMode = 'detailed';
    await harness.hud.refreshHeader();
    assert.ok(last().includes('Full') && last().includes('Complete login'), `expected Full auth: ${last()}`);

    harness.hud.dispose();
  });

  it('does not disturb menu, switch_site, history_list, or history_detail, and refreshes when returning to answer', async () => {
    setLocale('en');
    let promptMode: 'concise' | 'detailed' = 'concise';
    const harness = createMockHudHarness({
      getPromptMode: () => promptMode,
      getSiteLabel: () => 'ChatGPT',
      activeSiteUrl: 'https://chatgpt.com/c/1',
      sessions: [
        {
          sessionId: 's-1',
          url: 'https://chatgpt.com/c/1',
          title: 'ChatGPT',
          active: true,
          profile: 'chatgpt',
          profileDisplay: 'ChatGPT',
          authRequired: false,
          authKind: null,
          busy: false,
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
      historyItems: [
        {
          id: 'h-1',
          ts: '2026-12-28T05:00:00.000Z',
          url: 'https://chatgpt.com/c/1',
          profile: 'chatgpt',
          prompt: 'Hello?',
          answer: 'World!',
          pages: ['World!\n1/1'],
          sources: null,
        },
      ],
    });

    await harness.hud.init();
    await harness.hud.showAnswerPages(['Saved answer\n1/1']);
    assert.ok((harness.shownTexts[harness.shownTexts.length - 1] ?? '').includes('Concise'));

    // menu
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    const countAfterMenu = harness.shownTexts.length;
    promptMode = 'detailed';
    await harness.hud.refreshHeader();
    assert.equal(harness.shownTexts.length, countAfterMenu, 'menu must not be disturbed');

    // history_list
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const countAfterHistList = harness.shownTexts.length;
    await harness.hud.refreshHeader();
    assert.equal(harness.shownTexts.length, countAfterHistList, 'history_list must not be disturbed');

    // history_detail
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const countAfterHistDetail = harness.shownTexts.length;
    await harness.hud.refreshHeader();
    assert.equal(harness.shownTexts.length, countAfterHistDetail, 'history_detail must not be disturbed');

    // back to history_list -> menu -> switch_site
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    const countAfterSites = harness.shownTexts.length;
    await harness.hud.refreshHeader();
    assert.equal(harness.shownTexts.length, countAfterSites, 'switch_site must not be disturbed');

    // back to menu -> back to main answer -> should now show updated "Full" header!
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    const returned = harness.shownTexts[harness.shownTexts.length - 1] ?? '';
    assert.ok(returned.includes('Full') && returned.includes('Saved answer'), `expected refreshed Full header: ${returned}`);

    harness.hud.dispose();
  });
});

describe('v0.1.9 G2HudController waiting indicator and timer guards', () => {
  it('progresses 0s -> 1s -> 2s -> 3s -> 4s via textContainerUpgrade without rebuilding page', async () => {
    setLocale('en');
    const timers = createFakeTimers(10_000);
    const harness = createMockHudHarness({ timers, getSiteLabel: () => 'Claude' });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    assert.equal(harness.getCreatePageCount(), 1);

    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 300, 'What is the weather?');
    assert.equal(timers.activeIntervalCount(), 1);
    assert.ok(last().endsWith('\nQ: What is the weather?\nA: waiting. 0s'), `got: ${last()}`);

    const flush = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    timers.advanceBy(1000);
    await flush();
    assert.ok(last().endsWith('\nQ: What is the weather?\nA: waiting. 1s'), `got: ${last()}`);

    timers.advanceBy(1000);
    await flush();
    assert.ok(last().endsWith('\nQ: What is the weather?\nA: waiting.. 2s'), `got: ${last()}`);

    timers.advanceBy(1000);
    await flush();
    assert.ok(last().endsWith('\nQ: What is the weather?\nA: waiting... 3s'), `got: ${last()}`);

    timers.advanceBy(1000);
    await flush();
    assert.ok(last().endsWith('\nQ: What is the weather?\nA: waiting. 4s'), `got: ${last()}`);

    assert.equal(harness.getCreatePageCount(), 1, 'ticks must never call createStartUpPageContainer');

    // Redundant tick in the same elapsed second must not issue an extra upgrade write
    const writesBefore = harness.shownTexts.length;
    timers.fireAllIntervals();
    await flush();
    assert.equal(harness.shownTexts.length, writesBefore);

    // Wall-clock jump computes elapsed seconds from startedAt without drift
    timers.setNow(10_000 + 9_000);
    timers.fireAllIntervals();
    await flush();
    assert.ok(last().endsWith('\nA: waiting... 9s'), `expected 9s from wall clock, got: ${last()}`);

    harness.hud.dispose();
    assert.equal(timers.activeIntervalCount(), 0);
  });

  it('does not reset elapsed seconds on repeated sending/waiting/streaming events, but resets on new transcribing', async () => {
    setLocale('en');
    const timers = createFakeTimers(5_000);
    const harness = createMockHudHarness({ timers, getSiteLabel: () => 'Claude' });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 200, 'First Q');
    assert.ok(last().endsWith('\nA: waiting. 0s'));

    timers.advanceBy(3000);
    await harness.settle();
    assert.ok(last().endsWith('\nA: waiting... 3s'));

    // Repeated status events for same request must NOT reset counter to 0
    await harness.hud.mirrorBridgeStatus('waiting', 'Waiting...');
    assert.ok(last().endsWith('\nA: waiting... 3s'), `waiting reset counter: ${last()}`);
    await harness.hud.mirrorBridgeStatus('streaming', 'Streaming...');
    assert.ok(last().endsWith('\nA: waiting... 3s'), `streaming reset counter: ${last()}`);
    await harness.hud.mirrorBridgeStatus('sending', 'Sending again...');
    assert.ok(last().endsWith('\nA: waiting... 3s'), `sending reset counter: ${last()}`);

    // New transcribing stops old counter; next sending starts fresh at 0s
    await harness.hud.mirrorBridgeStatus('transcribing', 'Transcribing...');
    assert.equal(timers.activeIntervalCount(), 0);

    timers.setNow(20_000);
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 250, 'Second Q');
    assert.equal(timers.activeIntervalCount(), 1);
    assert.ok(last().endsWith('\nQ: Second Q\nA: waiting. 0s'), `expected fresh 0s: ${last()}`);

    harness.hud.dispose();
  });

  it('stops timer and guards against stale async ticks when answer arrives, error occurs, or screen changes', async () => {
    setLocale('en');
    const timers = createFakeTimers(1_000);
    const blocked: { release: (() => void) | null } = { release: null };
    let blockNextWaitingUpgrade = false;

    const harness = createMockHudHarness({
      timers,
      getSiteLabel: () => 'Claude',
      activeSiteUrl: 'https://claude.ai/chat/1',
      sessions: [
        {
          sessionId: 's-1',
          url: 'https://claude.ai/chat/1',
          title: 'Claude',
          active: true,
          profile: 'claude',
          profileDisplay: 'Claude',
          authRequired: false,
          authKind: null,
          busy: false,
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
      bookmarks: [{ id: 'bm-claude', name: 'Claude', url: 'https://claude.ai' }],
      historyItems: [
        {
          id: 'h-1',
          ts: '2026-12-28T05:00:00.000Z',
          url: 'https://claude.ai/chat/1',
          profile: 'generic',
          prompt: 'History question',
          answer: 'History answer',
          pages: ['History answer\n1/1'],
          sources: null,
        },
      ],
      upgradeImpl: async (content) => {
        if (blockNextWaitingUpgrade && content.includes('A: waiting. 1s')) {
          blockNextWaitingUpgrade = false;
          await new Promise<void>((resolve) => {
            blocked.release = resolve;
          });
        }
        return true;
      },
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();

    // 1) Async race: tick 1s upgrade starts, answer arrives before it resolves -> answer wins
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Race Q');
    blockNextWaitingUpgrade = true;
    timers.advanceBy(1000);
    await Promise.resolve();
    const answerPromise = harness.hud.showAnswerPages(['Final answer\n1/1'], {
      question: 'Race Q',
      answer: 'Final answer',
    });
    assert.equal(timers.activeIntervalCount(), 0);
    blocked.release?.();
    await answerPromise;
    await harness.settle();
    assert.ok(last().includes('A: Final answer'), `answer must remain final screen, got: ${last()}`);

    // 2) phase 'done' stops timer
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Done Q');
    assert.equal(timers.activeIntervalCount(), 1);
    await harness.hud.mirrorBridgeStatus('done', 'Done');
    assert.equal(timers.activeIntervalCount(), 0);

    // 3) phase 'error' stops timer
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Err Q');
    assert.equal(timers.activeIntervalCount(), 1);
    await harness.hud.mirrorBridgeStatus('error', 'Bridge failure');
    assert.equal(timers.activeIntervalCount(), 0);
    assert.ok(last().includes('Bridge failure'));

    // 4) 'No speech detected' stops timer
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, '');
    assert.equal(timers.activeIntervalCount(), 1);
    assert.ok(last().endsWith('\nA: waiting. 0s'), 'empty question still shows waiting line');
    await harness.hud.mirrorBridgeStatus('idle', 'No speech detected');
    assert.equal(timers.activeIntervalCount(), 0);
    assert.ok(last().includes('No speech detected.'));

    // 5) auth_required stops timer
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Auth Q');
    assert.equal(timers.activeIntervalCount(), 1);
    await harness.hud.mirrorBridgeStatus('auth_required', 'Sign in on phone');
    assert.equal(timers.activeIntervalCount(), 0);

    // 6) openInHudMenu stops timer
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Menu Q');
    assert.equal(timers.activeIntervalCount(), 1);
    await harness.hud.openInHudMenu();
    assert.equal(timers.activeIntervalCount(), 0);
    assert.ok(last().includes('New Chat'));

    // 7) opening Recent History from menu shows bookmark name right after item number
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('> [+] 1. Claude · History question'), `expected bookmark name in HUD history: ${last()}`);

    // 8) showIdle and dispose stop timer
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Idle Q');
    assert.equal(timers.activeIntervalCount(), 1);
    await harness.hud.showIdle();
    assert.equal(timers.activeIntervalCount(), 0);

    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Dispose Q');
    assert.equal(timers.activeIntervalCount(), 1);
    harness.hud.dispose();
    assert.equal(timers.activeIntervalCount(), 0);
    const writesAfterDispose = harness.shownTexts.length;
    timers.advanceBy(5000);
    await harness.settle();
    assert.equal(harness.shownTexts.length, writesAfterDispose);
  });
});

describe('v0.2.0 G2HudController real-time streaming display', () => {
  it('stops waiting timer immediately on first partial, stays on page 1 as pages grow, avoids redundant writes, and preserves manual paging', async () => {
    setLocale('en');
    const timers = createFakeTimers(100_000);
    let progressResp: PromptProgressResponse = { active: true, requestId: 1, seq: 0, text: '', done: false };
    const streamedToWebView: string[] = [];

    const harness = createMockHudHarness({
      timers,
      getSiteLabel: () => 'Claude',
      progressPollMs: 450,
      streamingThrottleMs: 450,
      getPromptProgressImpl: async () => progressResp,
      onStreamingText: (text) => streamedToWebView.push(text),
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 200, 'Explain streaming');
    assert.equal(timers.activeIntervalCount(), 1);
    assert.ok(last().endsWith('A: waiting. 0s'));

    // First poll returns empty text -> stays on waiting indicator
    timers.advanceBy(450);
    await harness.settle();
    assert.equal(timers.activeIntervalCount(), 1);
    assert.ok(last().includes('A: waiting. 0s'));

    // Next poll returns first partial text (1 page) -> immediately stops waiting timer & shows page 1/1
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, idx) => `Line ${from + idx} chunk`).join('\n');
    const part1Page = lines(1, 5);
    progressResp = { active: true, requestId: 1, seq: 1, text: part1Page, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.equal(timers.activeIntervalCount(), 0, 'waiting timer must stop immediately on first partial');
    assert.equal(harness.getCreatePageCount(), 1, 'streaming must not rebuild page');
    assert.ok(last().includes('Line 1 chunk'), `expected page 1 content, got: ${last()}`);
    assert.ok(last().endsWith('\n1/1'), `expected 1/1 indicator, got: ${last()}`);
    assert.equal(streamedToWebView[streamedToWebView.length - 1], part1Page);

    // Unchanged partial must NOT trigger another upgrade write
    const countAfterPart1 = harness.shownTexts.length;
    timers.advanceBy(450);
    await harness.settle();
    assert.equal(harness.shownTexts.length, countAfterPart1);

    // Grows to 2 pages -> stays on page 1, page indicator updates 1/1 -> 1/2
    const part2Pages = lines(1, 8);
    progressResp = { active: true, requestId: 1, seq: 2, text: part2Pages, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().includes('Line 1 chunk'), `must stay on page 1, got: ${last()}`);
    assert.ok(!last().includes('Line 8 chunk'), `must not jump to tail page, got: ${last()}`);
    assert.ok(last().endsWith('\n1/2'), `expected 1/2 indicator, got: ${last()}`);

    // Appending text on page 2 without changing page 1 or total page count must NOT write HUD
    const countBeforeSamePageCount = harness.shownTexts.length;
    const part2PagesSameCount = lines(1, 10);
    progressResp = { active: true, requestId: 1, seq: 3, text: part2PagesSameCount, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.equal(harness.shownTexts.length, countBeforeSamePageCount, 'must skip redundant write when visible page and page count unchanged');

    // Grows to 3 pages -> stays on page 1, page indicator updates 1/2 -> 1/3
    const part3Pages = lines(1, 16);
    progressResp = { active: true, requestId: 1, seq: 4, text: part3Pages, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().includes('Line 1 chunk'), `must stay on page 1, got: ${last()}`);
    assert.ok(last().endsWith('\n1/3'), `expected 1/3 indicator, got: ${last()}`);

    // User manually pages to page 2/3 -> stays on page 2 even as page 4 arrives
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n2/3'), `expected 2/3 after next gesture, got: ${last()}`);

    const part4Pages = lines(1, 22);
    progressResp = { active: true, requestId: 1, seq: 5, text: part4Pages, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().endsWith('\n2/4'), `expected to stay on page 2 with updated total 2/4, got: ${last()}`);

    // User steps to last page (4/4) -> must NOT re-enable tail following when page 5 arrives
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n3/4'));
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n4/4'));

    const part5Pages = lines(1, 29);
    progressResp = { active: true, requestId: 1, seq: 6, text: part5Pages, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().endsWith('\n4/5'), `reaching last page manually must not re-enable tail follow, got: ${last()}`);

    // User steps back to page 1 (1/5) -> stays on page 1 when page 6 arrives
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n1/5'));

    const part6Pages = lines(1, 35);
    progressResp = { active: true, requestId: 1, seq: 7, text: part6Pages, done: false };
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().endsWith('\n1/6'), `returning to page 1 must stay on page 1, got: ${last()}`);

    // Move to page 2 and verify final answer preserves page 2 even if mirrorBridgeStatus('done') arrives first
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n2/6'));
    await harness.hud.mirrorBridgeStatus('done', 'Reply ready');
    await harness.hud.showAnswerPages([], {
      question: 'Explain streaming',
      answer: part6Pages,
    });
    assert.equal(timers.activeTimeoutCount(), 0, 'poller must stop on final answer');
    assert.ok(last().endsWith('\n2/6'), `final answer must preserve user page 2/6, got: ${last()}`);

    harness.hud.dispose();
  });

  it('prevents queued throttled writes from overwriting a manually navigated page and clamps final page', async () => {
    setLocale('en');
    const timers = createFakeTimers(200_000);
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, idx) => `Line ${from + idx} item`).join('\n');
    let progressResp: PromptProgressResponse = {
      active: true,
      requestId: 1,
      seq: 1,
      text: lines(1, 16), // 3 pages
      done: false,
    };

    let blockNextUpgrade = false;
    const blockedUpgrade: { release: (() => void) | null } = { release: null };
    const harness = createMockHudHarness({
      timers,
      getSiteLabel: () => 'Claude',
      progressPollMs: 450,
      streamingThrottleMs: 450,
      getPromptProgressImpl: async () => progressResp,
      upgradeImpl: async () => {
        if (blockNextUpgrade) {
          blockNextUpgrade = false;
          await new Promise<void>((resolve) => {
            blockedUpgrade.release = resolve;
          });
        }
        return true;
      },
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Throttle Q');
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().endsWith('\n1/3'));

    // Schedule a throttled update within the 450ms window that grows to 4 pages, then manually page before timer fires
    progressResp = { active: true, requestId: 1, seq: 2, text: lines(1, 22), done: false };
    timers.setNow(timers.now() + 100);
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().endsWith('\n1/4'));

    // Now block an in-flight upgrade so a throttled write queues behind it, then user navigates before the queued write executes
    progressResp = { active: true, requestId: 1, seq: 3, text: lines(1, 29), done: false };
    blockNextUpgrade = true;
    timers.advanceBy(450); // triggers poll -> upgrade starts and blocks
    await Promise.resolve();
    await Promise.resolve();

    // While previous upgrade is blocked, user scrolls to page 2 -> queues after blocked upgrade and increments navSeq
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    blockedUpgrade.release?.();
    await harness.settle();
    assert.ok(last().endsWith('\n2/5'), `user navigation must win over blocked write, got: ${last()}`);

    // Final answer is shorter (only 1 page) -> clamps safely to page 1/1
    await harness.hud.showAnswerPages([], { question: 'Throttle Q', answer: 'Short final' });
    assert.ok(last().endsWith('\n1/1'), `expected clamped 1/1, got: ${last()}`);

    // New external prompt starts back on page 1
    progressResp = { active: true, requestId: 2, seq: 1, text: lines(1, 16), done: false };
    await harness.hud.beginExternalPromptWaiting('New external Q');
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().includes('Q: New external Q'));
    assert.ok(last().endsWith('\n1/3'), `new external prompt must start at 1/3, got: ${last()}`);

    // Navigate to page 2, then start a new voice prompt -> starts back at page 1
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n2/3'));
    await harness.hud.mirrorBridgeStatus('transcribing', 'Transcribing...');
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 120, 'New voice Q');
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().includes('Q: New voice Q'));
    assert.ok(last().endsWith('\n1/3'), `new voice prompt must start at 1/3, got: ${last()}`);

    // New sending status arriving directly while previous stream is still active resets to page 1
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n2/3'));
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 130, 'Third Q');
    timers.advanceBy(450);
    await harness.settle();
    assert.ok(last().includes('Q: Third Q'));
    assert.ok(last().endsWith('\n1/3'), `new sending during active stream must reset to 1/3, got: ${last()}`);

    harness.hud.dispose();
  });

  it('guards against late streaming polls after final answer, error, menu switch, and dispose', async () => {
    setLocale('en');
    const timers = createFakeTimers(50_000);
    let resolveDelayedPoll!: (r: PromptProgressResponse) => void;
    let delayNext = false;

    const harness = createMockHudHarness({
      timers,
      getSiteLabel: () => 'Claude',
      progressPollMs: 450,
      getPromptProgressImpl: () => {
        if (delayNext) {
          delayNext = false;
          return new Promise<PromptProgressResponse>((resolve) => {
            resolveDelayedPoll = resolve;
          });
        }
        return Promise.resolve({ active: true, requestId: 1, seq: 1, text: 'Stream chunk', done: false });
      },
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Race Q');
    delayNext = true;
    timers.advanceBy(450);
    await Promise.resolve();

    // Final answer arrives while poll is in flight
    await harness.hud.showAnswerPages(['Final wins\n1/1'], { question: 'Race Q', answer: 'Final wins' });
    resolveDelayedPoll({ active: true, requestId: 1, seq: 9, text: 'LATE STALE CHUNK', done: false });
    await harness.settle();
    assert.ok(last().includes('A: Final wins'), `stale poll overwrote final answer: ${last()}`);
    assert.ok(!last().includes('LATE STALE CHUNK'));

    // Error stops poller
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Err Q');
    await harness.hud.mirrorBridgeStatus('error', 'Boom');
    assert.equal(timers.activeTimeoutCount(), 0);
    assert.ok(last().includes('Boom'));

    // Menu switch stops poller
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Menu Q');
    await harness.hud.openInHudMenu();
    assert.equal(timers.activeTimeoutCount(), 0);

    // Dispose stops poller
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Dispose Q');
    harness.hud.dispose();
    assert.equal(timers.activeTimeoutCount(), 0);
  });

  it('silently falls back to waiting indicator when progress endpoint returns 404', async () => {
    setLocale('en');
    const timers = createFakeTimers(20_000);
    let pollCount = 0;

    const harness = createMockHudHarness({
      timers,
      getSiteLabel: () => 'Claude',
      progressPollMs: 450,
      getPromptProgressImpl: async () => {
        pollCount += 1;
        throw new BridgeApiError('Not found', 404);
      },
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Old bridge Q');
    timers.advanceBy(450);
    await harness.settle();
    assert.equal(pollCount, 1);
    assert.equal(timers.activeIntervalCount(), 1, 'waiting indicator must stay active after 404');

    // Stops polling after 404 for the rest of this request
    timers.advanceBy(2000);
    await harness.settle();
    assert.equal(pollCount, 1, 'must not spam 404 progress endpoint');
    assert.ok(last().includes('A: waiting.. 2s'), `waiting timer must keep ticking, got: ${last()}`);

    harness.hud.dispose();
  });
});

describe('v0.2.0 Recent History scope option (all vs site)', () => {
  it('supports default all mode, site filter mode, bookmark names, and immediate refreshForHistoryScope', async () => {
    setLocale('ko');
    let scope: HistoryScope = 'all';
    const historyCalls: Array<{ limit?: number; opts?: { site?: string; sessionId?: string } }> = [];
    const items: HistoryItem[] = [
      {
        id: 'h-claude',
        ts: '2026-12-28T05:01:00.000Z',
        url: 'https://claude.ai/chat/1',
        profile: 'claude',
        siteLabel: 'Claude',
        prompt: '클로드 질문',
        answer: '클로드 답변',
        pages: ['클로드 답변\n1/1'],
        sources: null,
      },
      {
        id: 'h-gpt',
        ts: '2026-12-28T05:00:00.000Z',
        url: 'https://chatgpt.com/c/2',
        profile: 'chatgpt',
        siteLabel: 'ChatGPT',
        prompt: 'GPT 질문',
        answer: 'GPT 답변',
        pages: ['GPT 답변\n1/1'],
        sources: null,
      },
    ];

    const harness = createMockHudHarness({
      getSiteLabel: () => 'Claude',
      activeSiteUrl: 'https://claude.ai/chat/1',
      getHistoryScope: () => scope,
      bookmarks: [{ id: 'bm-claude', name: 'Claude', url: 'https://claude.ai' }],
      getHistoryImpl: async (limit, opts) => {
        historyCalls.push({ limit, opts });
        return { items };
      },
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.hud.openInHudMenu();
    assert.ok(last().includes('2. 최근 기록 (전체)'), `all mode menu label mismatch: ${last()}`);

    // Open Recent History in 'all' mode -> no site/sessionId sent, all sites visible with bookmark name
    await harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(historyCalls[0]?.opts, undefined);
    assert.ok(last().startsWith('최근 기록 (전체)'), `all mode header mismatch: ${last()}`);
    assert.ok(last().includes('1. Claude · 클로드 질문'), last());
    assert.ok(last().includes('2. ChatGPT · GPT 질문'), last());

    // Switch to 'site' mode immediately while viewing Recent History
    scope = 'site';
    await harness.hud.refreshForHistoryScope();
    assert.equal(historyCalls[1]?.opts?.site, 'https://claude.ai/chat/1');
    assert.ok(last().startsWith('최근 기록 (Claude 필터)'), `site mode header mismatch: ${last()}`);
    assert.ok(last().includes('1. Claude · 클로드 질문'), last());
    assert.ok(!last().includes('GPT 질문'), `site mode must filter out ChatGPT: ${last()}`);

    // Return to menu -> menu item label immediately reflects 'site' mode
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('2. 최근 기록 (Claude 필터)'), `site mode menu label mismatch: ${last()}`);

    harness.hud.dispose();
  });
});

describe('v0.2.0 follow-up: startup question screen and OS contextual menu', () => {
  it('starts directly on the question screen with active bookmark name and valid OS menuObject, and immediate tap starts recording', async () => {
    setLocale('ko');
    const harness = createMockHudHarness({
      getSiteLabel: () => 'Perplexity',
      activeSiteUrl: 'https://www.perplexity.ai',
      historyScope: 'site',
      bookmarks: [{ id: 'bm-px', name: 'Perplexity', url: 'https://www.perplexity.ai' }],
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    assert.equal(harness.startupPages.length, 1);
    const startupContent = harness.startupPages[0]?.textObject?.[0]?.content ?? '';
    assert.ok(startupContent.startsWith('Perplexity | '), `unexpected startup screen: ${startupContent}`);
    assert.ok(startupContent.includes('속삭임: 꺼짐'), `expected whisper status on startup header: ${startupContent}`);
    assert.ok(!startupContent.includes('1. 새 대화'), `startup must not show in-HUD menu: ${startupContent}`);
    assert.ok(!startupContent.includes('2. 최근 기록'), `startup must not show in-HUD menu: ${startupContent}`);
    assert.ok(!startupContent.includes('3. 사이트 전환'), `startup must not show in-HUD menu: ${startupContent}`);

    const menuItems = harness.startupPages[0]?.menuObject?.menuItems ?? [];
    assert.equal(menuItems.length, 4);
    assert.deepEqual(
      menuItems.map((m) => m.itemID),
      [1, 2, 3, 4],
    );
    for (const item of menuItems) {
      assert.ok(Buffer.byteLength(item.itemName ?? '', 'utf8') <= 32, `item exceeds 32 UTF-8 bytes: ${item.itemName}`);
    }
    assert.equal(harness.shownTexts.length, 0, 'no redundant textContainerUpgrade on unchanged startup');
    assert.equal(harness.getRebuildPageCount(), 0);

    // Immediate tap starts recording directly
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(harness.getMicOpenedCount(), 1);
    assert.ok(last().startsWith('Perplexity | '), last());

    harness.hud.dispose();
  });

  it('keeps startup on the question screen on FOREGROUND_ENTER, LONG_PRESS, LONG_PRESS_RELEASE, idle status, and locale refresh', async () => {
    setLocale('en');
    const harness = createMockHudHarness({
      getSiteLabel: () => 'Claude',
      activeSiteUrl: 'https://claude.ai',
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    const startupContent = harness.startupPages[0]?.textObject?.[0]?.content ?? '';
    assert.ok(startupContent.startsWith('Claude | '));

    await harness.emit({ sysEvent: { eventType: OsEventTypeList.FOREGROUND_ENTER_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } } as EvenHubEvent);
    await harness.hud.mirrorBridgeStatus('idle', 'Ready');
    assert.equal(harness.shownTexts.length, 0, 'events must not switch startup to menu');
    assert.equal(harness.getRebuildPageCount(), 0);

    setLocale('ko');
    await harness.hud.refreshForLocale();
    assert.ok(last().startsWith('Claude | '), last());
    assert.ok(!last().includes('1. 새 대화'), `locale refresh must stay on question screen: ${last()}`);

    harness.hud.dispose();
  });

  it('fixes startup race when site label/connection/OS menu change while createStartUpPageContainer is awaiting', async () => {
    setLocale('ko');
    let connected = false;
    let siteLabel = 'AI';
    let siteUrl = '';
    let resolveCreate!: (res: StartUpPageCreateResult) => void;

    const harness = createMockHudHarness({
      isConnected: () => connected,
      getSiteLabel: () => siteLabel,
      getActiveSiteUrl: () => siteUrl,
      historyScope: 'site',
      createPageImpl: () =>
        new Promise<StartUpPageCreateResult>((resolve) => {
          resolveCreate = resolve;
        }),
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    const initPromise = harness.hud.init();
    await Promise.resolve();

    // Bridge connects and resolves site label while startup page creation is in flight
    connected = true;
    siteLabel = 'Claude';
    siteUrl = 'https://claude.ai/chat/1';
    await harness.hud.refreshHeader(); // returns early while started === false

    resolveCreate(StartUpPageCreateResult.success);
    await initPromise;

    assert.equal(harness.getRebuildPageCount(), 1, 'should rebuild once to sync changed text and OS menu');
    assert.ok(last().startsWith('Claude | '), `stale pre-connect screen remained: ${last()}`);
    assert.equal(harness.rebuiltPages[0]?.menuObject?.menuItems?.[1]?.itemName, '최근 기록 (Claude 필터)');

    harness.hud.dispose();
  });

  it('supports OS menuItemClickEvent from startup question screen and returns directly to question screen on double-tap', async () => {
    setLocale('ko');
    const historyItems: HistoryItem[] = [
      {
        id: 'h1',
        ts: '2026-12-28T05:01:00.000Z',
        url: 'https://claude.ai/chat/1',
        profile: 'claude',
        siteLabel: 'Claude',
        prompt: '질문 1',
        answer: '답변 1',
        pages: ['답변 1\n1/1'],
        sources: null,
      },
    ];
    const harness = createMockHudHarness({
      getSiteLabel: () => 'Claude',
      activeSiteUrl: 'https://claude.ai/chat/1',
      historyItems,
      sessions: [
        {
          sessionId: 's1',
          url: 'https://claude.ai/chat/1',
          title: 'Claude',
          profile: 'claude',
          profileDisplay: 'Claude',
          authRequired: false,
          authKind: null,
          busy: false,
          createdAt: 1,
          lastUsedAt: 2,
          active: true,
        },
        {
          sessionId: 's2',
          url: 'https://chatgpt.com',
          title: 'ChatGPT',
          profile: 'chatgpt',
          profileDisplay: 'ChatGPT',
          authRequired: false,
          authKind: null,
          busy: false,
          createdAt: 1,
          lastUsedAt: 1,
          active: false,
        },
      ],
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();

    // OS menu -> RECENT_HISTORY -> double-tap returns directly to question screen
    await harness.emit({ menuItemClickEvent: { itemID: 2 } } as EvenHubEvent);
    assert.ok(last().startsWith('최근 기록 (전체)'), last());
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().startsWith('Claude | '), last());
    assert.ok(!last().includes('1. 새 대화'), `should return to question screen, not in-HUD menu: ${last()}`);

    // OS menu -> SWITCH_SITE -> double-tap returns directly to question screen
    await harness.emit({ menuItemClickEvent: { itemID: 3 } } as EvenHubEvent);
    assert.ok(last().includes('Claude'), last());
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().startsWith('Claude | '), last());
    assert.ok(!last().includes('1. 새 대화'), `should return to question screen, not in-HUD menu: ${last()}`);

    // OS menu -> NEW_CHAT calls newChat and returns to question screen
    await harness.emit({ menuItemClickEvent: { itemID: 1 } } as EvenHubEvent);
    assert.equal(harness.getNewChatCalled(), 1);
    assert.ok(last().startsWith('Claude | '), last());

    harness.hud.dispose();
  });

  it('keeps double-tap in-HUD text menu working without calling shutDownPageContainer', async () => {
    setLocale('ko');
    const harness = createMockHudHarness({
      getSiteLabel: () => 'Claude',
      activeSiteUrl: 'https://claude.ai',
    });
    const last = () => harness.shownTexts[harness.shownTexts.length - 1] ?? '';

    await harness.hud.init();
    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('1. 새 대화'), last());
    assert.equal(harness.getShutdownCalled(), 0);

    await harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().startsWith('Claude | '), last());
    assert.ok(!last().includes('1. 새 대화'), last());
    assert.equal(harness.getShutdownCalled(), 0);

    harness.hud.dispose();
  });

  it('rebuilds OS menu only when signature changes, never during recording/busy, and keeps long site labels <= 32 UTF-8 bytes', async () => {
    setLocale('ko');
    let scope: HistoryScope = 'all';
    let siteLabel = 'Claude';
    let siteUrl = 'https://claude.ai';
    let resolveVoice!: (res: PromptResult) => void;

    const harness = createMockHudHarness({
      getSiteLabel: () => siteLabel,
      getActiveSiteUrl: () => siteUrl,
      getHistoryScope: () => scope,
      voicePromptImpl: () =>
        new Promise<PromptResult>((resolve) => {
          resolveVoice = resolve;
        }),
    });

    await harness.hud.init();
    assert.equal(harness.getRebuildPageCount(), 0);

    // Repeated identical refreshes -> 0 rebuilds
    await harness.hud.refreshForHistoryScope();
    await harness.hud.refreshHeader();
    assert.equal(harness.getRebuildPageCount(), 0);

    // Switching site in 'all' mode -> OS menu signature unchanged -> 0 rebuilds
    siteLabel = 'ChatGPT';
    siteUrl = 'https://chatgpt.com';
    await harness.hud.refreshHeader();
    assert.equal(harness.getRebuildPageCount(), 0);

    // Switching from 'all' -> 'site' mode -> 1 rebuild with menuObject attached
    scope = 'site';
    await harness.hud.refreshForHistoryScope();
    assert.equal(harness.getRebuildPageCount(), 1);
    assert.equal(harness.rebuiltPages[0]?.menuObject?.menuItems?.[1]?.itemName, '최근 기록 (ChatGPT 필터)');

    // Switching to long site name in 'site' mode -> 1 rebuild, <= 32 UTF-8 bytes, SDK valid
    siteLabel = 'VeryLongPerplexityWorkspaceNameWithUnicode가나다라마';
    siteUrl = 'https://www.perplexity.ai';
    await harness.hud.refreshHeader();
    assert.equal(harness.getRebuildPageCount(), 2);
    const longItemName = harness.rebuiltPages[1]?.menuObject?.menuItems?.[1]?.itemName ?? '';
    assert.ok(Buffer.byteLength(longItemName, 'utf8') <= 32, `exceeded 32 bytes: ${longItemName}`);

    // Never rebuild during recording or busy (waiting/streaming)
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    scope = 'all';
    await harness.hud.refreshForHistoryScope();
    await harness.hud.refreshHeader();
    assert.equal(harness.getRebuildPageCount(), 2, 'must not rebuild while recording');

    await harness.emit({ audioEvent: { audioPcm: new Uint8Array(6400), speakerRole: AudioSpeakerRole.Self } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.hud.refreshForHistoryScope();
    await harness.hud.refreshHeader();
    assert.equal(harness.getRebuildPageCount(), 2, 'must not rebuild while busy/transcribing');

    await harness.hud.mirrorBridgeStatus('waiting', 'Waiting...', 100, 'Q');
    await harness.hud.refreshForHistoryScope();
    assert.equal(harness.getRebuildPageCount(), 2, 'must not rebuild while waiting/streaming');

    resolveVoice({
      authRequired: false,
      transcript: 'Q',
      answer: 'A',
      pages: ['A\n1/1'],
      sources: null,
      profile: 'chatgpt',
    });
    await harness.settle();
    // Now back in safe 'answer' mode -> deferred OS menu change syncs cleanly
    assert.equal(harness.getRebuildPageCount(), 3);
    assert.equal(harness.rebuiltPages[2]?.menuObject?.menuItems?.[1]?.itemName, '최근 기록 (전체)');

    harness.hud.dispose();
  });

  it('forwards getQuietVoiceBoost dynamically to api.voicePrompt per recording', async () => {
    let boost = false;
    const seenBoostFlags: Array<boolean | undefined> = [];
    const seenSttFlags: Array<string | undefined> = [];
    const harness = createMockHudHarness({
      getQuietVoiceBoost: () => boost,
      voicePromptImpl: async (_wav, opts) => {
        seenBoostFlags.push(opts?.quietVoiceBoost);
        return {
          authRequired: false,
          transcript: 'Q',
          answer: 'A',
          pages: ['A\n1/1'],
          sources: null,
          profile: 'chatgpt',
        };
      },
    });
    await harness.hud.init();

    // First recording: boost OFF
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ audioEvent: { audioPcm: new Uint8Array(6400), speakerRole: AudioSpeakerRole.Self } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.settle();

    // Flip boost ON for second recording
    boost = true;
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.emit({ audioEvent: { audioPcm: new Uint8Array(6400), speakerRole: AudioSpeakerRole.Self } } as EvenHubEvent);
    await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await harness.settle();

    assert.deepEqual(seenBoostFlags, [false, true]);
    harness.hud.dispose();
  });
});

describe('G2 Whisper mode controls, two-way sync, and reading-position preservation', () => {
  function createSyncedWhisperHarness(opts: {
    hasConfig?: boolean;
    timers?: HudTimerApi;
    progressPollMs?: number;
    streamingThrottleMs?: number;
    getPromptProgressImpl?: (sessionId?: string) => Promise<PromptProgressResponse>;
    voicePromptImpl?: HarnessOptions['voicePromptImpl'];
  } = {}) {
    const store = new Map<string, string>();
    const storage = new AppStorage();
    storage.attachBridge({
      getLocalStorage: async (k: string) => store.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        store.set(k, v);
      },
    } as never);

    let cfg = {
      bridgeUrl: 'http://127.0.0.1:8788',
      token: 'TEST_TOKEN',
      rememberToken: true,
      promptMode: 'concise' as const,
      whisperLang: 'en',
      audioUploadFormat: 'auto' as const,
      quietVoiceBoost: false,
      quietVoiceStt: 'elevenlabs' as const,
      confirmBeforeSend: false,
      confirmAutoSeconds: 3,
      historyLimit: 20,
      historyScope: 'all' as const,
    };
    const webViewCheckbox = { checked: false };
    const seenBoostFlags: Array<boolean | undefined> = [];
    const seenSttFlags: Array<string | undefined> = [];

    let sync!: QuietVoiceBoostSync;
    const harness = createMockHudHarness({
      hasConfig: opts.hasConfig,
      timers: opts.timers,
      progressPollMs: opts.progressPollMs,
      streamingThrottleMs: opts.streamingThrottleMs,
      getPromptProgressImpl: opts.getPromptProgressImpl,
      getSiteLabel: () => 'Claude',
      getQuietVoiceBoost: () => cfg.quietVoiceBoost,
      getQuietVoiceStt: () => cfg.quietVoiceStt,
      onToggleQuietVoiceBoost: () => sync.toggleFromHud(),
      voicePromptImpl:
        opts.voicePromptImpl ??
        (async (_wav, vpOpts) => {
          seenBoostFlags.push(vpOpts?.quietVoiceBoost);
          seenSttFlags.push(vpOpts?.quietVoiceStt);
          return {
            authRequired: false,
            transcript: 'Q',
            answer: 'A',
            pages: ['A\n1/1'],
            sources: null,
            profile: 'claude',
          };
        }),
    });

    sync = new QuietVoiceBoostSync({
      getEnabled: () => cfg.quietVoiceBoost,
      setEnabled: (next) => {
        cfg = { ...cfg, quietVoiceBoost: next };
      },
      syncWebViewToggle: (next) => {
        webViewCheckbox.checked = next;
      },
      saveLocalConfig: () => storage.saveConfig(cfg),
      refreshHud: () => harness.hud.refreshForQuietVoiceBoost(),
    });

    const recordAndSend = async () => {
      await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
      await harness.emit({ audioEvent: { audioPcm: new Uint8Array(6400), speakerRole: AudioSpeakerRole.Self } } as EvenHubEvent);
      await harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
      await harness.settle();
    };

    return {
      harness,
      store,
      storage,
      sync,
      webViewCheckbox,
      seenBoostFlags,
      seenSttFlags,
      getEnabled: () => cfg.quietVoiceBoost,
      recordAndSend,
    };
  }

  it('syncs OS menu, in-app menu, WebView toggle, AppStorage, and voicePrompt in both directions', async () => {
    setLocale('en');
    const ctx = createSyncedWhisperHarness();
    const last = () => ctx.harness.shownTexts[ctx.harness.shownTexts.length - 1] ?? '';

    await ctx.harness.hud.init();
    const startupContent = ctx.harness.startupPages[0]?.textObject?.[0]?.content ?? '';
    const startupMenu = ctx.harness.startupPages[0]?.menuObject?.menuItems ?? [];
    assert.ok(startupContent.endsWith(' | Whisper: off'), startupContent);
    assert.ok(!startupContent.includes('\n'));
    assert.equal(startupMenu.length, 4);
    assert.equal(startupMenu[3]?.itemID, HUD_MENU_IDS.TOGGLE_WHISPER);
    assert.equal(startupMenu[3]?.itemName, 'Whisper: Off');

    // 1) OS menu click -> ON (1 rebuild, no extra display writes)
    await ctx.harness.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.TOGGLE_WHISPER } } as EvenHubEvent);
    assert.equal(ctx.getEnabled(), true);
    assert.equal(ctx.webViewCheckbox.checked, true);
    assert.equal(ctx.store.get('evwt_quiet_voice_boost'), '1');
    assert.equal((await ctx.storage.loadConfig()).quietVoiceBoost, true);
    assert.equal(ctx.harness.getRebuildPageCount(), 1);
    assert.equal(ctx.harness.shownTexts.length, 1);
    assert.ok(last().endsWith(' | Whisper: on'), last());
    assert.ok(!last().includes('\n'));
    assert.equal(ctx.harness.rebuiltPages[0]?.menuObject?.menuItems?.[3]?.itemName, 'Whisper: On');

    // Next voice prompt sends boost=true
    await ctx.recordAndSend();
    assert.deepEqual(ctx.seenBoostFlags, [true]);
    assert.deepEqual(ctx.seenSttFlags, ['elevenlabs']);

    // 2) In-app rendered menu toggle -> OFF (returns to main HUD, 1 rebuild)
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('> 4. Whisper: On'), last());

    const rebuildsBeforeInApp = ctx.harness.getRebuildPageCount();
    const writesBeforeInApp = ctx.harness.shownTexts.length;
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(ctx.getEnabled(), false);
    assert.equal(ctx.webViewCheckbox.checked, false);
    assert.equal(ctx.store.get('evwt_quiet_voice_boost'), '0');
    assert.equal((await ctx.storage.loadConfig()).quietVoiceBoost, false);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeInApp + 1);
    assert.equal(ctx.harness.shownTexts.length, writesBeforeInApp + 1);
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: off'), last());
    assert.equal(
      ctx.harness.rebuiltPages[ctx.harness.rebuiltPages.length - 1]?.menuObject?.menuItems?.[3]?.itemName,
      'Whisper: Off',
    );

    // Next voice prompt sends boost=false
    await ctx.recordAndSend();
    assert.deepEqual(ctx.seenBoostFlags, [true, false]);

    // 3) WebView toggle -> ON (1 rebuild, no redundant write on same value)
    const rebuildsBeforeWebOn = ctx.harness.getRebuildPageCount();
    const writesBeforeWebOn = ctx.harness.shownTexts.length;
    await ctx.sync.setFromWebView(true);
    assert.equal(ctx.getEnabled(), true);
    assert.equal(ctx.webViewCheckbox.checked, true);
    assert.equal((await ctx.storage.loadConfig()).quietVoiceBoost, true);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeWebOn + 1);
    assert.equal(ctx.harness.shownTexts.length, writesBeforeWebOn + 1);
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: on'), last());
    assert.equal(
      ctx.harness.rebuiltPages[ctx.harness.rebuiltPages.length - 1]?.menuObject?.menuItems?.[3]?.itemName,
      'Whisper: On',
    );

    await ctx.sync.setFromWebView(true);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeWebOn + 1);
    assert.equal(ctx.harness.shownTexts.length, writesBeforeWebOn + 1);

    await ctx.recordAndSend();
    assert.deepEqual(ctx.seenBoostFlags, [true, false, true]);

    // 4) WebView toggle -> OFF while G2 is in menu mode updates menu item in place
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    assert.ok(last().includes('4. Whisper: On'), last());
    const rebuildsBeforeMenuSync = ctx.harness.getRebuildPageCount();
    await ctx.sync.setFromWebView(false);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeMenuSync + 1);
    assert.ok(last().includes('4. Whisper: Off'), last());
    assert.ok(last().includes('Menu | Tap:Select | 2x:Back'), last());
    assert.equal(
      ctx.harness.rebuiltPages[ctx.harness.rebuiltPages.length - 1]?.menuObject?.menuItems?.[3]?.itemName,
      'Whisper: Off',
    );

    ctx.harness.hud.dispose();
  });

  it('preserves answer page and busy streaming page without excessive updates or rebuilds during busy', async () => {
    setLocale('en');
    const timers = createFakeTimers(50_000);
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, idx) => `Line ${from + idx} content`).join('\n');
    const progressResp: PromptProgressResponse = {
      active: true,
      requestId: 1,
      seq: 1,
      text: lines(1, 16), // 3 pages
      done: false,
    };

    const ctx = createSyncedWhisperHarness({
      timers,
      progressPollMs: 450,
      streamingThrottleMs: 450,
      getPromptProgressImpl: async () => progressResp,
    });
    const last = () => ctx.harness.shownTexts[ctx.harness.shownTexts.length - 1] ?? '';

    await ctx.harness.hud.init();

    // Multi-page answer: move to page 2/3
    await ctx.harness.hud.showAnswerPages(['Page one\n1/3', 'Page two\n2/3', 'Page three\n3/3']);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: off'));
    assert.ok(last().endsWith('\n2/3'), last());

    // Toggle via OS menu -> stays on page 2/3, 1 rebuild
    let r = ctx.harness.getRebuildPageCount();
    let w = ctx.harness.shownTexts.length;
    await ctx.harness.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.TOGGLE_WHISPER } } as EvenHubEvent);
    assert.equal(ctx.harness.getRebuildPageCount(), r + 1);
    assert.equal(ctx.harness.shownTexts.length, w + 1);
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: on'), last());
    assert.ok(last().includes('Page two') && last().endsWith('\n2/3'), last());

    // Toggle via WebView -> stays on page 2/3, 1 rebuild
    r = ctx.harness.getRebuildPageCount();
    w = ctx.harness.shownTexts.length;
    await ctx.sync.setFromWebView(false);
    assert.equal(ctx.harness.getRebuildPageCount(), r + 1);
    assert.equal(ctx.harness.shownTexts.length, w + 1);
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: off'), last());
    assert.ok(last().includes('Page two') && last().endsWith('\n2/3'), last());

    // Toggle via in-app menu -> returns to page 2/3, 1 rebuild
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } } as EvenHubEvent);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    r = ctx.harness.getRebuildPageCount();
    w = ctx.harness.shownTexts.length;
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(ctx.harness.getRebuildPageCount(), r + 1);
    assert.equal(ctx.harness.shownTexts.length, w + 1);
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: on'), last());
    assert.ok(last().includes('Page two') && last().endsWith('\n2/3'), last());

    // Busy streaming: navigate to page 2/3, toggle via WebView and OS menu -> 0 rebuilds during busy, page 2/3 preserved
    await ctx.harness.hud.mirrorBridgeStatus('sending', 'Sending...', 100, 'Stream Q');
    timers.advanceBy(450);
    await ctx.harness.settle();
    assert.ok(last().endsWith('\n1/3'), last());
    await ctx.harness.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(last().endsWith('\n2/3'), last());
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: on'), last());

    const rebuildsBeforeBusy = ctx.harness.getRebuildPageCount();
    await ctx.sync.setFromWebView(false);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeBusy, 'must not rebuild during busy');
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: off'), last());
    assert.ok(last().endsWith('\n2/3'), last());

    await ctx.harness.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.TOGGLE_WHISPER } } as EvenHubEvent);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeBusy, 'must not rebuild during busy');
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: on'), last());
    assert.ok(last().endsWith('\n2/3'), last());

    // Once streaming completes with a final answer, OS menu signature is still in sync (or rebuilds once if changed)
    await ctx.sync.setFromWebView(false);
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeBusy);
    await ctx.harness.hud.showAnswerPages([], { question: 'Stream Q', answer: lines(1, 16) });
    assert.equal(ctx.harness.getRebuildPageCount(), rebuildsBeforeBusy + 1);
    assert.equal(
      ctx.harness.rebuiltPages[ctx.harness.rebuiltPages.length - 1]?.menuObject?.menuItems?.[3]?.itemName,
      'Whisper: Off',
    );
    assert.ok(last().split('\n')[0]!.endsWith(' | Whisper: off'), last());
    assert.ok(last().endsWith('\n2/3'), last());

    ctx.harness.hud.dispose();
  });

  it('toggles Whisper mode via OS menu even when offline (!api.hasConfig())', async () => {
    setLocale('en');
    const ctx = createSyncedWhisperHarness({ hasConfig: false });
    const last = () => ctx.harness.shownTexts[ctx.harness.shownTexts.length - 1] ?? '';

    await ctx.harness.hud.init();
    await ctx.harness.emit({ menuItemClickEvent: { itemID: HUD_MENU_IDS.TOGGLE_WHISPER } } as EvenHubEvent);
    assert.equal(ctx.getEnabled(), true);
    assert.equal(ctx.webViewCheckbox.checked, true);
    assert.equal((await ctx.storage.loadConfig()).quietVoiceBoost, true);
    assert.ok(last().endsWith(' | Whisper: on'), last());
    assert.equal(ctx.harness.rebuiltPages[0]?.menuObject?.menuItems?.[3]?.itemName, 'Whisper: On');

    ctx.harness.hud.dispose();
  });
});
