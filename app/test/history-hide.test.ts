import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  CreateStartUpPageContainer,
  OsEventTypeList,
  StartUpPageCreateResult,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import type { BridgeApiClient, HistoryItem } from '../src/api.js';
import { G2HudController, type HudTimerApi } from '../src/hud.js';
import { setLocale } from '../src/i18n/index.js';
import {
  createHudHistoryState,
  extractHudGestureEventType,
  filterVisibleHudHistoryItems,
  formatWebViewHistoryRow,
  getWebViewHistoryItems,
  normalizeEventType,
  refreshHudHistoryState,
  type HistoryScope,
} from '../src/shared.js';

afterEach(() => {
  setLocale('en');
});

interface FakeTimerController extends HudTimerApi {
  advanceBy(ms: number): void;
  setNow(ms: number): void;
}

function createFakeTimers(initialNow = 10_000): FakeTimerController {
  let currentNow = initialNow;
  let nextId = 1;
  const timeouts = new Map<number, { fn: () => void; at: number }>();

  return {
    now: () => currentNow,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, at: currentNow + Math.max(0, ms) });
      return id;
    },
    clearTimeout(handle) {
      if (typeof handle === 'number') timeouts.delete(handle);
    },
    advanceBy(ms) {
      currentNow += ms;
      for (const [id, entry] of [...timeouts.entries()]) {
        if (entry.at <= currentNow) {
          timeouts.delete(id);
          entry.fn();
        }
      }
    },
    setNow(ms) {
      currentNow = ms;
    },
  };
}

function makeItem(n: number, opts?: { hidden?: boolean; url?: string; profile?: string; siteLabel?: string }): HistoryItem {
  const profile = opts?.profile ?? 'claude';
  return {
    id: `h-${n}`,
    ts: `2026-12-29T0${Math.min(9, n)}:00:00.000Z`,
    url: opts?.url ?? `https://claude.ai/chat/${n}`,
    profile,
    siteLabel: opts?.siteLabel ?? (profile === 'chatgpt' ? 'ChatGPT' : 'Claude'),
    prompt: `Question ${n}`,
    answer: `Answer ${n}`,
    pages: [`Answer ${n}\n1/1`],
    sources: null,
    ...(opts?.hidden ? { hidden: true } : {}),
  };
}

