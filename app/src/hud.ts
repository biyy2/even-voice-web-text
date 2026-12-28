import {
  AudioInputSource,
  CreateStartUpPageContainer,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { BridgeApiError, type Bookmark, type BridgeApiClient, type HistoryItem, type SessionSummary } from './api.js';
import { t } from './i18n/index.js';
import {
  applyHistoryScopeFilter,
  buildHudAnswerPages,
  buildHudSiteItems,
  buildHudWaitingScreen,
  collapseHudHistoryToList,
  concatPcmChunks,
  createHudHistoryState,
  createHudMenuState,
  createHudSiteState,
  DEFAULT_HISTORY_LIMIT,
  encodePcm16ToWav,
  expandHudHistorySelection,
  extractHudGestureEventType,
  formatHudHeader,
  getCurrentHudHistoryScreen,
  getHudMenuItems,
  getHudOsMenuItems,
  HUD_MENU_IDS,
  moveHudHistorySelection,
  moveHudMenuSelection,
  moveHudSiteSelection,
  normalizeHistoryScope,
  normalizePcmChunk,
  renderHudMenu,
  renderHudSiteList,
  resolveHistoryRequestOpts,
  stepHudHistoryDetailPage,
  truncateForHud,
  type HistoryScope,
  type HudHeaderState,
  type HudHistoryViewState,
  type HudMenuOptions,
  type HudMenuViewState,
  type HudSiteViewState,
} from './shared.js';

const CONTAINER_ID = 1;
const CONTAINER_NAME = 'main';

// Tap-only listening: no silence auto-stop; only a generous safety cap to avoid memory blow-up.
export const MAX_RECORD_MS = 5 * 60 * 1000;

export interface HudCallbacks {
  getSiteLabel(): string;
  isConnected(): boolean;
  getPromptMode(): 'concise' | 'detailed';
  getWhisperLang(): string;
  getHistoryLimit?(): number;
  getHistoryScope?(): HistoryScope;
  getShowSttTime?(): boolean;
  getLastSttDurationMs?(): number | null;
  getActiveSessionId?(): string | null;
  getActiveSiteUrl?(): string;
  getSessions?(): SessionSummary[];
  getBookmarks?(): Bookmark[];
  onSwitchSite?(target: { sessionId?: string; url: string }): Promise<void>;
  onNewChatDone?(): void;
  onSttTiming?(durationMs: number, provider: string): void;
  onStatusChange?(text: string): void;
  onStreamingText?(text: string, question: string): void;
  onHistoryRefresh?(): Promise<HistoryItem[]>;
}

export interface HudTimerApi {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

export interface HudControllerOptions {
  maxRecordMs?: number;
  waitingTickMs?: number;
  progressPollMs?: number;
  streamingThrottleMs?: number;
  timers?: HudTimerApi;
}

const DEFAULT_WAITING_TICK_MS = 1000;
const DEFAULT_PROGRESS_POLL_MS = 450;
const DEFAULT_STREAMING_THROTTLE_MS = 450;

const defaultHudTimers: HudTimerApi = {
  now: () => Date.now(),
  setInterval: (fn, ms) => {
    const handle = globalThis.setInterval(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval: (handle) => {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  },
  setTimeout: (fn, ms) => {
    const handle = globalThis.setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

type HudMode =
  | 'idle'
  | 'recording'
  | 'busy'
  | 'answer'
  | 'auth'
  | 'menu'
  | 'history_list'
  | 'history_detail'
  | 'switch_site';

export class G2HudController {
  private started = false;
  private mode: HudMode = 'idle';
  private menuView: HudMenuViewState = createHudMenuState();
  private historyView: HudHistoryViewState | null = null;
  private siteView: HudSiteViewState | null = null;
  private historyOpenedFromMenu = false;
  private siteOpenedFromMenu = false;
  private pages: string[] = [];
  private rawPages: string[] = [];
  private lastQuestion = '';
  private pendingQuestion = '';
  private busyHeaderState: 'transcribing' | 'thinking' = 'thinking';
  private lastAuthMessage = '';
  private lastAnswer = '';
  private lastSources: number | null = null;
  private lastSttDurationMs: number | null = null;
  private pageIndex = 0;
  private pcmChunks: Uint8Array[] = [];
  private maxTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private disposed = false;
  private readonly maxRecordMs: number;
  private readonly waitingTickMs: number;
  private readonly progressPollMs: number;
  private readonly streamingThrottleMs: number;
  private readonly timers: HudTimerApi;
  private waitingTimer: unknown = null;
  private waitingStartedAt: number | null = null;
  private waitingToken = 0;
  private lastWaitingRendered: string | null = null;
  private streamingActive = false;
  private streamingToken = 0;
  private streamingPollTimer: unknown = null;
  private streamingPollInFlight = false;
  private streamingPollDisabledForRequest = false;
  private streamingPages: string[] = [];
  private streamingPageIndex = 0;
  private streamingFollowTail = true;
  private streamingText = '';
  private streamingLastRendered: string | null = null;
  private streamingLastWriteAt = 0;
  private streamingThrottleTimer: unknown = null;
  private pendingShows = 0;
  private showQueue: Promise<void> = Promise.resolve();
  private lastRenderedContent = '';
  private registeredOsMenuSig = '';
  private unsubscribe: (() => void) | null = null;
  private lastGestureSource: 'text' | 'list' | 'sys' | null = null;
  private lastGestureType: number | null = null;
  private lastGestureAt = 0;

  constructor(
    private readonly bridge: EvenAppBridge,
    private readonly api: BridgeApiClient,
    private readonly callbacks: HudCallbacks,
    opts?: HudControllerOptions,
  ) {
    this.maxRecordMs =
      typeof opts?.maxRecordMs === 'number' && Number.isFinite(opts.maxRecordMs) && opts.maxRecordMs > 0
        ? opts.maxRecordMs
        : MAX_RECORD_MS;
    this.waitingTickMs =
      typeof opts?.waitingTickMs === 'number' && Number.isFinite(opts.waitingTickMs) && opts.waitingTickMs > 0
        ? opts.waitingTickMs
        : DEFAULT_WAITING_TICK_MS;
    this.progressPollMs =
      typeof opts?.progressPollMs === 'number' && Number.isFinite(opts.progressPollMs) && opts.progressPollMs > 0
        ? opts.progressPollMs
        : DEFAULT_PROGRESS_POLL_MS;
    this.streamingThrottleMs =
      typeof opts?.streamingThrottleMs === 'number' &&
      Number.isFinite(opts.streamingThrottleMs) &&
      opts.streamingThrottleMs >= 0
        ? opts.streamingThrottleMs
        : DEFAULT_STREAMING_THROTTLE_MS;
    this.timers = opts?.timers ?? defaultHudTimers;
  }

  private scheduleTimeout(fn: () => void, ms: number): unknown {
    if (this.timers.setTimeout) {
      return this.timers.setTimeout(fn, ms);
    }
    const handle = globalThis.setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  private cancelTimeout(handle: unknown): void {
    if (handle === null || handle === undefined) return;
    if (this.timers.clearTimeout) {
      this.timers.clearTimeout(handle);
    } else {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
    }
  }

  private getHistoryScope(): HistoryScope {
    return normalizeHistoryScope(this.callbacks.getHistoryScope?.());
  }

  private getMenuOptions(): HudMenuOptions {
    return {
      historyScope: this.getHistoryScope(),
      siteLabel: this.callbacks.getSiteLabel(),
      siteUrl: this.callbacks.getActiveSiteUrl?.() ?? '',
      bookmarks: this.callbacks.getBookmarks?.() ?? [],
    };
  }

  private buildMainTextContainer(content: string): TextContainerProperty {
    return new TextContainerProperty({
      containerID: CONTAINER_ID,
      containerName: CONTAINER_NAME,
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      borderColor: 0,
      borderRadius: 0,
      paddingLength: 8,
      isEventCapture: 1,
      content,
      textColor: 4,
    });
  }

  private getOsMenuItemsSnapshot(): ReadonlyArray<{ itemID: number; itemName: string }> {
    return getHudOsMenuItems(undefined, this.getMenuOptions());
  }

  private osMenuSignature(items: ReadonlyArray<{ itemID: number; itemName: string }>): string {
    return items.map((item) => `${item.itemID}:${item.itemName}`).join('\n');
  }

  private buildMenuFromItems(items: ReadonlyArray<{ itemID: number; itemName: string }>): MenuContainerProperty {
    return new MenuContainerProperty({
      menuItems: items.map(
        (item) => new MenuItemProperty({ itemID: item.itemID, itemName: item.itemName }),
      ),
    });
  }

  private buildMenu(): MenuContainerProperty {
    return this.buildMenuFromItems(this.getOsMenuItemsSnapshot());
  }

  private canRebuildForOsMenu(): boolean {
    return (
      this.started &&
      !this.disposed &&
      this.mode !== 'recording' &&
      this.mode !== 'busy' &&
      typeof this.bridge.rebuildPageContainer === 'function'
    );
  }

  private getCurrentScreenContent(): string {
    if (this.mode === 'idle') return this.idleText();
    if (this.mode === 'answer') return this.pages[this.pageIndex] ?? this.idleText();
    if (this.mode === 'menu') return renderHudMenu(this.menuView, this.getMenuOptions());
    if (this.mode === 'history_list' || this.mode === 'history_detail') {
      return this.historyView ? getCurrentHudHistoryScreen(this.historyView) : this.idleText();
    }
    if (this.mode === 'switch_site') {
      return this.siteView ? renderHudSiteList(this.siteView) : this.idleText();
    }
    if (this.mode === 'auth') {
      return this.lastAuthMessage
        ? `${this.headerLine('idle')}\n${t('hud.auth.requiredOnPhone')}\n\n${this.lastAuthMessage}`
        : `${this.headerLine('idle')}\n${t('hud.auth.requiredOnPhone')}`;
    }
    return this.lastRenderedContent || this.idleText();
  }

  private headerLine(state: HudHeaderState = 'idle'): string {
    const durationMs = this.lastSttDurationMs ?? this.callbacks.getLastSttDurationMs?.() ?? null;
    return formatHudHeader({
      site: this.callbacks.getSiteLabel(),
      connected: this.callbacks.isConnected(),
      mode: this.callbacks.getPromptMode(),
      state,
      showSttTime: this.callbacks.getShowSttTime?.() ?? false,
      lastSttDurationMs: durationMs,
    });
  }

  async refreshHeader(): Promise<void> {
    if (!this.started) return;
    if (this.mode === 'answer' && this.pages.length > 0) {
      this.pages = buildHudAnswerPages({
        header: this.headerLine('idle'),
        question: this.lastQuestion || undefined,
        answer: this.lastAnswer || undefined,
        pages: this.rawPages,
        sources: this.lastSources,
      });
      this.pageIndex = Math.min(this.pageIndex, Math.max(0, this.pages.length - 1));
      await this.showTextSyncingOsMenu(this.pages[this.pageIndex]);
    } else if (this.mode === 'idle') {
      await this.showTextSyncingOsMenu(this.idleText());
    } else if (this.mode === 'recording') {
      await this.showText(this.headerLine('recording'));
    } else if (this.mode === 'busy') {
      if (this.busyHeaderState === 'transcribing') {
        await this.showText(this.headerLine('transcribing'));
      } else if (this.streamingActive && this.streamingText) {
        this.streamingPages = buildHudAnswerPages({
          header: this.headerLine('thinking'),
          question: this.pendingQuestion || undefined,
          answer: this.streamingText,
        });
        this.streamingPageIndex = Math.min(this.streamingPageIndex, Math.max(0, this.streamingPages.length - 1));
        const content = this.streamingPages[this.streamingPageIndex] ?? '';
        if (content) {
          const token = this.streamingToken;
          await this.enqueueShow(content, () => {
            if (token !== this.streamingToken || this.disposed || !this.started || this.mode !== 'busy' || !this.streamingActive) {
              return false;
            }
            this.streamingLastRendered = content;
            this.streamingLastWriteAt = this.timers.now();
            return true;
          });
        }
      } else if (this.waitingStartedAt !== null) {
        await this.renderWaitingScreen(this.waitingToken);
      } else {
        await this.showText(buildHudWaitingScreen(this.headerLine('thinking'), this.pendingQuestion, 0));
      }
    } else if (this.mode === 'auth') {
      const authText = this.lastAuthMessage
        ? `${this.headerLine('idle')}\n${t('hud.auth.requiredOnPhone')}\n\n${this.lastAuthMessage}`
        : `${this.headerLine('idle')}\n${t('hud.auth.requiredOnPhone')}`;
      await this.showTextSyncingOsMenu(authText);
    }
  }

  async refreshForLocale(): Promise<void> {
    if (!this.started) return;
    if (this.mode === 'menu') {
      await this.showTextSyncingOsMenu(renderHudMenu(this.menuView, this.getMenuOptions()));
    } else if (this.mode === 'switch_site' && this.siteView) {
      await this.showTextSyncingOsMenu(renderHudSiteList(this.siteView));
    } else if (this.mode === 'history_detail' && this.historyView) {
      const prevDetailPage = this.historyView.detailPageIndex;
      const reExpanded = expandHudHistorySelection(this.historyView);
      this.historyView = {
        ...reExpanded,
        detailPageIndex: Math.min(prevDetailPage, Math.max(0, reExpanded.detailPages.length - 1)),
      };
      await this.showTextSyncingOsMenu(getCurrentHudHistoryScreen(this.historyView));
    } else if (this.mode === 'history_list' && this.historyView) {
      await this.showTextSyncingOsMenu(getCurrentHudHistoryScreen(this.historyView));
    } else {
      await this.refreshHeader();
    }
  }

  async refreshForHistoryScope(): Promise<void> {
    if (!this.started || this.disposed) return;
    if (this.mode === 'menu') {
      await this.showTextSyncingOsMenu(renderHudMenu(this.menuView, this.getMenuOptions()));
    } else if (this.mode === 'history_list' || this.mode === 'history_detail') {
      await this.loadAndRenderHudHistory(this.historyOpenedFromMenu);
    } else if (this.canRebuildForOsMenu()) {
      const menuItems = this.getOsMenuItemsSnapshot();
      const nextSig = this.osMenuSignature(menuItems);
      if (nextSig !== this.registeredOsMenuSig) {
        await this.enqueueRebuildWithMenu(
          this.getCurrentScreenContent(),
          menuItems,
          () => this.mode !== 'recording' && this.mode !== 'busy',
        );
      }
    }
  }

  private idleText(): string {
    return this.headerLine('idle');
  }

  async init(): Promise<void> {
    if (this.started) return;
    const initialContent = truncateForHud(this.idleText());
    const initialMenuItems = this.getOsMenuItemsSnapshot();
    const initialMenuSig = this.osMenuSignature(initialMenuItems);
    const page = new CreateStartUpPageContainer({
      containerTotalNum: 1,
      textObject: [this.buildMainTextContainer(initialContent)],
      menuObject: this.buildMenuFromItems(initialMenuItems),
    });
    const res = await this.bridge.createStartUpPageContainer(page);
    this.started = res === StartUpPageCreateResult.success;
    if (this.started) {
      this.lastRenderedContent = initialContent;
      this.registeredOsMenuSig = initialMenuSig;
    }
    this.unsubscribe = this.bridge.onEvenHubEvent((ev) => {
      void this.handleEvent(ev);
    });
    if (this.started && !this.disposed && this.mode === 'idle') {
      const currentContent = truncateForHud(this.idleText());
      const currentMenuSig = this.osMenuSignature(this.getOsMenuItemsSnapshot());
      if (currentContent !== initialContent || currentMenuSig !== this.registeredOsMenuSig) {
        await this.showTextSyncingOsMenu(this.idleText());
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private enqueueShow(content: string, guard?: () => boolean): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        if (!this.started || this.disposed) return;
        if (guard && !guard()) return;
        const safe = truncateForHud(content, 1900);
        this.lastRenderedContent = safe;
        await this.bridge.textContainerUpgrade(
          new TextContainerUpgrade({
            containerID: CONTAINER_ID,
            containerName: CONTAINER_NAME,
            contentOffset: 0,
            contentLength: safe.length,
            content: safe,
          }),
        );
      } finally {
        this.pendingShows -= 1;
      }
    };

    this.pendingShows += 1;
    const p = this.pendingShows === 1 ? run() : this.showQueue.then(run, run);
    this.showQueue = p.catch(() => {});
    return p;
  }

  private enqueueRebuildWithMenu(
    content: string,
    menuItems: ReadonlyArray<{ itemID: number; itemName: string }>,
    guard?: () => boolean,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        if (!this.started || this.disposed) return;
        if (typeof this.bridge.rebuildPageContainer !== 'function') return;
        if (guard && !guard()) return;
        const safe = truncateForHud(content);
        const ok = await this.bridge.rebuildPageContainer(
          new RebuildPageContainer({
            containerTotalNum: 1,
            textObject: [this.buildMainTextContainer(safe)],
            menuObject: this.buildMenuFromItems(menuItems),
          }),
        );
        if (ok !== false) {
          this.registeredOsMenuSig = this.osMenuSignature(menuItems);
          this.lastRenderedContent = safe;
        }
      } finally {
        this.pendingShows -= 1;
      }
    };

    this.pendingShows += 1;
    const p = this.pendingShows === 1 ? run() : this.showQueue.then(run, run);
    this.showQueue = p.catch(() => {});
    return p;
  }

  private async showTextSyncingOsMenu(content: string): Promise<void> {
    if (!this.started || this.disposed) return;
    const menuItems = this.getOsMenuItemsSnapshot();
    const nextSig = this.osMenuSignature(menuItems);
    if (nextSig !== this.registeredOsMenuSig && this.canRebuildForOsMenu()) {
      await this.enqueueRebuildWithMenu(
        content,
        menuItems,
        () => this.mode !== 'recording' && this.mode !== 'busy',
      );
      return;
    }
    await this.enqueueShow(content);
  }

  async showText(content: string): Promise<void> {
    if (!this.started) return;
    await this.enqueueShow(content);
  }

  private getWaitingElapsedSec(): number {
    if (this.waitingStartedAt === null) return 0;
    return Math.max(0, Math.floor((this.timers.now() - this.waitingStartedAt) / 1000));
  }

  private isWaitingTokenActive(token: number): boolean {
    return (
      !this.disposed &&
      this.started &&
      this.mode === 'busy' &&
      this.busyHeaderState === 'thinking' &&
      this.waitingStartedAt !== null &&
      this.waitingToken === token
    );
  }

  private stopWaitingIndicator(): void {
    if (this.waitingTimer !== null) {
      this.timers.clearInterval(this.waitingTimer);
      this.waitingTimer = null;
    }
    this.waitingStartedAt = null;
    this.lastWaitingRendered = null;
    this.waitingToken += 1;
  }

  private startWaitingIndicatorIfNeeded(): number {
    if (this.waitingStartedAt !== null && this.waitingTimer !== null) {
      return this.waitingToken;
    }
    if (this.waitingTimer !== null) {
      this.timers.clearInterval(this.waitingTimer);
      this.waitingTimer = null;
    }
    this.waitingToken += 1;
    this.waitingStartedAt = this.timers.now();
    this.lastWaitingRendered = null;
    const token = this.waitingToken;
    if (this.started && !this.disposed) {
      this.waitingTimer = this.timers.setInterval(() => {
        void this.renderWaitingScreen(token).catch(() => {});
      }, this.waitingTickMs);
    }
    return token;
  }

  private async renderWaitingScreen(token: number): Promise<void> {
    if (!this.isWaitingTokenActive(token)) return;
    const text = buildHudWaitingScreen(this.headerLine('thinking'), this.pendingQuestion, this.getWaitingElapsedSec());
    if (text === this.lastWaitingRendered) return;
    await this.enqueueShow(text, () => {
      if (!this.isWaitingTokenActive(token)) return false;
      if (text === this.lastWaitingRendered) return false;
      this.lastWaitingRendered = text;
      return true;
    });
  }

  private stopStreamingProgress(): void {
    if (this.streamingPollTimer !== null) {
      this.cancelTimeout(this.streamingPollTimer);
      this.streamingPollTimer = null;
    }
    if (this.streamingThrottleTimer !== null) {
      this.cancelTimeout(this.streamingThrottleTimer);
      this.streamingThrottleTimer = null;
    }
    this.streamingToken += 1;
    this.streamingActive = false;
    this.streamingPollInFlight = false;
    this.streamingPollDisabledForRequest = false;
    this.streamingPages = [];
    this.streamingPageIndex = 0;
    this.streamingFollowTail = true;
    this.streamingText = '';
    this.streamingLastRendered = null;
    this.streamingLastWriteAt = 0;
  }

  private startStreamingPollerIfNeeded(): void {
    if (
      this.disposed ||
      !this.started ||
      this.streamingPollDisabledForRequest ||
      !this.api.hasConfig() ||
      typeof this.api.getPromptProgress !== 'function'
    ) {
      return;
    }
    if (this.streamingPollTimer !== null || this.streamingPollInFlight) {
      return;
    }
    const token = this.streamingToken;
    this.streamingPollTimer = this.scheduleTimeout(() => {
      this.streamingPollTimer = null;
      void this.pollStreamingProgressOnce(token);
    }, this.progressPollMs);
  }

  private async pollStreamingProgressOnce(token: number): Promise<void> {
    if (
      token !== this.streamingToken ||
      this.disposed ||
      !this.started ||
      this.mode !== 'busy' ||
      this.streamingPollDisabledForRequest
    ) {
      return;
    }
    this.streamingPollInFlight = true;
    let shouldStopPolling = false;
    try {
      const sessionId = this.callbacks.getActiveSessionId?.() ?? undefined;
      const res = await this.api.getPromptProgress(sessionId);
      if (token !== this.streamingToken || this.disposed || !this.started || this.mode !== 'busy') {
        return;
      }
      if (res && res.active && !res.done && typeof res.text === 'string' && res.text.trim().length > 0) {
        this.handleStreamingPartialText(token, res.text.trim());
      }
      if (res && res.done && this.streamingActive) {
        shouldStopPolling = true;
      }
    } catch (err) {
      if (err instanceof BridgeApiError && err.status === 404) {
        this.streamingPollDisabledForRequest = true;
        shouldStopPolling = true;
      }
    } finally {
      if (token === this.streamingToken) {
        this.streamingPollInFlight = false;
      }
    }

    if (
      !shouldStopPolling &&
      token === this.streamingToken &&
      !this.disposed &&
      this.started &&
      this.mode === 'busy' &&
      !this.streamingPollDisabledForRequest &&
      this.streamingPollTimer === null
    ) {
      this.streamingPollTimer = this.scheduleTimeout(() => {
        this.streamingPollTimer = null;
        void this.pollStreamingProgressOnce(token);
      }, this.progressPollMs);
    }
  }

  private handleStreamingPartialText(token: number, text: string): void {
    if (token !== this.streamingToken || this.disposed || !this.started || this.mode !== 'busy') {
      return;
    }
    if (this.streamingActive && text === this.streamingText) {
      return;
    }
    if (!this.streamingActive) {
      this.stopWaitingIndicator();
      this.streamingActive = true;
      this.busyHeaderState = 'thinking';
    }
    this.streamingText = text;
    this.streamingPages = buildHudAnswerPages({
      header: this.headerLine('thinking'),
      question: this.pendingQuestion || undefined,
      answer: text,
    });
    if (this.streamingFollowTail) {
      this.streamingPageIndex = Math.max(0, this.streamingPages.length - 1);
    } else {
      this.streamingPageIndex = Math.min(this.streamingPageIndex, Math.max(0, this.streamingPages.length - 1));
    }
    try {
      this.callbacks.onStreamingText?.(text, this.pendingQuestion);
    } catch {
      // Ignore UI callback errors
    }
    this.scheduleStreamingHudWrite(token);
  }

  private scheduleStreamingHudWrite(token: number): void {
    if (token !== this.streamingToken || this.disposed || !this.started || this.mode !== 'busy' || !this.streamingActive) {
      return;
    }
    const elapsed = this.streamingLastWriteAt === 0 ? Infinity : this.timers.now() - this.streamingLastWriteAt;
    if (elapsed >= this.streamingThrottleMs) {
      if (this.streamingThrottleTimer !== null) {
        this.cancelTimeout(this.streamingThrottleTimer);
        this.streamingThrottleTimer = null;
      }
      void this.flushStreamingHudWrite(token).catch(() => {});
    } else if (this.streamingThrottleTimer === null) {
      const delay = Math.max(1, this.streamingThrottleMs - elapsed);
      this.streamingThrottleTimer = this.scheduleTimeout(() => {
        this.streamingThrottleTimer = null;
        void this.flushStreamingHudWrite(token).catch(() => {});
      }, delay);
    }
  }

  private async flushStreamingHudWrite(token: number): Promise<void> {
    if (
      token !== this.streamingToken ||
      this.disposed ||
      !this.started ||
      this.mode !== 'busy' ||
      !this.streamingActive
    ) {
      return;
    }
    const content = this.streamingPages[this.streamingPageIndex] ?? '';
    if (!content || content === this.streamingLastRendered) return;
    await this.enqueueShow(content, () => {
      if (
        token !== this.streamingToken ||
        this.disposed ||
        !this.started ||
        this.mode !== 'busy' ||
        !this.streamingActive
      ) {
        return false;
      }
      if (content === this.streamingLastRendered) return false;
      this.streamingLastRendered = content;
      this.streamingLastWriteAt = this.timers.now();
      return true;
    });
  }

  async beginExternalPromptWaiting(question: string): Promise<void> {
    if (!this.started || this.disposed) return;
    this.stopStreamingProgress();
    this.historyView = null;
    this.siteView = null;
    this.pendingQuestion = question.trim();
    this.busyHeaderState = 'thinking';
    this.mode = 'busy';
    const token = this.startWaitingIndicatorIfNeeded();
    await this.renderWaitingScreen(token);
    this.startStreamingPollerIfNeeded();
  }

  async showIdle(): Promise<void> {
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.historyView = null;
    this.siteView = null;
    this.pendingQuestion = '';
    this.lastAuthMessage = '';
    this.mode = 'idle';
    await this.showTextSyncingOsMenu(this.idleText());
  }

  private async returnToMainHud(): Promise<void> {
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.historyView = null;
    this.siteView = null;
    this.historyOpenedFromMenu = false;
    this.siteOpenedFromMenu = false;
    if (this.pages.length > 0) {
      this.mode = 'answer';
      await this.refreshHeader();
    } else {
      await this.showIdle();
    }
  }

  async openInHudMenu(selectedIndex = 0): Promise<void> {
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.historyView = null;
    this.siteView = null;
    this.menuView = createHudMenuState(selectedIndex);
    this.mode = 'menu';
    await this.showText(renderHudMenu(this.menuView, this.getMenuOptions()));
  }

  async showAnswerPages(
    pages: string[],
    opts?: { question?: string; answer?: string; sources?: number | null },
  ): Promise<void> {
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.historyView = null;
    this.siteView = null;
    this.pendingQuestion = '';
    this.lastAuthMessage = '';
    this.rawPages = [...pages];
    this.lastQuestion = opts?.question ?? '';
    this.lastAnswer = opts?.answer ?? '';
    this.lastSources = opts?.sources ?? null;
    this.pages = buildHudAnswerPages({
      header: this.headerLine('idle'),
      question: opts?.question,
      answer: opts?.answer,
      pages,
      sources: opts?.sources,
    });
    this.pageIndex = 0;
    this.mode = 'answer';
    await this.showTextSyncingOsMenu(this.pages[0]);
  }

  async mirrorBridgeStatus(
    phase: string,
    message: string,
    sttDurationMs?: number | null,
    transcript?: string | null,
  ): Promise<void> {
    if (this.mode === 'recording') return;
    if (phase === 'transcribing') {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      this.lastSttDurationMs = null;
      this.pendingQuestion = '';
      this.historyView = null;
      this.siteView = null;
      this.busyHeaderState = 'transcribing';
      this.mode = 'busy';
      await this.showText(this.headerLine('transcribing'));
      return;
    }
    if (typeof sttDurationMs === 'number' && Number.isFinite(sttDurationMs) && sttDurationMs >= 0) {
      this.lastSttDurationMs = sttDurationMs;
    }
    if (typeof transcript === 'string' && transcript.trim()) {
      this.pendingQuestion = transcript.trim();
    }
    if (phase === 'auth_required') {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      this.historyView = null;
      this.siteView = null;
      this.pendingQuestion = '';
      this.lastAuthMessage = message;
      this.mode = 'auth';
      await this.showText(`${this.headerLine('idle')}\n${t('hud.auth.requiredOnPhone')}\n\n${message}`);
      return;
    }
    if (phase === 'sending' || phase === 'waiting' || phase === 'streaming') {
      this.historyView = null;
      this.siteView = null;
      this.busyHeaderState = 'thinking';
      this.mode = 'busy';
      if (this.streamingActive && (phase === 'waiting' || phase === 'streaming')) {
        this.startStreamingPollerIfNeeded();
        return;
      }
      const token = this.startWaitingIndicatorIfNeeded();
      await this.renderWaitingScreen(token);
      this.startStreamingPollerIfNeeded();
      return;
    }
    if (phase === 'done' || phase === 'navigating') {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      return;
    }
    if (phase === 'error') {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      this.historyView = null;
      this.siteView = null;
      this.pendingQuestion = '';
      this.mode = 'idle';
      await this.showText(`${this.headerLine('idle')}\n${t('hud.error.generic', { message })}`);
      return;
    }
    if (phase === 'idle' && message === 'No speech detected' && this.mode === 'busy') {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      this.historyView = null;
      this.siteView = null;
      this.pendingQuestion = '';
      this.mode = 'idle';
      await this.showText(`${this.headerLine('idle')}\n${t('reply.detail.noSpeechDetected')}`);
      return;
    }
    if (phase === 'idle' && this.mode === 'auth') {
      await this.showIdle();
      return;
    }
    if (phase === 'idle' && this.mode === 'busy') {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
    }
  }

  private clearTimers(): void {
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    if (this.maxTimer !== null) {
      globalThis.clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
  }

  private async startRecording(): Promise<void> {
    if (!this.api.hasConfig()) {
      await this.showText(`${this.headerLine('idle')}\n${t('hud.error.pairFirst')}`);
      return;
    }
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.pcmChunks = [];
    this.pendingQuestion = '';
    this.lastSttDurationMs = null;
    this.mode = 'recording';
    const opened = await this.bridge.audioControl(true, AudioInputSource.Glasses);
    if (!opened) {
      this.mode = 'idle';
      await this.showText(`${this.headerLine('idle')}\n${t('hud.error.micOpenFailed')}`);
      return;
    }
    await this.showText(this.headerLine('recording'));
    this.callbacks.onStatusChange?.(t('reply.detail.recording'));

    // Generous safety cap only; sends captured audio when reached instead of discarding.
    // Do not arm it if the controller was disposed or recording already ended while awaiting above.
    if (this.disposed || this.mode !== 'recording') return;
    this.clearTimers();
    this.maxTimer = globalThis.setTimeout(() => {
      void this.stopRecordingAndSend();
    }, this.maxRecordMs);
    (this.maxTimer as { unref?: () => void }).unref?.();
  }

  private async stopRecordingAndSend(): Promise<void> {
    if (this.mode !== 'recording') return;
    this.clearTimers();
    this.mode = 'busy';
    await this.bridge.audioControl(false).catch(() => {});

    const pcm = concatPcmChunks(this.pcmChunks);
    this.pcmChunks = [];
    if (pcm.byteLength < 3200) {
      if (this.pages.length > 0) {
        this.mode = 'answer';
        await this.showText(this.pages[this.pageIndex] ?? this.pages[0]);
      } else {
        await this.showIdle();
      }
      return;
    }

    this.busyHeaderState = 'transcribing';
    await this.showText(this.headerLine('transcribing'));
    this.callbacks.onStatusChange?.(t('reply.detail.transcribing'));
    try {
      const wav = encodePcm16ToWav(pcm, 16000, 1);
      const sessionId = this.callbacks.getActiveSessionId?.() ?? undefined;
      this.startStreamingPollerIfNeeded();
      const res = await this.api.voicePrompt(wav, {
        lang: this.callbacks.getWhisperLang(),
        mode: this.callbacks.getPromptMode(),
        sessionId,
      });
      if (typeof res.sttDurationMs === 'number' && Number.isFinite(res.sttDurationMs) && res.sttDurationMs >= 0) {
        this.lastSttDurationMs = res.sttDurationMs;
        this.callbacks.onSttTiming?.(res.sttDurationMs, res.sttProvider ?? 'local');
      }
      if (res.authRequired) {
        this.stopWaitingIndicator();
        this.stopStreamingProgress();
        this.lastAuthMessage = '';
        this.mode = 'auth';
        await this.showText(`${this.headerLine('idle')}\n${t('hud.auth.requiredOnPhone')}`);
        return;
      }
      await this.showAnswerPages(res.pages, {
        question: res.transcript,
        answer: res.answer,
        sources: res.sources,
      });
      const readyText =
        res.pages.length === 1
          ? t('reply.detail.replyReadyOne', { count: res.pages.length })
          : t('reply.detail.replyReadyOther', { count: res.pages.length });
      this.callbacks.onStatusChange?.(readyText);
    } catch (err) {
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      this.pendingQuestion = '';
      if (err instanceof BridgeApiError && (err.emptySpeech || err.code === 'empty_speech')) {
        if (typeof err.sttDurationMs === 'number' && Number.isFinite(err.sttDurationMs) && err.sttDurationMs >= 0) {
          this.lastSttDurationMs = err.sttDurationMs;
          this.callbacks.onSttTiming?.(err.sttDurationMs, err.sttProvider ?? 'local');
        }
        const noSpeech = t('reply.detail.noSpeechDetected');
        this.mode = 'idle';
        await this.showText(`${this.headerLine('idle')}\n${noSpeech}`);
        this.callbacks.onStatusChange?.(noSpeech);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.mode = 'idle';
      await this.showText(`${this.headerLine('idle')}\n${t('hud.error.generic', { message: msg })}`);
      this.callbacks.onStatusChange?.(t('status.errorWithMessage', { message: msg }));
    }
  }

  private async openSwitchSiteSubmenu(fromMenu: boolean): Promise<void> {
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.siteOpenedFromMenu = fromMenu;
    let sessions: SessionSummary[] = [];
    let bookmarks: Bookmark[] = [];
    try {
      if (this.callbacks.getSessions) {
        sessions = this.callbacks.getSessions();
      } else if (this.api.hasConfig()) {
        sessions = (await this.api.getSessions()).sessions;
      }
    } catch {
      sessions = [];
    }
    try {
      if (this.callbacks.getBookmarks) {
        bookmarks = this.callbacks.getBookmarks();
      } else if (this.api.hasConfig()) {
        bookmarks = (await this.api.getBookmarks()).bookmarks;
      }
    } catch {
      bookmarks = [];
    }
    const items = buildHudSiteItems(sessions, bookmarks);
    if (items.length === 0) {
      this.siteView = null;
      this.mode = 'idle';
      await this.showText(`${this.headerLine('idle')}\n${t('hud.sites.empty')}`);
      return;
    }
    this.siteView = createHudSiteState(items);
    this.mode = 'switch_site';
    await this.showText(renderHudSiteList(this.siteView));
  }

  private async executeSwitchSiteSelection(): Promise<void> {
    if (!this.siteView) return;
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    const target = this.siteView.items[this.siteView.selectedIndex];
    if (!target) return;
    await this.showText(`${this.headerLine('idle')}\n${t('hud.sites.switching')}`);
    try {
      if (this.callbacks.onSwitchSite) {
        await this.callbacks.onSwitchSite({ sessionId: target.sessionId, url: target.url });
      } else if (target.sessionId) {
        await this.api.activateSession(target.sessionId);
      } else {
        await this.api.openSession(target.url);
      }
      this.pages = [];
      this.rawPages = [];
      this.lastQuestion = '';
      this.lastAnswer = '';
      this.lastSources = null;
      this.pageIndex = 0;
      this.siteView = null;
      this.siteOpenedFromMenu = false;
      this.historyOpenedFromMenu = false;
      await this.showIdle();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.siteView = null;
      this.mode = 'idle';
      await this.showText(`${this.headerLine('idle')}\n${t('hud.sites.switchFailed', { message })}`);
    }
  }

  private async loadAndRenderHudHistory(fromMenu: boolean): Promise<void> {
    if (!this.api.hasConfig()) return;
    this.stopWaitingIndicator();
    this.stopStreamingProgress();
    this.historyOpenedFromMenu = fromMenu;
    try {
      const limit = this.callbacks.getHistoryLimit?.() ?? DEFAULT_HISTORY_LIMIT;
      const scope = this.getHistoryScope();
      const activeUrl = this.callbacks.getActiveSiteUrl?.() ?? '';
      const sessionId = this.callbacks.getActiveSessionId?.() ?? undefined;
      let bookmarks: Bookmark[] = [];
      try {
        if (this.callbacks.getBookmarks) {
          bookmarks = this.callbacks.getBookmarks();
        } else if (this.api.hasConfig()) {
          bookmarks = (await this.api.getBookmarks()).bookmarks;
        }
      } catch {
        bookmarks = [];
      }
      const reqOpts = resolveHistoryRequestOpts(scope, activeUrl, sessionId);
      const rawItems = this.callbacks.onHistoryRefresh
        ? await this.callbacks.onHistoryRefresh()
        : (await this.api.getHistory(limit, reqOpts)).items;
      const items = applyHistoryScopeFilter(rawItems, scope, activeUrl);
      if (items.length === 0) {
        this.historyView = null;
        this.mode = 'idle';
        await this.showTextSyncingOsMenu(`${this.headerLine('idle')}\n${t('hud.history.empty')}`);
        return;
      }
      this.historyView = createHudHistoryState(items, limit, bookmarks, {
        scope,
        siteLabel: this.callbacks.getSiteLabel(),
        siteUrl: activeUrl,
      });
      this.mode = 'history_list';
      await this.showTextSyncingOsMenu(getCurrentHudHistoryScreen(this.historyView));
    } catch (err) {
      this.historyView = null;
      this.mode = 'idle';
      const message = err instanceof Error ? err.message : String(err);
      await this.showTextSyncingOsMenu(`${this.headerLine('idle')}\n${t('hud.error.historyFailed', { message })}`);
    }
  }

  private async handleMenuClick(itemID: number | undefined, fromMenu = false): Promise<void> {
    if (itemID === HUD_MENU_IDS.NEW_CHAT) {
      if (!this.api.hasConfig()) return;
      this.stopWaitingIndicator();
      this.stopStreamingProgress();
      this.historyView = null;
      this.siteView = null;
      await this.showText(`${this.headerLine('idle')}\n${t('hud.status.startingNewChat')}`);
      try {
        const sessionId = this.callbacks.getActiveSessionId?.() ?? undefined;
        await this.api.newChat(sessionId);
        this.pages = [];
        this.rawPages = [];
        this.lastQuestion = '';
        this.lastAnswer = '';
        this.lastSources = null;
        this.pageIndex = 0;
        this.callbacks.onNewChatDone?.();
        await this.showIdle();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.showText(`${this.headerLine('idle')}\n${t('hud.error.newChatFailed', { message })}`);
      }
      return;
    }
    if (itemID === HUD_MENU_IDS.RECENT_HISTORY) {
      await this.loadAndRenderHudHistory(fromMenu);
      return;
    }
    if (itemID === HUD_MENU_IDS.SWITCH_SITE) {
      if (!this.api.hasConfig()) return;
      await this.openSwitchSiteSubmenu(fromMenu);
    }
  }

  private async handleEvent(event: EvenHubEvent): Promise<void> {
    if (event.audioEvent && this.mode === 'recording') {
      const chunk = normalizePcmChunk(event.audioEvent.audioPcm);
      if (chunk && chunk.byteLength > 0) {
        this.pcmChunks.push(chunk);
      }
      return;
    }

    if (event.menuItemClickEvent) {
      await this.handleMenuClick(event.menuItemClickEvent.itemID, false);
      return;
    }

    const evType = extractHudGestureEventType(event);
    if (evType === null) return;

    const source = event.textEvent ? 'text' : event.listEvent ? 'list' : event.sysEvent ? 'sys' : null;
    if (source !== null) {
      const now = Date.now();
      if (
        this.lastGestureSource !== null &&
        this.lastGestureSource !== source &&
        this.lastGestureType === evType &&
        now - this.lastGestureAt < 150
      ) {
        return;
      }
      this.lastGestureSource = source;
      this.lastGestureType = evType;
      this.lastGestureAt = now;
    }

    if (evType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      if (this.mode === 'recording' || this.mode === 'busy') {
        return;
      }
      if (this.mode === 'history_detail' && this.historyView) {
        this.historyView = collapseHudHistoryToList(this.historyView);
        this.mode = 'history_list';
        await this.showText(getCurrentHudHistoryScreen(this.historyView));
        return;
      }
      if (this.mode === 'history_list') {
        this.historyView = null;
        if (this.historyOpenedFromMenu) {
          this.historyOpenedFromMenu = false;
          await this.openInHudMenu(this.menuView.selectedIndex);
        } else {
          await this.returnToMainHud();
        }
        return;
      }
      if (this.mode === 'switch_site') {
        this.siteView = null;
        if (this.siteOpenedFromMenu) {
          this.siteOpenedFromMenu = false;
          await this.openInHudMenu(this.menuView.selectedIndex);
        } else {
          await this.returnToMainHud();
        }
        return;
      }
      if (this.mode === 'menu') {
        await this.returnToMainHud();
        return;
      }
      // On main HUD, double-tap opens the in-HUD menu instead of exiting the app.
      await this.openInHudMenu();
      return;
    }

    if (evType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      if (this.mode === 'menu') {
        const next = moveHudMenuSelection(this.menuView, 1);
        if (next !== this.menuView) {
          this.menuView = next;
          await this.showText(renderHudMenu(this.menuView, this.getMenuOptions()));
        }
        return;
      }
      if (this.mode === 'switch_site' && this.siteView) {
        const next = moveHudSiteSelection(this.siteView, 1);
        if (next !== this.siteView) {
          this.siteView = next;
          await this.showText(renderHudSiteList(this.siteView));
        }
        return;
      }
      if (this.mode === 'history_list' && this.historyView) {
        const next = moveHudHistorySelection(this.historyView, 1);
        if (next !== this.historyView) {
          this.historyView = next;
          await this.showText(getCurrentHudHistoryScreen(this.historyView));
        }
        return;
      }
      if (this.mode === 'history_detail' && this.historyView) {
        const next = stepHudHistoryDetailPage(this.historyView, 1);
        if (next !== this.historyView) {
          this.historyView = next;
          await this.showText(getCurrentHudHistoryScreen(this.historyView));
        }
        return;
      }
      if (this.mode === 'busy' && this.streamingActive && this.streamingPages.length > 0) {
        if (this.streamingPageIndex < this.streamingPages.length - 1) {
          this.streamingPageIndex += 1;
          if (this.streamingPageIndex >= this.streamingPages.length - 1) {
            this.streamingFollowTail = true;
          }
          const content = this.streamingPages[this.streamingPageIndex] ?? '';
          const token = this.streamingToken;
          await this.enqueueShow(content, () => {
            if (token !== this.streamingToken || this.disposed || !this.started || this.mode !== 'busy' || !this.streamingActive) {
              return false;
            }
            this.streamingLastRendered = content;
            this.streamingLastWriteAt = this.timers.now();
            return true;
          });
        }
        return;
      }
      if (this.mode === 'answer' && this.pageIndex < this.pages.length - 1) {
        this.pageIndex += 1;
        await this.showText(this.pages[this.pageIndex]);
      }
      return;
    }

    if (evType === OsEventTypeList.SCROLL_TOP_EVENT) {
      if (this.mode === 'menu') {
        const next = moveHudMenuSelection(this.menuView, -1);
        if (next !== this.menuView) {
          this.menuView = next;
          await this.showText(renderHudMenu(this.menuView, this.getMenuOptions()));
        }
        return;
      }
      if (this.mode === 'switch_site' && this.siteView) {
        const next = moveHudSiteSelection(this.siteView, -1);
        if (next !== this.siteView) {
          this.siteView = next;
          await this.showText(renderHudSiteList(this.siteView));
        }
        return;
      }
      if (this.mode === 'history_list' && this.historyView) {
        const next = moveHudHistorySelection(this.historyView, -1);
        if (next !== this.historyView) {
          this.historyView = next;
          await this.showText(getCurrentHudHistoryScreen(this.historyView));
        }
        return;
      }
      if (this.mode === 'history_detail' && this.historyView) {
        const next = stepHudHistoryDetailPage(this.historyView, -1);
        if (next !== this.historyView) {
          this.historyView = next;
          await this.showText(getCurrentHudHistoryScreen(this.historyView));
        }
        return;
      }
      if (this.mode === 'busy' && this.streamingActive && this.streamingPages.length > 0) {
        if (this.streamingPageIndex > 0) {
          this.streamingPageIndex -= 1;
          this.streamingFollowTail = false;
          const content = this.streamingPages[this.streamingPageIndex] ?? '';
          const token = this.streamingToken;
          await this.enqueueShow(content, () => {
            if (token !== this.streamingToken || this.disposed || !this.started || this.mode !== 'busy' || !this.streamingActive) {
              return false;
            }
            this.streamingLastRendered = content;
            this.streamingLastWriteAt = this.timers.now();
            return true;
          });
        }
        return;
      }
      if (this.mode === 'answer' && this.pageIndex > 0) {
        this.pageIndex -= 1;
        await this.showText(this.pages[this.pageIndex]);
      }
      return;
    }

    if (evType === OsEventTypeList.CLICK_EVENT) {
      if (this.mode === 'menu') {
        const menuItems = getHudMenuItems(undefined, this.getMenuOptions());
        const selected = menuItems[this.menuView.selectedIndex];
        if (selected) {
          await this.handleMenuClick(selected.itemID, true);
        }
        return;
      }
      if (this.mode === 'switch_site') {
        await this.executeSwitchSiteSelection();
        return;
      }
      if (this.mode === 'history_list' && this.historyView) {
        this.historyView = expandHudHistorySelection(this.historyView);
        this.mode = 'history_detail';
        await this.showText(getCurrentHudHistoryScreen(this.historyView));
        return;
      }
      if (this.mode === 'history_detail' && this.historyView) {
        this.historyView = collapseHudHistoryToList(this.historyView);
        this.mode = 'history_list';
        await this.showText(getCurrentHudHistoryScreen(this.historyView));
        return;
      }
      if (this.mode === 'recording') {
        await this.stopRecordingAndSend();
      } else if (this.mode !== 'busy') {
        await this.startRecording();
      }
    }
  }
}