function createHarness(initialItems: HistoryItem[], opts?: { scope?: HistoryScope; limit?: number }) {
  const timers = createFakeTimers(100_000);
  const shownTexts: string[] = [];
  const hideCalls: Array<{ id: string; hidden: boolean }> = [];
  let deleteCalls = 0;
  let micOpens = 0;
  let onHistoryRefreshCalls = 0;
  let eventHandler: ((ev: EvenHubEvent) => void) | null = null;
  let items = initialItems.map((it) => ({ ...it }));
  let scope: HistoryScope = opts?.scope ?? 'all';
  const limit = opts?.limit ?? 10;

  const bridge = {
    createStartUpPageContainer: async (_p: CreateStartUpPageContainer) => StartUpPageCreateResult.success,
    rebuildPageContainer: async (p: unknown) => {
      const content = (p as { textObject?: Array<{ content?: string }> })?.textObject?.[0]?.content ?? '';
      shownTexts.push(content);
      return true;
    },
    onEvenHubEvent(cb: (ev: EvenHubEvent) => void) {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    },
    async textContainerUpgrade(p: { content?: string }) {
      shownTexts.push(p.content ?? '');
      return true;
    },
    async audioControl() {
      micOpens += 1;
      return true;
    },
    async shutDownPageContainer() {
      return true;
    },
  } as unknown as EvenAppBridge;

  const api = {
    hasConfig: () => true,
    getHistory: async () => ({ items: items.map((it) => ({ ...it })) }),
    setHistoryItemHidden: async (id: string, hidden: boolean) => {
      hideCalls.push({ id, hidden });
      const found = items.find((it) => it.id === id);
      if (!found) throw new Error('History item not found');
      if (hidden) {
        found.hidden = true;
      } else {
        delete found.hidden;
      }
      return { ok: true, item: { ...found } };
    },
    deleteHistoryItem: async () => {
      deleteCalls += 1;
      return { ok: true, deletedId: 'x' };
    },
    getBookmarks: async () => ({
      bookmarks: [
        { id: 'bm-c', name: 'Claude', url: 'https://claude.ai' },
        { id: 'bm-g', name: 'ChatGPT', url: 'https://chatgpt.com' },
      ],
    }),
    getSessions: async () => ({ sessions: [], activeSessionId: null, maxSessions: 4 }),
    newChat: async () => ({ ok: true, profile: 'claude' }),
    getPromptProgress: async () => ({ active: false, requestId: 0, seq: 0, text: '', done: true }),
  } as unknown as BridgeApiClient;

  const hud = new G2HudController(
    bridge,
    api,
    {
      getSiteLabel: () => 'Claude',
      isConnected: () => true,
      getPromptMode: () => 'concise',
      getWhisperLang: () => 'ko',
      getHistoryLimit: () => limit,
      getHistoryScope: () => scope,
      getActiveSiteUrl: () => 'https://claude.ai/chat/1',
      onHistoryRefresh: async () => {
        onHistoryRefreshCalls += 1;
        return items.map((it) => ({ ...it }));
      },
    },
    { timers, hideConfirmMs: 900 },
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

  const openHistoryList = async () => {
    await hud.init();
    await emit({ menuItemClickEvent: { itemID: 2 } } as EvenHubEvent);
  };

  return {
    hud,
    timers,
    shownTexts,
    hideCalls,
    getDeleteCalls: () => deleteCalls,
    getMicOpens: () => micOpens,
    getRefreshCalls: () => onHistoryRefreshCalls,
    setItems: (next: HistoryItem[]) => {
      items = next.map((it) => ({ ...it }));
    },
    setScope: (next: HistoryScope) => {
      scope = next;
    },
    last: () => shownTexts[shownTexts.length - 1] ?? '',
    flush,
    emit,
    openHistoryList,
  };
}

describe('LONG_PRESS event normalization and extraction', () => {
  it('handles LONG_PRESS_EVENT (9) and LONG_PRESS_RELEASE_EVENT (10) across sources without turning into click', () => {
    assert.equal(normalizeEventType(OsEventTypeList.LONG_PRESS_EVENT), 9);
    assert.equal(normalizeEventType(OsEventTypeList.LONG_PRESS_RELEASE_EVENT), 10);
    assert.equal(normalizeEventType(undefined), 0);
    assert.equal(normalizeEventType(null), 0);

    // Source-aware sysEvent
    assert.equal(
      extractHudGestureEventType({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } }),
      9,
    );
    assert.equal(
      extractHudGestureEventType({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } }),
      10,
    );

    // Multi-field envelopes must prioritize LONG_PRESS over textEvent undefined/0 click
    assert.equal(
      extractHudGestureEventType({
        textEvent: {},
        sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT },
      }),
      9,
    );
    assert.equal(
      extractHudGestureEventType({
        textEvent: { eventType: OsEventTypeList.CLICK_EVENT },
        sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT },
      }),
      9,
    );
    assert.equal(
      extractHudGestureEventType({
        textEvent: { eventType: OsEventTypeList.CLICK_EVENT },
        sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT },
      }),
      10,
    );
    assert.equal(
      extractHudGestureEventType({
        listEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT },
      }),
      9,
    );
    assert.equal(
      extractHudGestureEventType({
        textEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT },
      }),
      10,
    );
  });
});

describe('History filtering and WebView hidden marking', () => {
  it('filters hidden items BEFORE applying the G2 limit', () => {
    const items = [
      makeItem(1, { hidden: true }),
      makeItem(2),
      makeItem(3, { hidden: true }),
      makeItem(4),
      makeItem(5),
    ];

    const g2 = filterVisibleHudHistoryItems(items, 3);
    assert.deepEqual(
      g2.map((x) => x.id),
      ['h-2', 'h-4', 'h-5'],
    );

    const state = createHudHistoryState(items, 3);
    assert.deepEqual(
      state.items.map((x) => x.id),
      ['h-2', 'h-4', 'h-5'],
    );
  });

  it('keeps hidden items in WebView list and marks them with localized 숨김 / Hidden badge', () => {
    const items = [
      makeItem(1, { hidden: true }),
      makeItem(2),
      makeItem(3),
      makeItem(4),
    ];
    const webItems = getWebViewHistoryItems(items, 2);
    assert.deepEqual(
      webItems.map((x) => x.id),
      ['h-1', 'h-2', 'h-3'],
    );

    const koRow = formatWebViewHistoryRow(items[0]!, 1, undefined, undefined, 'ko');
    assert.equal(koRow.hidden, true);
    assert.equal(koRow.hiddenBadge, '숨김');

    const enRow = formatWebViewHistoryRow(items[0]!, 1, undefined, undefined, 'en');
    assert.equal(enRow.hidden, true);
    assert.equal(enRow.hiddenBadge, 'Hidden');

    const visibleRow = formatWebViewHistoryRow(items[1]!, 2, undefined, undefined, 'ko');
    assert.equal(visibleRow.hidden, false);
    assert.equal(visibleRow.hiddenBadge, '');
  });

  it('clamps selection and windowStart when refreshing HUD history state after hiding', () => {
    const items = [1, 2, 3, 4, 5, 6].map((n) => makeItem(n));
    const initial = createHudHistoryState(items, 10);
    // Suppose user is on last item (index 5, windowStart 2)
    const atEnd = { ...initial, selectedIndex: 5, windowStart: 2 };
    const afterHideLast = refreshHudHistoryState(
      atEnd,
      items.slice(0, 5),
      10,
    );
    assert.equal(afterHideLast.selectedIndex, 4);
    assert.equal(afterHideLast.windowStart, 1);

    // Hiding down to 2 items clamps windowStart to 0
    const afterHideMany = refreshHudHistoryState(
      atEnd,
      items.slice(0, 2),
      10,
    );
    assert.equal(afterHideMany.selectedIndex, 1);
    assert.equal(afterHideMany.windowStart, 0);
  });
});

describe('G2HudController long-press to hide in history_list', () => {
  it('hides selected item via PATCH (not delete), shows 숨김 처리됨, deduplicates sources, ignores release and trailing click', async () => {
    setLocale('ko');
    const items = [1, 2, 3, 4, 5].map((n) => makeItem(n));
    const h = createHarness(items);
    await h.openHistoryList();

    // Move to item #2 (index 1)
    await h.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } } as EvenHubEvent);
    assert.ok(h.last().includes('> [+] 2. Claude · Question 2'), h.last());

    // Long press via sysEvent + duplicate events from textEvent & listEvent + trailing click
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    assert.deepEqual(h.hideCalls, [{ id: 'h-2', hidden: true }]);
    assert.equal(h.getDeleteCalls(), 0);
    assert.ok(h.last().includes('숨김 처리됨'), `expected 숨김 처리됨 notice, got: ${h.last()}`);

    h.timers.advanceBy(50);
    await h.emit({ textEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    await h.emit({ listEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    assert.equal(h.hideCalls.length, 1, 'duplicate long press across sources must trigger only once');

    // Release is ignored
    h.timers.advanceBy(200);
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } } as EvenHubEvent);
    assert.equal(h.hideCalls.length, 1);

    // Trailing click shortly after release must NOT open history_detail
    h.timers.advanceBy(150);
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.ok(h.last().includes('숨김 처리됨'), 'trailing click must not open detail');

    // After confirmation timeout, refreshed list renders without hidden item h-2
    h.timers.advanceBy(600);
    await h.flush();
    assert.ok(!h.last().includes('Question 2'), `hidden item should be excluded: ${h.last()}`);
    assert.ok(h.last().includes('> [+] 2. Claude · Question 3'), `cursor should stay clamped at index 1 (Question 3): ${h.last()}`);
    assert.ok(h.getRefreshCalls() >= 2, 'should notify WebView refresh callback after hiding');

    // Normal click after suppression window still opens detail
    h.timers.advanceBy(500);
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.ok(h.last().includes('Answer 3'), `normal click should open detail: ${h.last()}`);

    h.hud.dispose();
  });

  it('clamps when hiding the last item and shows empty without starting mic on trailing click', async () => {
    setLocale('ko');
    const h = createHarness([makeItem(1)]);
    await h.openHistoryList();

    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    assert.ok(h.last().includes('숨김 처리됨'), h.last());
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } } as EvenHubEvent);

    h.timers.advanceBy(1000);
    await h.flush();
    assert.ok(h.last().includes('최근 기록이 없습니다.'), h.last());

    // Trailing click while suppression is active (or immediately after) shouldn't open mic
    h.timers.setNow(100_200); // within suppression window simulation check
    h.hud.dispose();

    const h2 = createHarness([makeItem(1)]);
    await h2.openHistoryList();
    await h2.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    h2.timers.advanceBy(100);
    await h2.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } } as EvenHubEvent);
    h2.timers.advanceBy(100);
    await h2.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    assert.equal(h2.getMicOpens(), 0);
    h2.hud.dispose();
  });

  it('does nothing on long press outside history_list and respects site scope when hiding', async () => {
    setLocale('ko');
    const items = [
      makeItem(1, { url: 'https://claude.ai/chat/1', profile: 'claude' }),
      makeItem(2, { url: 'https://chatgpt.com/c/1', profile: 'chatgpt' }),
      makeItem(3, { url: 'https://claude.ai/chat/2', profile: 'claude' }),
    ];
    const h = createHarness(items, { scope: 'site' });
    await h.hud.init();

    // Outside history_list (idle & menu)
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } } as EvenHubEvent);
    assert.equal(h.hideCalls.length, 0);

    await h.hud.openInHudMenu();
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    assert.equal(h.hideCalls.length, 0);

    // Open history list in site scope -> only claude items (h-1, h-3)
    await h.emit({ menuItemClickEvent: { itemID: 2 } } as EvenHubEvent);
    assert.ok(h.last().includes('Question 1'), h.last());
    assert.ok(h.last().includes('Question 3'), h.last());
    assert.ok(!h.last().includes('Question 2'), h.last());

    // Long press in history_detail does nothing
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    assert.equal(h.hideCalls.length, 0);

    // Back to history_list and hide h-1 -> list refreshes keeping site scope (only h-3)
    await h.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } } as EvenHubEvent);
    h.timers.advanceBy(1000);
    await h.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as EvenHubEvent);
    assert.deepEqual(h.hideCalls, [{ id: 'h-1', hidden: true }]);
    h.timers.advanceBy(1000);
    await h.flush();
    assert.ok(h.last().includes('Question 3'), h.last());
    assert.ok(!h.last().includes('Question 2'), h.last());
    assert.ok(!h.last().includes('Question 1'), h.last());

    // External sync when WebView unhides h-1 brings it back immediately
    const restored = items.map((it) => ({ ...it }));
    h.setItems(restored);
    await h.hud.syncHistoryFromExternal(restored);
    assert.ok(h.last().includes('Question 1'), `restored item should reappear on G2: ${h.last()}`);
    assert.ok(!h.last().includes('Question 2'), 'site scope must still be respected on external sync');

    h.hud.dispose();
  });
});
