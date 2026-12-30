import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import {
  BridgeApiError,
  type AuthStateResponse,
  type Bookmark,
  type BridgeApiClient,
  type BridgeSettings,
  type BridgeSettingsPatch,
  type BridgeStatus,
  type HistoryItem,
  type OpenSessionResponse,
  type ProfileSummary,
  type PromptResult,
  type SessionsResponse,
  type SessionSummary,
  type SttProvider,
  type SwitchSessionResponse,
} from './api';
import type { G2HudController } from './hud';
import { applyI18nToDom, t } from './i18n/index.js';
import { assetToDataUrl, decodeQrFromDataUrl } from './qr';
import {
  applyHistoryResult,
  applyHistoryScopeFilter,
  applySseReplyEvent,
  applyStatusEvent,
  applyStreamingProgress,
  authFieldsSignature,
  beginMirrorPickRequest,
  beginMirrorPickSave,
  beginTypedPrompt,
  buildClovaSettingsPatch,
  buildCustomProfileSavePayload,
  cancelMirrorPicker,
  clearReplyForNewChat,
  completeTypedPrompt,
  copyTextWithFallback,
  createInitialMirrorPickerState,
  createInitialReplyState,
  DEFAULT_CLOVA_SPEECH_INVOKE_URL,
  DEFAULT_ELEVENLABS_STT_MODEL,
  DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GROQ_STT_MODEL,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_KEEP_SITE_CONNECTED,
  DEFAULT_MIRROR_ZOOM_VIEW,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_PREVIEW_POST_COMPLETION_MS,
  DEFAULT_PREVIEW_SYNC_INTERVAL_MS,
  DEFAULT_STT_PROVIDER,
  dispatchMirrorTap,
  failTypedPrompt,
  formatHistoryScopeTitle,
  formatHistoryTime,
  formatReplyMeta,
  formatSttProviderLabel,
  formatWebViewHistoryRow,
  formatWebViewSttTiming,
  ELEVENLABS_STT_MODELS,
  GEMINI_STT_MODELS,
  getHudPageDisplay,
  formatMirrorZoomPercent,
  getWebViewHistoryItems,
  GROQ_STT_MODELS,
  isBlankBrowserUrl,
  isEmptySpeechMessage,
  isMirrorPickerActive,
  mapZoomedTapToViewportCoords,
  markTypedPromptAuthRequired,
  MAX_HISTORY_LIMIT,
  MirrorZoomGesture,
  normalizeAudioUploadFormat,
  normalizeClovaInvokeUrlForInput,
  normalizeConfirmAutoSeconds,
  normalizeHistoryLimit,
  normalizeHistoryScope,
  normalizeKeepAliveSettings,
  normalizeKeepSiteConnected,
  normalizePromptMode,
  OPENAI_STT_MODELS,
  parsePairingInput,
  PreviewSyncController,
  PromptModeSyncController,
  pruneExpandedHistoryIds,
  QuietVoiceBoostSync,
  normalizeQuietVoiceStt,
  resolveAutoRestoreUrl,
  resolveBridgeErrorMessage,
  resolveClearHistoryConfirmMessage,
  resolveConciseSuffixForSave,
  resolveConciseSuffixUiState,
  resolveDisplaySiteLabel,
  resolveHistoryBookmarkName,
  resolveHistoryRequestOpts,
  resolveMirrorPickFailure,
  resolveMirrorPickSaveFailure,
  resolveMirrorPickSaveSuccess,
  resolveMirrorPickSuccess,
  resolveSessionDisplayLabel,
  retryMirrorPick,
  selectHistoryReply,
  shouldMirrorTapPick,
  shouldSyncBridgeSetting,
  SiteSwitchCoordinator,
  stepReplyPage,
  toggleExpandedHistoryId,
  toggleMirrorPicker,
  truncatePickPreview,
  updateConciseSuffixForLanguage,
  updateConciseSuffixFromInput,
  type AudioUploadFormat,
  type ConciseSuffixUiState,
  type ElementPickTarget,
  type HistoryScope,
  type MirrorPickerState,
  type ReplyViewState,
} from './shared';
import type { AppStorage, StoredConfig } from './storage';

function esc(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export class PhoneControlUi {
  private cfg: StoredConfig;
  private connected = false;
  private siteLabel = '';
  private profiles: ProfileSummary[] = [];
  private selectedProfile = 'auto';
  private bookmarks: Bookmark[] = [];
  private editingBookmarkIndex: number | null = null;
  private history: HistoryItem[] = [];
  private expandedHistoryIds = new Set<string>();
  private authState: AuthStateResponse | null = null;
  private unsubscribeSse: (() => void) | null = null;
  private authPollTimer: number | null = null;
  private hasLiveStatusMessage = false;
  private lastMessage = '';
  private bridgeUrlLabel = '';
  private bridgeTitleLabel = '';
  private lastWhisperStatus: {
    whisper: string;
    whisperAdapter: string;
    sttProvider?: SttProvider;
    sttModel?: string;
    sttAvailable?: boolean;
  } | null = null;
  private whisperLabel = '';
  private sttProvider: SttProvider = DEFAULT_STT_PROVIDER;
  private geminiSttModel: string = DEFAULT_GEMINI_STT_MODEL;
  private openaiSttModel: string = DEFAULT_OPENAI_STT_MODEL;
  private groqSttModel: string = DEFAULT_GROQ_STT_MODEL;
  private elevenlabsSttModel: string = DEFAULT_ELEVENLABS_STT_MODEL;
  private showSttTime = false;
  private hasGeminiApiKey = false;
  private hasOpenaiApiKey = false;
  private hasGroqApiKey = false;
  private hasElevenlabsApiKey = false;
  private hasClovaSpeechSecretKey = false;
  private hasClovaCsrClientId = false;
  private hasClovaCsrClientSecret = false;
  private clovaSpeechInvokeUrl = '';
  private clovaBoostings = '';
  private clovaInvokeUrlDirty = false;
  private clovaBoostingsDirty = false;
  private lastSttDurationMs: number | null = null;
  private lastSttProvider: string | null = null;
  private replyState: ReplyViewState = createInitialReplyState();
  private lastRenderedReplyStatus: ReplyViewState['status'] = 'empty';
  private lastRenderedReplyHadAnswer = false;
  private requestSeq = 0;
  private replyMutationSeq = 0;
  private historyFetchSeq = 0;
  private renderedHistorySig = '';
  private copyFeedbackTimer: number | null = null;
  private previewBlobUrl: string | null = null;
  private previewImgToken = 0;
  private previewSync: PreviewSyncController<Blob>;
  private fullscreenSync: PreviewSyncController<Blob>;
  private readonly siteSwitch: SiteSwitchCoordinator<OpenSessionResponse | SwitchSessionResponse, SessionsResponse>;
  private fullscreenOpen = false;
  private tabPickerOpen = false;
  private fsTabPickerOpen = false;
  private fsKeyboardOpen = false;
  private tapMarkerTimer: number | null = null;
  private inlineTapMarkerTimer: number | null = null;
  private pickerState: MirrorPickerState = createInitialMirrorPickerState();
  private pickerReqSeq = 0;
  private pickerToastTimer: number | null = null;
  private pickerToastText = '';
  private lastFsPickerChromeVisible = false;
  private readonly mirrorZoom = new MirrorZoomGesture();
  private readonly mirrorPointerMode = typeof window !== 'undefined' && typeof window.PointerEvent === 'function';
  private sessions: SessionSummary[] = [];
  private activeSessionId: string | null = null;
  private maxSessions = 4;
  private pendingDeleteHistoryId: string | null = null;
  private clearHistoryConfirmOpen = false;
  private historyNoticeTimer: number | null = null;
  private historyNoticeText = '';
  private keepSiteConnected = DEFAULT_KEEP_SITE_CONNECTED;
  private lastUrl = '';
  private connectInFlight: Promise<void> | null = null;
  private connectSeq = 0;
  private sseRetryTimer: number | null = null;
  private lastSsePhase = '';
  private conciseSuffixState: ConciseSuffixUiState;
  private conciseSuffixDirty = false;
  private whisperLangDirty = false;
  private whisperLangSaveSeq = 0;
  private pendingConfirmationTranscript: string | null = null;
  private pendingConfirmationBusy = false;
  private pendingConfirmationCountdownSec: number | null = null;
  private lastHudVoiceOutcomeAt = -Infinity;
  private webViewPollTimer: number | null = null;
  private webViewPollToken = 0;
  private webViewPollInFlight = false;
  private webViewPollDisabled = false;
  private readonly promptModeSync: PromptModeSyncController;
  private readonly quietVoiceSync: QuietVoiceBoostSync;

  constructor(
    private readonly root: HTMLElement,
    private readonly api: BridgeApiClient,
    private readonly storage: AppStorage,
    private readonly sdkBridge: EvenAppBridge | null,
    private readonly hud: G2HudController | null,
    initialCfg: StoredConfig,
  ) {
    this.cfg = { ...initialCfg };
    this.conciseSuffixState = resolveConciseSuffixUiState('', this.cfg.whisperLang);
    this.previewSync = new PreviewSyncController<Blob>({
      intervalMs: DEFAULT_PREVIEW_SYNC_INTERVAL_MS,
      postCompletionMs: DEFAULT_PREVIEW_POST_COMPLETION_MS,
      isConnected: () => this.connected,
      isVisible: () => !this.fullscreenOpen && document.visibilityState !== 'hidden',
      shouldDeferAutoUpdate: () => this.isAuthInteracting(),
      fetchScreenshot: async (etag) => {
        const res = await this.api.fetchScreenshot(etag, this.activeSessionId ?? undefined);
        return res.changed
          ? { changed: true, etag: res.etag, image: res.blob }
          : { changed: false, etag: res.etag };
      },
      applyImage: (blob, _etag, manual) => this.applyPreviewBlob(blob, manual),
      onError: (err, manual) => {
        if (manual) {
          this.setStatusMessage(
            t('status.previewError', { message: err instanceof Error ? err.message : String(err) }),
          );
        }
      },
    });
    this.fullscreenSync = new PreviewSyncController<Blob>({
      intervalMs: DEFAULT_PREVIEW_SYNC_INTERVAL_MS,
      postCompletionMs: DEFAULT_PREVIEW_POST_COMPLETION_MS,
      isConnected: () => this.connected,
      isVisible: () => this.fullscreenOpen && document.visibilityState !== 'hidden',
      fetchScreenshot: async (etag) => {
        const res = await this.api.fetchScreenshot(etag, this.activeSessionId ?? undefined);
        return res.changed
          ? { changed: true, etag: res.etag, image: res.blob }
          : { changed: false, etag: res.etag };
      },
      applyImage: (blob, _etag, manual) => this.applyPreviewBlob(blob, manual),
      onError: () => {},
    });
    this.siteSwitch = new SiteSwitchCoordinator({
      openSession: (url) => this.api.openSession(url, { activate: true }),
      activateSession: (sessionId) => this.api.activateSession(sessionId),
      fetchSessions: () => this.api.getSessions(),
      applyResult: (res) => this.applySiteSwitchResult(res),
      applyResync: (list) => this.applyBridgeSessions(list),
      onFailure: (err) => {
        this.setStatusMessage(
          t('status.navigateFailed', { message: err instanceof Error ? err.message : String(err) }),
        );
      },
    });
    this.promptModeSync = new PromptModeSyncController({
      getMode: () => this.cfg.promptMode,
      setMode: (mode) => {
        this.cfg.promptMode = mode;
      },
      isConnected: () => this.connected,
      saveLocalConfig: () => this.storage.saveConfig(this.cfg),
      refreshHudHeader: () => this.hud?.refreshHeader(),
      saveBridgePromptMode: (promptMode) => this.api.saveSettings({ promptMode }),
      onError: (err) => {
        this.setStatusMessage(
          t('status.settingsError', { message: err instanceof Error ? err.message : String(err) }),
        );
      },
    });
    this.quietVoiceSync = new QuietVoiceBoostSync({
      getEnabled: () => this.cfg.quietVoiceBoost,
      setEnabled: (enabled) => {
        this.cfg.quietVoiceBoost = enabled;
      },
      syncWebViewToggle: (enabled) => {
        const quietVoiceCb = this.root.querySelector<HTMLInputElement>('#set-quiet-voice-boost');
        if (quietVoiceCb) quietVoiceCb.checked = enabled;
      },
      saveLocalConfig: () => this.storage.saveConfig(this.cfg),
      refreshHud: () => this.hud?.refreshForQuietVoiceBoost().catch(() => {}),
    });
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  getActiveSiteUrl(): string {
    return this.bridgeUrlLabel;
  }

  getSessions(): SessionSummary[] {
    return this.sessions.map((s) => ({ ...s }));
  }

  getBookmarks(): Bookmark[] {
    return this.bookmarks.map((b) => ({ ...b }));
  }

  async switchSiteFromHud(target: { sessionId?: string; url: string }): Promise<void> {
    if (target.sessionId) {
      await this.switchToSession(target.sessionId, { throwOnError: true });
    } else if (target.url) {
      await this.openSiteSession(target.url, { throwOnError: true });
    }
  }

  notifyNewChatFromHud(): void {
    this.replyMutationSeq += 1;
    this.replyState = clearReplyForNewChat(
      this.replyState,
      this.history.map((it) => it.id),
    );
    this.renderReplyCard();
    void this.activeMirrorSync().refreshAfterAction();
  }

  private activeMirrorSync(): PreviewSyncController<Blob> {
    return this.fullscreenOpen ? this.fullscreenSync : this.previewSync;
  }

  private beginMirrorPromptPolling(): void {
    this.previewSync.beginPromptPolling();
    this.fullscreenSync.beginPromptPolling();
  }

  private completeMirrorPromptPolling(): void {
    this.previewSync.completePromptPolling();
    this.fullscreenSync.completePromptPolling();
  }

  private cancelMirrorPromptPolling(): void {
    this.previewSync.cancelPromptPolling();
    this.fullscreenSync.cancelPromptPolling();
  }

  getSiteLabel(): string {
    return (
      resolveDisplaySiteLabel({
        siteLabel: this.siteLabel,
        url: this.bridgeUrlLabel,
        bookmarks: this.bookmarks,
      }) || t('hud.header.defaultSite')
    );
  }

  isConnected(): boolean {
    return this.connected;
  }

  getPromptMode(): 'concise' | 'detailed' {
    return this.cfg.promptMode;
  }

  async togglePromptMode(): Promise<'concise' | 'detailed'> {
    const nextMode = this.cfg.promptMode === 'concise' ? 'detailed' : 'concise';
    const result = await this.promptModeSync.selectMode(nextMode);
    this.syncControls();
    return result;
  }

  getWhisperLang(): string {
    return this.cfg.whisperLang;
  }

  getAudioUploadFormat(): AudioUploadFormat {
    return this.cfg.audioUploadFormat;
  }

  getQuietVoiceStt(): string {
    return this.cfg.quietVoiceStt;
  }

  getQuietVoiceBoost(): boolean {
    return this.cfg.quietVoiceBoost;
  }

  getConfirmBeforeSend(): boolean {
    return this.cfg.confirmBeforeSend;
  }

  getConfirmAutoSeconds(): number {
    return this.cfg.confirmAutoSeconds;
  }

  setPendingConfirmationCountdown(countdownSec: number | null): void {
    const next =
      typeof countdownSec === 'number' && Number.isFinite(countdownSec) && countdownSec > 0
        ? Math.round(countdownSec)
        : null;
    if (this.pendingConfirmationCountdownSec === next) return;
    this.pendingConfirmationCountdownSec = next;
    this.renderReplyCard();
  }

  handleHudVoiceOutcome(outcome: { kind: 'empty_speech' | 'error'; message: string }): void {
    this.lastHudVoiceOutcomeAt = Date.now();
    this.stopWebViewProgressPoller();
    this.cancelMirrorPromptPolling();
    if (outcome.kind === 'empty_speech') {
      this.setStatusMessage(outcome.message);
      if (this.replyState.status === 'progress' || this.replyState.status === 'sending') {
        this.replyMutationSeq += 1;
        this.replyState = {
          ...this.replyState,
          status: 'empty',
          statusLabel: t('reply.status.ready'),
          statusDetail: outcome.message,
          awaitingSseDone: false,
          pendingSseDoneHistory: false,
          sseSeenSending: false,
        };
        this.renderReplyCard();
      }
      return;
    }
    this.setStatusMessage(t('status.errorWithMessage', { message: outcome.message }));
    if (
      this.replyState.status === 'progress' ||
      this.replyState.status === 'sending' ||
      this.replyState.status === 'empty'
    ) {
      this.replyMutationSeq += 1;
      this.replyState = {
        ...this.replyState,
        status: 'error',
        statusLabel: t('reply.status.error'),
        statusDetail: outcome.message,
        awaitingSseDone: false,
        pendingSseDoneHistory: false,
        sseSeenSending: false,
      };
      this.renderReplyCard();
    }
  }

  setPendingConfirmation(
    pending: { transcript: string } | null,
    reason?: 'confirmed' | 'discarded' | 'cleared',
  ): void {
    if (pending) {
      this.pendingConfirmationTranscript = pending.transcript;
      this.pendingConfirmationBusy = false;
      this.replyMutationSeq += 1;
      this.replyState = {
        ...this.replyState,
        status: 'progress',
        statusLabel: t('confirm.statusBadge'),
        statusDetail: t('confirm.webTitle'),
        prompt: pending.transcript,
        answer: '',
        pages: [],
        pageIndex: 0,
        sources: null,
        historyId: null,
        pinnedHistoryId: null,
        origin: 'sse',
      };
      this.renderReplyCard();
      return;
    }
    const prevTranscript = this.pendingConfirmationTranscript;
    this.pendingConfirmationTranscript = null;
    this.pendingConfirmationBusy = false;
    this.pendingConfirmationCountdownSec = null;
    if (reason === 'confirmed' && prevTranscript) {
      this.beginMirrorPromptPolling();
      this.replyMutationSeq += 1;
      this.replyState = {
        ...this.replyState,
        status: 'sending',
        statusLabel: t('reply.status.sending'),
        statusDetail: t('reply.detail.sendingPrompt'),
        prompt: prevTranscript,
        answer: '',
        pages: [],
        pageIndex: 0,
        sources: null,
        historyId: null,
        pinnedHistoryId: null,
        origin: 'sse',
      };
    } else if (reason === 'discarded') {
      this.replyMutationSeq += 1;
      this.replyState = {
        ...this.replyState,
        status: 'empty',
        statusLabel: t('reply.status.ready'),
        statusDetail: t('confirm.discarded'),
        prompt: '',
        answer: '',
        pages: [],
        pageIndex: 0,
        sources: null,
        historyId: null,
        pinnedHistoryId: null,
        origin: 'none',
      };
      this.setStatusMessage(t('confirm.discarded'));
    }
    this.renderReplyCard();
  }

  handleConfirmedHudReply(_res: PromptResult): void {
    void this.refreshHistory('sse_done');
    this.completeMirrorPromptPolling();
  }

  toggleQuietVoiceBoostFromHud(): Promise<boolean> {
    return this.quietVoiceSync.toggleFromHud();
  }

  getHistoryLimit(): number {
    return this.cfg.historyLimit;
  }

  getHistoryScope(): HistoryScope {
    return this.cfg.historyScope;
  }

  applyStreamingReplyText(partialText: string): void {
    const next = applyStreamingProgress(this.replyState, partialText);
    if (next !== this.replyState) {
      this.replyMutationSeq += 1;
      this.replyState = next;
      this.renderReplyCard();
    }
  }

  private stopWebViewProgressPoller(): void {
    if (this.webViewPollTimer !== null) {
      window.clearTimeout(this.webViewPollTimer);
      this.webViewPollTimer = null;
    }
    this.webViewPollToken += 1;
    this.webViewPollInFlight = false;
    this.webViewPollDisabled = false;
  }

  private startWebViewProgressPollerIfNeeded(): void {
    if (this.hud || !this.connected || this.webViewPollDisabled) return;
    if (typeof this.api.getPromptProgress !== 'function') return;
    if (this.webViewPollTimer !== null || this.webViewPollInFlight) return;
    const token = this.webViewPollToken;
    this.webViewPollTimer = window.setTimeout(() => {
      this.webViewPollTimer = null;
      void this.pollWebViewProgressOnce(token);
    }, 450);
  }

  private async pollWebViewProgressOnce(token: number): Promise<void> {
    if (token !== this.webViewPollToken || this.hud || !this.connected || this.webViewPollDisabled) {
      return;
    }
    this.webViewPollInFlight = true;
    let shouldStop = false;
    try {
      const res = await this.api.getPromptProgress(this.activeSessionId ?? undefined);
      if (token !== this.webViewPollToken) return;
      if (res && res.active && !res.done && typeof res.text === 'string' && res.text.trim().length > 0) {
        this.applyStreamingReplyText(res.text);
      }
      if (res && res.done && this.replyState.status === 'progress' && this.replyState.answer.length > 0) {
        shouldStop = true;
      }
    } catch (err) {
      if (err instanceof BridgeApiError && err.status === 404) {
        this.webViewPollDisabled = true;
        shouldStop = true;
      }
    } finally {
      if (token === this.webViewPollToken) {
        this.webViewPollInFlight = false;
      }
    }
    if (
      !shouldStop &&
      token === this.webViewPollToken &&
      !this.hud &&
      this.connected &&
      !this.webViewPollDisabled &&
      this.webViewPollTimer === null
    ) {
      this.webViewPollTimer = window.setTimeout(() => {
        this.webViewPollTimer = null;
        void this.pollWebViewProgressOnce(token);
      }, 450);
    }
  }

  getShowSttTime(): boolean {
    return this.showSttTime;
  }

  getLastSttDurationMs(): number | null {
    return this.lastSttDurationMs;
  }

  recordSttTiming(durationMs: number, provider: string): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.lastSttDurationMs = Math.round(durationMs);
    this.lastSttProvider = provider || this.sttProvider;
    this.syncSttTimeChip();
  }

  mount(): void {
    const initialStatusText = this.hasLiveStatusMessage ? this.lastMessage : t('status.notPaired');
    this.root.innerHTML = `
      <main class="container">
        <header class="header">
          <h1 data-i18n="app.title">${esc(t('app.title'))}</h1>
          <span id="conn-badge" class="badge badge-off">${esc(t('status.badge.offline'))}</span>
        </header>

        <section class="card" id="status-card">
          <div class="row-between">
            <strong data-i18n="section.liveStatus">${esc(t('section.liveStatus'))}</strong>
            <button id="btn-refresh-status" class="btn-small" data-i18n="action.refresh">${esc(t('action.refresh'))}</button>
          </div>
          <div class="status-msg-row">
            <p id="status-msg" class="muted">${esc(initialStatusText)}</p>
            <span id="status-stt-time" class="stt-time-chip" hidden></span>
          </div>
          <p id="status-tab" class="small muted"></p>
          <p id="status-whisper" class="small muted"></p>
          <div id="session-tabs" class="session-tabs"></div>
          <div id="tab-picker" class="tab-picker" hidden></div>
          <div id="inline-picker-banner" class="picker-banner" hidden>
            <span id="inline-picker-banner-text" class="picker-banner-text"></span>
            <button id="btn-inline-picker-cancel" type="button" class="btn-small" data-i18n="action.cancel">${esc(t('action.cancel'))}</button>
          </div>
          <div class="preview-wrap">
            <img id="preview-img" class="preview-clickable" data-i18n-alt="status.previewAlt" alt="${esc(t('status.previewAlt'))}" hidden />
            <span id="inline-tap-marker" class="tap-marker" hidden></span>
          </div>
          <div id="inline-picker-panel" class="picker-panel" hidden>
            <div class="picker-panel-section">
              <div class="small muted picker-panel-label" data-i18n="picker.previewLabel">${esc(t('picker.previewLabel'))}</div>
              <div id="inline-picker-preview" class="picker-preview-text"></div>
            </div>
            <div class="picker-panel-section">
              <div class="picker-selector-meta">
                <span class="small muted picker-panel-label" data-i18n="picker.selectorLabel">${esc(t('picker.selectorLabel'))}</span>
                <span id="inline-picker-matches" class="small muted picker-match-count"></span>
              </div>
              <div class="picker-selector-row"><code id="inline-picker-selector"></code></div>
            </div>
            <p id="inline-picker-error" class="picker-error small" hidden></p>
            <div class="picker-panel-actions">
              <button id="btn-inline-picker-save" type="button" class="btn-primary btn-compact" data-i18n="picker.save">${esc(t('picker.save'))}</button>
              <button id="btn-inline-picker-retry" type="button" class="btn-secondary btn-compact" data-i18n="picker.retry">${esc(t('picker.retry'))}</button>
              <button id="btn-inline-picker-panel-cancel" type="button" class="btn-secondary btn-compact" data-i18n="action.cancel">${esc(t('action.cancel'))}</button>
            </div>
          </div>
          <div id="inline-picker-toast" class="picker-toast" role="status" aria-live="polite" hidden></div>
          <div class="btn-row">
            <button id="btn-fullscreen" type="button" class="btn-secondary" data-i18n="action.fullscreen">${esc(t('action.fullscreen'))}</button>
            <button id="btn-new-chat" type="button" class="btn-secondary" data-i18n="action.newChat">${esc(t('action.newChat'))}</button>
          </div>
          <div class="picker-btn-row">
            <button id="btn-pick-answer" type="button" class="btn-picker-primary" data-i18n="picker.pickAnswer">${esc(t('picker.pickAnswer'))}</button>
            <button id="btn-pick-input" type="button" class="btn-small btn-picker-secondary" data-i18n="picker.pickInput">${esc(t('picker.pickInput'))}</button>
          </div>
        </section>

        <div id="mirror-overlay" class="mirror-overlay" hidden>
          <div class="mirror-topbar">
            <div class="mirror-tabs-wrap">
              <div id="fs-session-tabs" class="session-tabs"></div>
            </div>
            <button id="btn-fs-close" type="button" class="btn-small mirror-close-btn" data-i18n="action.close">${esc(t('action.close'))}</button>
          </div>
          <div id="fs-tab-picker" class="tab-picker mirror-tab-picker" hidden></div>
          <div id="fs-picker-banner" class="picker-banner" hidden>
            <span id="fs-picker-banner-text" class="picker-banner-text"></span>
            <button id="btn-fs-picker-cancel" type="button" class="btn-small" data-i18n="action.cancel">${esc(t('action.cancel'))}</button>
          </div>
          <div id="fs-stage" class="mirror-stage">
            <img id="fs-preview-img" data-i18n-alt="status.previewAlt" alt="${esc(t('status.previewAlt'))}" hidden />
            <span id="fs-tap-marker" class="tap-marker" hidden></span>
            <div id="fs-tap-hint" class="mirror-tap-hint" data-i18n="mirror.tapHint">${esc(t('mirror.tapHint'))}</div>
          </div>
          <div id="fs-picker-toast" class="picker-toast" role="status" aria-live="polite" hidden></div>
          <div id="fs-kbd-bar" class="mirror-kbd-bar" hidden>
            <form id="fs-kbd-form" class="mirror-kbd-form" autocomplete="off">
              <input id="fs-kbd-input" type="text" data-i18n-placeholder="mirror.typePlaceholder" placeholder="${esc(t('mirror.typePlaceholder'))}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
              <button type="submit" class="btn-primary btn-compact" data-i18n="mirror.sendText">${esc(t('mirror.sendText'))}</button>
              <button id="btn-fs-kbd-hide" type="button" class="btn-secondary btn-compact" data-i18n="mirror.hideKeyboard">${esc(t('mirror.hideKeyboard'))}</button>
            </form>
          </div>
          <div id="fs-picker-panel" class="picker-panel mirror-picker-panel" hidden>
            <div class="picker-panel-section">
              <div class="small muted picker-panel-label" data-i18n="picker.previewLabel">${esc(t('picker.previewLabel'))}</div>
              <div id="fs-picker-preview" class="picker-preview-text"></div>
            </div>
            <div class="picker-panel-section">
              <div class="picker-selector-meta">
                <span class="small muted picker-panel-label" data-i18n="picker.selectorLabel">${esc(t('picker.selectorLabel'))}</span>
                <span id="fs-picker-matches" class="small muted picker-match-count"></span>
              </div>
              <div class="picker-selector-row"><code id="fs-picker-selector"></code></div>
            </div>
            <p id="fs-picker-error" class="picker-error small" hidden></p>
            <div class="picker-panel-actions">
              <button id="btn-fs-picker-save" type="button" class="btn-primary btn-compact" data-i18n="picker.save">${esc(t('picker.save'))}</button>
              <button id="btn-fs-picker-retry" type="button" class="btn-secondary btn-compact" data-i18n="picker.retry">${esc(t('picker.retry'))}</button>
              <button id="btn-fs-picker-panel-cancel" type="button" class="btn-secondary btn-compact" data-i18n="action.cancel">${esc(t('action.cancel'))}</button>
            </div>
          </div>
          <div class="mirror-controls">
            <button id="btn-fs-pick-answer" type="button" class="btn-compact btn-picker-primary" data-i18n="picker.pickAnswer">${esc(t('picker.pickAnswer'))}</button>
            <button id="btn-fs-pick-input" type="button" class="btn-compact btn-picker-secondary" data-i18n="picker.pickInput">${esc(t('picker.pickInput'))}</button>
            <div class="mirror-zoom-group" role="group">
              <button id="btn-fs-zoom-out" type="button" class="btn-secondary btn-compact mirror-zoom-btn" data-i18n-aria="mirror.zoomOut" data-i18n-title="mirror.zoomOut" aria-label="${esc(t('mirror.zoomOut'))}" title="${esc(t('mirror.zoomOut'))}" disabled>&minus;</button>
              <button id="btn-fs-zoom-reset" type="button" class="btn-secondary btn-compact mirror-zoom-level" data-i18n-aria="mirror.zoomReset" data-i18n-title="mirror.zoomReset" aria-label="${esc(t('mirror.zoomReset'))}" title="${esc(t('mirror.zoomReset'))}">${esc(formatMirrorZoomPercent(1))}</button>
              <button id="btn-fs-zoom-in" type="button" class="btn-secondary btn-compact mirror-zoom-btn" data-i18n-aria="mirror.zoomIn" data-i18n-title="mirror.zoomIn" aria-label="${esc(t('mirror.zoomIn'))}" title="${esc(t('mirror.zoomIn'))}">+</button>
            </div>
            <button id="btn-fs-scroll-up" type="button" class="btn-secondary btn-compact" data-i18n="mirror.scrollUp">${esc(t('mirror.scrollUp'))}</button>
            <button id="btn-fs-scroll-down" type="button" class="btn-secondary btn-compact" data-i18n="mirror.scrollDown">${esc(t('mirror.scrollDown'))}</button>
            <button id="btn-fs-keyboard" type="button" class="btn-secondary btn-compact" data-i18n="mirror.keyboard">${esc(t('mirror.keyboard'))}</button>
            <button id="btn-fs-enter" type="button" class="btn-secondary btn-compact" data-i18n="mirror.enter">${esc(t('mirror.enter'))}</button>
            <button id="btn-fs-backspace" type="button" class="btn-secondary btn-compact" data-i18n="mirror.backspace">${esc(t('mirror.backspace'))}</button>
          </div>
        </div>

        <section class="card auth-card" id="auth-card" hidden>
          <h2 data-i18n="section.authRequired">${esc(t('section.authRequired'))}</h2>
          <p id="auth-kind" class="muted"></p>
          <div class="preview-wrap">
            <img id="auth-img" data-i18n-alt="auth.previewAlt" alt="${esc(t('auth.previewAlt'))}" hidden />
          </div>
          <form id="auth-form" autocomplete="off"></form>
          <div class="btn-row">
            <button id="btn-auth-refresh" type="button" class="btn-secondary" data-i18n="auth.refreshScreenshot">${esc(t('auth.refreshScreenshot'))}</button>
            <button id="btn-auth-done" type="button" class="btn-secondary" data-i18n="action.done">${esc(t('action.done'))}</button>
          </div>
        </section>

        <section class="card">
          <h2 data-i18n="section.bridgePairing">${esc(t('section.bridgePairing'))}</h2>
          <div class="btn-row">
            <button id="btn-scan-camera" type="button" class="btn-primary" data-i18n="pairing.scanQr">${esc(t('pairing.scanQr'))}</button>
            <button id="btn-scan-album" type="button" class="btn-secondary" data-i18n="pairing.pickQrImage">${esc(t('pairing.pickQrImage'))}</button>
            <label class="btn-secondary file-label">
              <span data-i18n="pairing.pickFile">${esc(t('pairing.pickFile'))}</span>
              <input id="input-qr-file" type="file" accept="image/*" hidden />
            </label>
          </div>
          <form id="pair-form" class="stack" autocomplete="off">
            <label>
              <span data-i18n="pairing.urlLabel">${esc(t('pairing.urlLabel'))}</span>
              <input id="pair-url" type="text" data-i18n-placeholder="pairing.urlPlaceholder" placeholder="${esc(t('pairing.urlPlaceholder'))}" value="${esc(this.cfg.bridgeUrl)}" />
            </label>
            <label>
              <span data-i18n="pairing.tokenLabel">${esc(t('pairing.tokenLabel'))}</span>
              <input id="pair-token" type="password" data-i18n-placeholder="pairing.tokenPlaceholder" placeholder="${esc(t('pairing.tokenPlaceholder'))}" value="${esc(this.cfg.token)}" autocomplete="off" />
            </label>
            <label class="checkbox-row">
              <input id="pair-remember" type="checkbox" ${this.cfg.rememberToken ? 'checked' : ''} />
              <span data-i18n="pairing.rememberToken">${esc(t('pairing.rememberToken'))}</span>
            </label>
            <button type="submit" class="btn-primary" data-i18n="pairing.connect">${esc(t('pairing.connect'))}</button>
          </form>
        </section>

        <section class="card">
          <h2 data-i18n="section.navigateBookmarks">${esc(t('section.navigateBookmarks'))}</h2>
          <form id="nav-form" class="inline-form">
            <input id="nav-url" type="text" placeholder="https://example.com" />
            <button type="submit" class="btn-primary" data-i18n="nav.go">${esc(t('nav.go'))}</button>
          </form>
          <div id="bookmarks-list" class="bookmark-list"></div>
          <details class="details" id="bm-editor">
            <summary id="bm-editor-summary">${esc(t('bookmarks.editorSummary'))}</summary>
            <form id="bm-add-form" class="stack">
              <input id="bm-name" type="text" data-i18n-placeholder="bookmarks.namePlaceholder" placeholder="${esc(t('bookmarks.namePlaceholder'))}" />
              <input id="bm-url" type="text" data-i18n-placeholder="bookmarks.urlPlaceholder" placeholder="${esc(t('bookmarks.urlPlaceholder'))}" />
              <div class="btn-row">
                <button id="bm-save-btn" type="submit" class="btn-secondary">${esc(t('bookmarks.addButton'))}</button>
                <button id="bm-cancel-btn" type="button" class="btn-small" data-i18n="action.cancel" hidden>${esc(t('action.cancel'))}</button>
              </div>
            </form>
          </details>
        </section>

        <section class="card">
          <h2 data-i18n="section.siteProfile">${esc(t('section.siteProfile'))}</h2>
          <select id="profile-select"></select>
        </section>

        <section class="card">
          <h2 data-i18n="section.typedPrompt">${esc(t('section.typedPrompt'))}</h2>
          <form id="prompt-form" class="stack">
            <textarea id="prompt-input" rows="2" data-i18n-placeholder="prompt.inputPlaceholder" placeholder="${esc(t('prompt.inputPlaceholder'))}"></textarea>
            <button type="submit" class="btn-primary" data-i18n="prompt.sendButton">${esc(t('prompt.sendButton'))}</button>
          </form>
        </section>

        <section class="card reply-card" id="reply-card">
          <div class="row-between">
            <h2 data-i18n="section.replyHudPreview">${esc(t('section.replyHudPreview'))}</h2>
            <span id="reply-state-badge" class="badge badge-idle">${esc(t('reply.status.ready'))}</span>
          </div>
          <p id="reply-status-detail" class="small muted reply-status-detail"></p>
          <p id="reply-meta" class="small muted reply-meta" hidden></p>

          <div class="reply-section">
            <div class="reply-section-label" data-i18n="reply.label.prompt">${esc(t('reply.label.prompt'))}</div>
            <div id="reply-prompt" class="reply-prompt-box muted"></div>
            <div id="confirm-prompt-bar" class="confirm-prompt-bar" hidden>
              <span class="small confirm-prompt-title" data-i18n="confirm.webTitle">${esc(t('confirm.webTitle'))}</span>
              <div class="confirm-prompt-actions">
                <button id="btn-confirm-send-yes" type="button" class="btn-primary btn-compact" data-i18n="hud.confirm.yes">${esc(t('hud.confirm.yes'))}</button>
                <button id="btn-confirm-send-no" type="button" class="btn-secondary btn-compact" data-i18n="hud.confirm.no">${esc(t('hud.confirm.no'))}</button>
              </div>
            </div>
          </div>

          <div class="reply-section">
            <div class="row-between reply-section-bar">
              <span class="reply-section-label" data-i18n="reply.label.fullReply">${esc(t('reply.label.fullReply'))}</span>
              <div class="reply-copy-wrap">
                <span id="reply-copy-feedback" class="small muted" role="status" aria-live="polite"></span>
                <button id="btn-copy-reply" type="button" class="btn-small" data-i18n="action.copy" disabled>${esc(t('action.copy'))}</button>
              </div>
            </div>
            <pre id="prompt-reply" class="reply-box reply-full-box" tabindex="0"></pre>
          </div>

          <div class="reply-section hud-preview-section">
            <div class="row-between reply-section-bar">
              <span class="reply-section-label" data-i18n="reply.label.hudPreview">${esc(t('reply.label.hudPreview'))}</span>
              <div class="hud-pager">
                <button id="btn-hud-prev" type="button" class="btn-small" data-i18n="reply.hudPreview.prev" disabled>${esc(t('reply.hudPreview.prev'))}</button>
                <span id="hud-page-label" class="small hud-page-label">${esc(t('reply.hudPreview.pageIndicator', { current: 0, total: 0 }))}</span>
                <button id="btn-hud-next" type="button" class="btn-small" data-i18n="reply.hudPreview.next" disabled>${esc(t('reply.hudPreview.next'))}</button>
              </div>
            </div>
            <pre id="hud-preview-box" class="hud-preview-box"></pre>
          </div>
        </section>

        <section class="card">
          <h2 data-i18n="section.settings">${esc(t('section.settings'))}</h2>
          <div class="stack">
            <label>
              <span data-i18n="settings.promptMode.label">${esc(t('settings.promptMode.label'))}</span>
              <select id="set-mode">
                <option value="concise" data-i18n="settings.promptMode.concise">${esc(t('settings.promptMode.concise'))}</option>
                <option value="detailed" data-i18n="settings.promptMode.detailed">${esc(t('settings.promptMode.detailed'))}</option>
              </select>
            </label>
            <label>
              <span data-i18n="settings.conciseSuffix.label">${esc(t('settings.conciseSuffix.label'))}</span>
              <input id="set-suffix" type="text" value="${esc(this.conciseSuffixState.value)}" />
            </label>
            <label>
              <span data-i18n="settings.whisperLang.label">${esc(t('settings.whisperLang.label'))}</span>
              <select id="set-lang">
                <option value="auto">auto</option>
                <option value="ko">ko</option>
                <option value="en">en</option>
                <option value="ja">ja</option>
                <option value="de">de</option>
              </select>
            </label>
            <label>
              <span data-i18n="settings.audioUploadFormat.label">${esc(t('settings.audioUploadFormat.label'))}</span>
              <select id="set-audio-upload-format">
                <option value="auto" data-i18n="settings.audioUploadFormat.auto" ${this.cfg.audioUploadFormat === 'auto' ? 'selected' : ''}>${esc(t('settings.audioUploadFormat.auto'))}</option>
                <option value="wav" data-i18n="settings.audioUploadFormat.wav" ${this.cfg.audioUploadFormat === 'wav' ? 'selected' : ''}>${esc(t('settings.audioUploadFormat.wav'))}</option>
              </select>
            </label>
            <label>
              <span data-i18n="settings.historyLimit.label">${esc(t('settings.historyLimit.label'))}</span>
              <select id="set-history-limit">
                <option value="10">10</option>
                <option value="20" selected>${esc(t('settings.optionDefault', { value: 20 }))}</option>
                <option value="50">50</option>
              </select>
            </label>
            <label>
              <span data-i18n="settings.historyScope.label">${esc(t('settings.historyScope.label'))}</span>
              <select id="set-history-scope">
                <option value="all" data-i18n="settings.historyScope.all">${esc(t('settings.historyScope.all'))}</option>
                <option value="site" data-i18n="settings.historyScope.site">${esc(t('settings.historyScope.site'))}</option>
              </select>
            </label>
            <label>
              <span data-i18n="settings.keepAliveInterval.label">${esc(t('settings.keepAliveInterval.label'))}</span>
              <select id="set-keepalive-interval">
                <option value="0" data-i18n="settings.keepAliveInterval.off">${esc(t('settings.keepAliveInterval.off'))}</option>
                <option value="1">1</option>
                <option value="5">5</option>
                <option value="10">10</option>
                <option value="15">15</option>
                <option value="30">30</option>
                <option value="60" selected>${esc(t('settings.optionDefault', { value: 60 }))}</option>
                <option value="240">240</option>
                <option value="720">720</option>
              </select>
            </label>
            <label class="checkbox-row">
              <input id="set-keep-site-connected" type="checkbox" ${this.keepSiteConnected ? 'checked' : ''} />
              <span data-i18n="settings.keepSiteConnected.label">${esc(t('settings.keepSiteConnected.label'))}</span>
            </label>
            <label class="checkbox-row">
              <input id="set-keepalive-reload" type="checkbox" />
              <span data-i18n="settings.keepAliveReload.label">${esc(t('settings.keepAliveReload.label'))}</span>
            </label>
            <label id="set-keepalive-reload-hours-wrap" hidden>
              <span data-i18n="settings.keepAliveReloadHours.label">${esc(t('settings.keepAliveReloadHours.label'))}</span>
              <input id="set-keepalive-reload-hours" type="number" min="1" max="24" step="1" value="1" />
            </label>
            <label class="checkbox-row">
              <input id="set-confirm-before-send" type="checkbox" ${this.cfg.confirmBeforeSend ? 'checked' : ''} />
              <span data-i18n="settings.confirmBeforeSend.label">${esc(t('settings.confirmBeforeSend.label'))}</span>
            </label>
            <label id="set-confirm-auto-seconds-wrap" class="confirm-auto-seconds-row">
              <span data-i18n="settings.confirmAutoSeconds.label">${esc(t('settings.confirmAutoSeconds.label'))}</span>
              <input id="set-confirm-auto-seconds" type="number" min="0" max="30" step="1" value="${this.cfg.confirmAutoSeconds}" ${this.cfg.confirmBeforeSend ? '' : 'disabled'} />
            </label>
            <div class="quiet-voice-block">
              <label class="checkbox-row">
                <input id="set-quiet-voice-boost" type="checkbox" ${this.cfg.quietVoiceBoost ? 'checked' : ''} />
                <span data-i18n="settings.quietVoiceBoost.label">${esc(t('settings.quietVoiceBoost.label'))}</span>
              </label>
              <p class="small muted quiet-voice-hint" data-i18n="settings.quietVoiceBoost.hint">${esc(t('settings.quietVoiceBoost.hint'))}</p>
              <p class="small quiet-voice-warning" data-i18n="settings.quietVoiceBoost.warning">${esc(t('settings.quietVoiceBoost.warning'))}</p>
              <label class="quiet-voice-stt">
                <span data-i18n="settings.quietVoiceStt.label">${esc(t('settings.quietVoiceStt.label'))}</span>
                <select id="set-quiet-voice-stt">
                  <option value="elevenlabs" ${this.cfg.quietVoiceStt === 'elevenlabs' ? 'selected' : ''}>ElevenLabs Scribe</option>
                  <option value="clova" ${this.cfg.quietVoiceStt === 'clova' ? 'selected' : ''}>Naver CLOVA Speech</option>
                  <option value="gemini" ${this.cfg.quietVoiceStt === 'gemini' ? 'selected' : ''}>Google Gemini</option>
                  <option value="openai" ${this.cfg.quietVoiceStt === 'openai' ? 'selected' : ''}>OpenAI</option>
                  <option value="groq" ${this.cfg.quietVoiceStt === 'groq' ? 'selected' : ''}>Groq Whisper</option>
                  <option value="local" data-i18n="settings.stt.providerLocal" ${this.cfg.quietVoiceStt === 'local' ? 'selected' : ''}>${esc(t('settings.stt.providerLocal'))}</option>
                  <option value="default" data-i18n="settings.quietVoiceStt.sameAsDefault" ${this.cfg.quietVoiceStt === 'default' ? 'selected' : ''}>${esc(t('settings.quietVoiceStt.sameAsDefault'))}</option>
                </select>
              </label>
            </div>
            <details class="details stt-details" id="stt-settings-details">
              <summary class="stt-summary">
                <span data-i18n="settings.stt.sectionTitle">${esc(t('settings.stt.sectionTitle'))}</span>
                <span id="stt-summary-badge" class="badge badge-idle">${esc(t('settings.stt.badgeLocal'))}</span>
              </summary>
              <div class="stt-details-body stack">
                <label>
                  <span data-i18n="settings.stt.providerLabel">${esc(t('settings.stt.providerLabel'))}</span>
                  <select id="set-stt-provider">
                    <option value="local" data-i18n="settings.stt.providerLocal">${esc(t('settings.stt.providerLocal'))}</option>
                    <option value="gemini">Google Gemini</option>
                    <option value="openai">OpenAI</option>
                    <option value="groq">Groq Whisper</option>
                    <option value="elevenlabs">ElevenLabs Scribe</option>
                    <option value="clova">Naver CLOVA Speech</option>
                  </select>
                </label>

                <div id="stt-local-info" class="small muted" data-i18n="settings.stt.localInfo">
                  ${esc(t('settings.stt.localInfo'))}
                </div>

                <div id="stt-gemini-section" class="stack" hidden>
                  <label>
                    <span data-i18n="settings.stt.geminiModelLabel">${esc(t('settings.stt.geminiModelLabel'))}</span>
                    <select id="set-gemini-model">
                      ${GEMINI_STT_MODELS.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}
                      <option value="__custom__" data-i18n="settings.stt.customModelOption">${esc(t('settings.stt.customModelOption'))}</option>
                    </select>
                  </label>
                  <label id="set-gemini-model-custom-wrap" hidden>
                    <span data-i18n="settings.stt.customGeminiModelLabel">${esc(t('settings.stt.customGeminiModelLabel'))}</span>
                    <input id="set-gemini-model-custom" type="text" placeholder="gemini-transcribe-1" autocomplete="off" />
                  </label>
                  <div class="stack stt-key-block">
                    <div class="stt-key-header">
                      <label for="set-gemini-key" class="stt-key-label" data-i18n="settings.stt.geminiApiKeyLabel">${esc(t('settings.stt.geminiApiKeyLabel'))}</label>
                      <div class="stt-key-actions">
                        <span id="gemini-key-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                        <button id="btn-clear-gemini-key" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                      </div>
                    </div>
                    <input id="set-gemini-key" type="password" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" />
                  </div>
                </div>

                <div id="stt-openai-section" class="stack" hidden>
                  <label>
                    <span data-i18n="settings.stt.openaiModelLabel">${esc(t('settings.stt.openaiModelLabel'))}</span>
                    <select id="set-openai-model">
                      ${OPENAI_STT_MODELS.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}
                      <option value="__custom__" data-i18n="settings.stt.customModelOption">${esc(t('settings.stt.customModelOption'))}</option>
                    </select>
                  </label>
                  <label id="set-openai-model-custom-wrap" hidden>
                    <span data-i18n="settings.stt.customOpenaiModelLabel">${esc(t('settings.stt.customOpenaiModelLabel'))}</span>
                    <input id="set-openai-model-custom" type="text" placeholder="gpt-transcribe" autocomplete="off" />
                  </label>
                  <div class="stack stt-key-block">
                    <div class="stt-key-header">
                      <label for="set-openai-key" class="stt-key-label" data-i18n="settings.stt.openaiApiKeyLabel">${esc(t('settings.stt.openaiApiKeyLabel'))}</label>
                      <div class="stt-key-actions">
                        <span id="openai-key-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                        <button id="btn-clear-openai-key" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                      </div>
                    </div>
                    <input id="set-openai-key" type="password" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" />
                  </div>
                </div>

                <div id="stt-groq-section" class="stack" hidden>
                  <label>
                    <span data-i18n="settings.stt.groqModelLabel">${esc(t('settings.stt.groqModelLabel'))}</span>
                    <select id="set-groq-model">
                      ${GROQ_STT_MODELS.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}
                      <option value="__custom__" data-i18n="settings.stt.customModelOption">${esc(t('settings.stt.customModelOption'))}</option>
                    </select>
                  </label>
                  <label id="set-groq-model-custom-wrap" hidden>
                    <span data-i18n="settings.stt.customGroqModelLabel">${esc(t('settings.stt.customGroqModelLabel'))}</span>
                    <input id="set-groq-model-custom" type="text" placeholder="whisper-large-v3-turbo" autocomplete="off" />
                  </label>
                  <div class="stack stt-key-block">
                    <div class="stt-key-header">
                      <label for="set-groq-key" class="stt-key-label" data-i18n="settings.stt.groqApiKeyLabel">${esc(t('settings.stt.groqApiKeyLabel'))}</label>
                      <div class="stt-key-actions">
                        <span id="groq-key-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                        <button id="btn-clear-groq-key" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                      </div>
                    </div>
                    <input id="set-groq-key" type="password" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" />
                  </div>
                </div>

                <div id="stt-elevenlabs-section" class="stack" hidden>
                  <label>
                    <span data-i18n="settings.stt.elevenlabsModelLabel">${esc(t('settings.stt.elevenlabsModelLabel'))}</span>
                    <select id="set-elevenlabs-model">
                      ${ELEVENLABS_STT_MODELS.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}
                      <option value="__custom__" data-i18n="settings.stt.customModelOption">${esc(t('settings.stt.customModelOption'))}</option>
                    </select>
                  </label>
                  <label id="set-elevenlabs-model-custom-wrap" hidden>
                    <span data-i18n="settings.stt.customElevenlabsModelLabel">${esc(t('settings.stt.customElevenlabsModelLabel'))}</span>
                    <input id="set-elevenlabs-model-custom" type="text" placeholder="scribe_v3" autocomplete="off" />
                  </label>
                  <div class="stack stt-key-block">
                    <div class="stt-key-header">
                      <label for="set-elevenlabs-key" class="stt-key-label" data-i18n="settings.stt.elevenlabsApiKeyLabel">${esc(t('settings.stt.elevenlabsApiKeyLabel'))}</label>
                      <div class="stt-key-actions">
                        <span id="elevenlabs-key-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                        <button id="btn-clear-elevenlabs-key" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                      </div>
                    </div>
                    <input id="set-elevenlabs-key" type="password" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" />
                  </div>
                </div>

                <div id="stt-clova-section" class="stack" hidden>
                  <div class="stack stt-key-block">
                    <div class="stt-key-header">
                      <label for="set-clova-speech-secret-key" class="stt-key-label" data-i18n="settings.stt.clovaSpeechSecretKeyLabel">${esc(t('settings.stt.clovaSpeechSecretKeyLabel'))}</label>
                      <div class="stt-key-actions">
                        <span id="clova-speech-secret-key-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                        <button id="btn-clear-clova-speech-secret-key" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                      </div>
                    </div>
                    <input id="set-clova-speech-secret-key" type="password" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" />
                  </div>
                  <label>
                    <span data-i18n="settings.stt.clovaInvokeUrlLabel">${esc(t('settings.stt.clovaInvokeUrlLabel'))}</span>
                    <input id="set-clova-invoke-url" type="text" placeholder="${esc(DEFAULT_CLOVA_SPEECH_INVOKE_URL)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
                  </label>
                  <label>
                    <span data-i18n="settings.stt.clovaBoostingsLabel">${esc(t('settings.stt.clovaBoostingsLabel'))}</span>
                    <input id="set-clova-boostings" type="text" data-i18n-placeholder="settings.stt.clovaBoostingsPlaceholder" placeholder="${esc(t('settings.stt.clovaBoostingsPlaceholder'))}" autocomplete="off" />
                    <span class="small muted" data-i18n="settings.stt.clovaBoostingsHint">${esc(t('settings.stt.clovaBoostingsHint'))}</span>
                  </label>
                  <details class="details stt-legacy-details" id="stt-clova-legacy-details">
                    <summary data-i18n="settings.stt.clovaLegacyCsrSummary">${esc(t('settings.stt.clovaLegacyCsrSummary'))}</summary>
                    <div class="stack">
                      <div class="stack stt-key-block">
                        <div class="stt-key-header">
                          <label for="set-clova-client-id" class="stt-key-label" data-i18n="settings.stt.clovaClientIdLabel">${esc(t('settings.stt.clovaClientIdLabel'))}</label>
                          <div class="stt-key-actions">
                            <span id="clova-client-id-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                            <button id="btn-clear-clova-client-id" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                          </div>
                        </div>
                        <input id="set-clova-client-id" type="text" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
                      </div>
                      <div class="stack stt-key-block">
                        <div class="stt-key-header">
                          <label for="set-clova-client-secret" class="stt-key-label" data-i18n="settings.stt.clovaClientSecretLabel">${esc(t('settings.stt.clovaClientSecretLabel'))}</label>
                          <div class="stt-key-actions">
                            <span id="clova-client-secret-badge" class="badge badge-off">${esc(t('settings.stt.keyNotSet'))}</span>
                            <button id="btn-clear-clova-client-secret" type="button" class="btn-small" data-i18n="settings.stt.clearKey" disabled>${esc(t('settings.stt.clearKey'))}</button>
                          </div>
                        </div>
                        <input id="set-clova-client-secret" type="password" data-i18n-placeholder="settings.stt.apiKeyPlaceholder" placeholder="${esc(t('settings.stt.apiKeyPlaceholder'))}" autocomplete="off" />
                      </div>
                    </div>
                  </details>
                </div>

                <label class="checkbox-row">
                  <input id="set-show-stt-time" type="checkbox" />
                  <span data-i18n="settings.stt.showTimeLabel">${esc(t('settings.stt.showTimeLabel'))}</span>
                </label>
              </div>
            </details>
            <button id="btn-save-settings" type="button" class="btn-secondary" data-i18n="settings.saveButton">${esc(t('settings.saveButton'))}</button>
          </div>
        </section>

        <section class="card">
          <div class="row-between">
            <h2 data-i18n="section.recentHistory">${esc(t('section.recentHistory'))}</h2>
            <div class="history-header-actions">
              <button id="btn-clear-history" type="button" class="btn-small btn-danger-subtle" data-i18n="history.clearAll">${esc(t('history.clearAll'))}</button>
              <button id="btn-refresh-history" type="button" class="btn-small" data-i18n="action.refresh">${esc(t('action.refresh'))}</button>
            </div>
          </div>
          <div class="row-between history-subbar">
            <p id="history-site-label" class="small muted" hidden></p>
            <span id="history-notice" class="small muted" role="status" aria-live="polite"></span>
          </div>
          <div id="history-clear-confirm" class="history-clear-confirm" hidden>
            <span id="history-clear-confirm-text" class="small"></span>
            <div class="history-header-actions">
              <button id="btn-clear-history-yes" type="button" class="btn-small btn-danger" data-i18n="history.confirmDelete">${esc(t('history.confirmDelete'))}</button>
              <button id="btn-clear-history-no" type="button" class="btn-small" data-i18n="action.cancel">${esc(t('action.cancel'))}</button>
            </div>
          </div>
          <div id="history-list" class="history-list"></div>
        </section>

        <div id="history-delete-dialog" class="history-delete-dialog" role="dialog" aria-modal="true" aria-labelledby="history-delete-dialog-title" hidden>
          <div class="history-delete-dialog-card">
            <h3 id="history-delete-dialog-title" data-i18n="history.deleteConfirmTitle">${esc(t('history.deleteConfirmTitle'))}</h3>
            <p id="history-delete-dialog-prompt" class="small" data-i18n="history.deleteConfirmPrompt">${esc(t('history.deleteConfirmPrompt'))}</p>
            <div id="history-delete-dialog-preview" class="history-delete-dialog-preview"></div>
            <div class="history-delete-dialog-actions">
              <button id="btn-delete-history-no" type="button" class="btn-small" data-i18n="action.cancel">${esc(t('action.cancel'))}</button>
              <button id="btn-delete-history-yes" type="button" class="btn-small btn-danger" data-i18n="history.confirmDelete">${esc(t('history.confirmDelete'))}</button>
            </div>
          </div>
        </div>
      </main>
    `;

    this.bindEvents();
    this.syncControls();
    this.renderReplyCard();

    if (this.cfg.bridgeUrl && this.cfg.token) {
      this.api.configure(this.cfg.bridgeUrl, this.cfg.token);
      void this.connectAndSync();
    }
  }

  applyLocale(): void {
    applyI18nToDom(this.root);
    if (!this.hasLiveStatusMessage) {
      const node = this.root.querySelector('#status-msg');
      if (node) node.textContent = t('status.notPaired');
    }
    this.whisperLabel = this.lastWhisperStatus
      ? this.formatWhisperStatusText(this.lastWhisperStatus)
      : t('status.whisperUnknown');

    const histDefault = this.root.querySelector<HTMLOptionElement>('#set-history-limit option[value="20"]');
    if (histDefault) histDefault.textContent = t('settings.optionDefault', { value: 20 });
    const kaDefault = this.root.querySelector<HTMLOptionElement>('#set-keepalive-interval option[value="60"]');
    if (kaDefault) kaDefault.textContent = t('settings.optionDefault', { value: 60 });
    const histCustom = this.root.querySelector<HTMLOptionElement>(
      '#set-history-limit option[data-custom-history-limit="1"]',
    );
    if (histCustom) histCustom.textContent = t('settings.optionCustom', { value: histCustom.value });
    const kaCustom = this.root.querySelector<HTMLOptionElement>(
      '#set-keepalive-interval option[data-custom-keepalive="1"]',
    );
    if (kaCustom) kaCustom.textContent = t('settings.optionCustom', { value: kaCustom.value });

    const saveBtn = this.root.querySelector<HTMLButtonElement>('#bm-save-btn');
    const summaryEl = this.root.querySelector<HTMLElement>('#bm-editor-summary');
    const editingBm =
      this.editingBookmarkIndex !== null ? this.bookmarks[this.editingBookmarkIndex] : undefined;
    if (editingBm) {
      if (saveBtn) saveBtn.textContent = t('bookmarks.saveButton');
      if (summaryEl) summaryEl.textContent = t('bookmarks.editingSummary', { name: editingBm.name });
    } else {
      if (saveBtn) saveBtn.textContent = t('bookmarks.addButton');
      if (summaryEl) summaryEl.textContent = t('bookmarks.editorSummary');
    }

    if (this.authState?.required) {
      const authKindEl = this.root.querySelector<HTMLElement>('#auth-kind');
      if (authKindEl) {
        authKindEl.textContent =
          this.authState.kind === 'captcha'
            ? t('auth.captchaNotice')
            : t('auth.detectedNotice', { kind: this.formatAuthKind(this.authState.kind) });
      }
      const authSubmitBtn = this.root.querySelector<HTMLButtonElement>('#auth-form button[type="submit"]');
      if (authSubmitBtn) authSubmitBtn.textContent = t('auth.submitOnce');
    }

    if (this.conciseSuffixState.usingDefault) {
      this.conciseSuffixState = updateConciseSuffixForLanguage(this.conciseSuffixState, this.cfg.whisperLang);
      this.syncConciseSuffixControl({ preserveFocused: true });
    }
    if (this.pendingConfirmationTranscript !== null) {
      this.replyState = {
        ...this.replyState,
        statusLabel: t('confirm.statusBadge'),
        statusDetail: t('confirm.webTitle'),
      };
    }
    this.syncControls();
    this.syncSttKeyBadges();
    this.renderProfiles();
    this.renderBookmarks();
    this.renderSessionTabs();
    this.renderPickerUi();
    this.renderHistorySiteLabel();
    this.renderReplyCard();
    this.renderedHistorySig = '';
    this.renderHistoryList();
  }

  private syncConciseSuffixControl(opts?: { preserveFocused?: boolean }): void {
    const input = this.root.querySelector<HTMLInputElement>('#set-suffix');
    if (!input) return;
    if (opts?.preserveFocused && document.activeElement === input) return;
    if (input.value !== this.conciseSuffixState.value) {
      input.value = this.conciseSuffixState.value;
    }
  }

  private applyWhisperLangControl(lang: string, opts?: { preserveFocused?: boolean }): void {
    const sel = this.root.querySelector<HTMLSelectElement>('#set-lang');
    if (!sel) return;
    if (opts?.preserveFocused && document.activeElement === sel) return;
    const normalized = lang.trim() || 'auto';
    const existingCustom = sel.querySelector<HTMLOptionElement>('option[data-custom-whisper-lang="1"]');
    const hasOption = Array.from(sel.options).some(
      (opt) => opt.value === normalized && opt.dataset.customWhisperLang !== '1',
    );
    if (hasOption) {
      existingCustom?.remove();
    } else {
      const opt = existingCustom ?? document.createElement('option');
      opt.value = normalized;
      opt.textContent = normalized;
      opt.dataset.customWhisperLang = '1';
      if (!existingCustom) sel.appendChild(opt);
    }
    sel.value = normalized;
  }

  private el<T extends HTMLElement>(id: string): T {
    return this.root.querySelector(`#${id}`) as T;
  }

  private setStatusMessage(msg: string): void {
    this.hasLiveStatusMessage = true;
    this.lastMessage = msg;
    const node = this.root.querySelector('#status-msg');
    if (node) node.textContent = msg;
  }

  private syncControls(): void {
    const modeSel = this.root.querySelector<HTMLSelectElement>('#set-mode');
    if (modeSel && !this.promptModeSync.isDirty()) modeSel.value = this.cfg.promptMode;
    this.applyWhisperLangControl(this.cfg.whisperLang, { preserveFocused: true });
    const audioFmtSel = this.root.querySelector<HTMLSelectElement>('#set-audio-upload-format');
    if (audioFmtSel && document.activeElement !== audioFmtSel) {
      audioFmtSel.value = this.cfg.audioUploadFormat;
    }
    this.applyHistoryLimitControl(this.cfg.historyLimit);
    const scopeSel = this.root.querySelector<HTMLSelectElement>('#set-history-scope');
    if (scopeSel && document.activeElement !== scopeSel) {
      scopeSel.value = this.cfg.historyScope;
    }
    const confirmBeforeSendCb = this.root.querySelector<HTMLInputElement>('#set-confirm-before-send');
    if (confirmBeforeSendCb && document.activeElement !== confirmBeforeSendCb) {
      confirmBeforeSendCb.checked = this.cfg.confirmBeforeSend;
    }
    const confirmAutoInput = this.root.querySelector<HTMLInputElement>('#set-confirm-auto-seconds');
    if (confirmAutoInput) {
      if (document.activeElement !== confirmAutoInput) {
        confirmAutoInput.value = String(this.cfg.confirmAutoSeconds);
      }
      confirmAutoInput.disabled = !this.cfg.confirmBeforeSend;
    }
    const quietVoiceCb = this.root.querySelector<HTMLInputElement>('#set-quiet-voice-boost');
    if (quietVoiceCb && document.activeElement !== quietVoiceCb) {
      quietVoiceCb.checked = this.cfg.quietVoiceBoost;
    }
    const quietVoiceSttSel = this.root.querySelector<HTMLSelectElement>('#set-quiet-voice-stt');
    if (quietVoiceSttSel && document.activeElement !== quietVoiceSttSel) {
      quietVoiceSttSel.value = this.cfg.quietVoiceStt;
    }
    const badge = this.root.querySelector('#conn-badge');
    if (badge) {
      badge.textContent = this.connected ? t('status.badge.connected') : t('status.badge.offline');
      badge.className = `badge ${this.connected ? 'badge-on' : 'badge-off'}`;
    }
    const tab = this.root.querySelector('#status-tab');
    if (tab) {
      const fallbackLabel =
        resolveDisplaySiteLabel({
          siteLabel: this.siteLabel,
          url: this.bridgeUrlLabel,
          bookmarks: this.bookmarks,
        }) || t('status.untitledTab');
      tab.textContent = this.bridgeUrlLabel
        ? `${this.bridgeTitleLabel || fallbackLabel} — ${this.bridgeUrlLabel}`
        : '';
    }
    const wh = this.root.querySelector('#status-whisper');
    if (wh) wh.textContent = this.connected ? this.whisperLabel || t('status.whisperUnknown') : '';
    this.syncSttTimeChip();
    this.syncSttSummaryBadge();
    this.renderPickerUi();
  }

  private syncSttTimeChip(): void {
    const chip = this.root.querySelector<HTMLElement>('#status-stt-time');
    if (!chip) return;
    const text = formatWebViewSttTiming(this.showSttTime, this.lastSttDurationMs, this.lastSttProvider ?? this.sttProvider);
    if (chip.textContent !== text) chip.textContent = text;
    chip.hidden = !text;
  }

  private getSelectedSttProviderFromUi(): SttProvider {
    const sel = this.root.querySelector<HTMLSelectElement>('#set-stt-provider');
    const val = sel?.value;
    if (val === 'gemini' || val === 'openai' || val === 'groq' || val === 'elevenlabs' || val === 'clova' || val === 'local') return val;
    return this.sttProvider;
  }

  private getSelectedModelFromUi(
    selectId: string,
    customInputId: string,
    fallback: string,
  ): string {
    const sel = this.root.querySelector<HTMLSelectElement>(`#${selectId}`);
    const customInput = this.root.querySelector<HTMLInputElement>(`#${customInputId}`);
    if (sel?.value === '__custom__') {
      return customInput?.value.trim() || fallback;
    }
    return sel?.value.trim() || fallback;
  }

  private syncSttProviderVisibility(): void {
    const provider = this.getSelectedSttProviderFromUi();
    const localInfo = this.root.querySelector<HTMLElement>('#stt-local-info');
    const geminiSec = this.root.querySelector<HTMLElement>('#stt-gemini-section');
    const openaiSec = this.root.querySelector<HTMLElement>('#stt-openai-section');
    const groqSec = this.root.querySelector<HTMLElement>('#stt-groq-section');
    const elevenlabsSec = this.root.querySelector<HTMLElement>('#stt-elevenlabs-section');
    const clovaSec = this.root.querySelector<HTMLElement>('#stt-clova-section');
    if (localInfo) localInfo.hidden = provider !== 'local';
    if (geminiSec) geminiSec.hidden = provider !== 'gemini';
    if (openaiSec) openaiSec.hidden = provider !== 'openai';
    if (groqSec) groqSec.hidden = provider !== 'groq';
    if (elevenlabsSec) elevenlabsSec.hidden = provider !== 'elevenlabs';
    if (clovaSec) clovaSec.hidden = provider !== 'clova';
    this.syncSttSummaryBadge();
  }

  private syncSttSummaryBadge(): void {
    const badge = this.root.querySelector<HTMLElement>('#stt-summary-badge');
    if (!badge) return;
    const provider = this.getSelectedSttProviderFromUi();
    let label = t('settings.stt.badgeLocal');
    if (provider === 'gemini') {
      const model = this.getSelectedModelFromUi('set-gemini-model', 'set-gemini-model-custom', this.geminiSttModel);
      label = `Gemini · ${model}`;
    } else if (provider === 'openai') {
      const model = this.getSelectedModelFromUi('set-openai-model', 'set-openai-model-custom', this.openaiSttModel);
      label = `OpenAI · ${model}`;
    } else if (provider === 'groq') {
      const model = this.getSelectedModelFromUi('set-groq-model', 'set-groq-model-custom', this.groqSttModel);
      label = `Groq · ${model}`;
    } else if (provider === 'elevenlabs') {
      const model = this.getSelectedModelFromUi(
        'set-elevenlabs-model',
        'set-elevenlabs-model-custom',
        this.elevenlabsSttModel,
      );
      label = `ElevenLabs · ${model}`;
    } else if (provider === 'clova') {
      label = 'Naver CLOVA Speech';
    }
    if (badge.textContent !== label) badge.textContent = label;
  }

  private syncSttKeyBadges(): void {
    const geminiBadge = this.root.querySelector<HTMLElement>('#gemini-key-badge');
    const geminiClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-gemini-key');
    if (geminiBadge) {
      geminiBadge.textContent = this.hasGeminiApiKey ? t('settings.stt.keySaved') : t('settings.stt.keyNotSet');
      geminiBadge.className = `badge ${this.hasGeminiApiKey ? 'badge-on' : 'badge-off'}`;
    }
    if (geminiClearBtn) geminiClearBtn.disabled = !this.hasGeminiApiKey;

    const openaiBadge = this.root.querySelector<HTMLElement>('#openai-key-badge');
    const openaiClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-openai-key');
    if (openaiBadge) {
      openaiBadge.textContent = this.hasOpenaiApiKey ? t('settings.stt.keySaved') : t('settings.stt.keyNotSet');
      openaiBadge.className = `badge ${this.hasOpenaiApiKey ? 'badge-on' : 'badge-off'}`;
    }
    if (openaiClearBtn) openaiClearBtn.disabled = !this.hasOpenaiApiKey;

    const groqBadge = this.root.querySelector<HTMLElement>('#groq-key-badge');
    const groqClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-groq-key');
    if (groqBadge) {
      groqBadge.textContent = this.hasGroqApiKey ? t('settings.stt.keySaved') : t('settings.stt.keyNotSet');
      groqBadge.className = `badge ${this.hasGroqApiKey ? 'badge-on' : 'badge-off'}`;
    }
    if (groqClearBtn) groqClearBtn.disabled = !this.hasGroqApiKey;

    const elevenlabsBadge = this.root.querySelector<HTMLElement>('#elevenlabs-key-badge');
    const elevenlabsClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-elevenlabs-key');
    if (elevenlabsBadge) {
      elevenlabsBadge.textContent = this.hasElevenlabsApiKey
        ? t('settings.stt.keySaved')
        : t('settings.stt.keyNotSet');
      elevenlabsBadge.className = `badge ${this.hasElevenlabsApiKey ? 'badge-on' : 'badge-off'}`;
    }
    if (elevenlabsClearBtn) elevenlabsClearBtn.disabled = !this.hasElevenlabsApiKey;

    const clovaSpeechSecretBadge = this.root.querySelector<HTMLElement>('#clova-speech-secret-key-badge');
    const clovaSpeechSecretClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-clova-speech-secret-key');
    if (clovaSpeechSecretBadge) {
      clovaSpeechSecretBadge.textContent = this.hasClovaSpeechSecretKey
        ? t('settings.stt.keySaved')
        : t('settings.stt.keyNotSet');
      clovaSpeechSecretBadge.className = `badge ${this.hasClovaSpeechSecretKey ? 'badge-on' : 'badge-off'}`;
    }
    if (clovaSpeechSecretClearBtn) clovaSpeechSecretClearBtn.disabled = !this.hasClovaSpeechSecretKey;

    const clovaIdBadge = this.root.querySelector<HTMLElement>('#clova-client-id-badge');
    const clovaIdClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-clova-client-id');
    if (clovaIdBadge) {
      clovaIdBadge.textContent = this.hasClovaCsrClientId
        ? t('settings.stt.keySaved')
        : t('settings.stt.keyNotSet');
      clovaIdBadge.className = `badge ${this.hasClovaCsrClientId ? 'badge-on' : 'badge-off'}`;
    }
    if (clovaIdClearBtn) clovaIdClearBtn.disabled = !this.hasClovaCsrClientId;

    const clovaSecretBadge = this.root.querySelector<HTMLElement>('#clova-client-secret-badge');
    const clovaSecretClearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-clova-client-secret');
    if (clovaSecretBadge) {
      clovaSecretBadge.textContent = this.hasClovaCsrClientSecret
        ? t('settings.stt.keySaved')
        : t('settings.stt.keyNotSet');
      clovaSecretBadge.className = `badge ${this.hasClovaCsrClientSecret ? 'badge-on' : 'badge-off'}`;
    }
    if (clovaSecretClearBtn) clovaSecretClearBtn.disabled = !this.hasClovaCsrClientSecret;
  }

  private setModelSelectValue(
    selectId: string,
    customWrapId: string,
    customInputId: string,
    curated: readonly string[],
    value: string,
  ): void {
    const sel = this.root.querySelector<HTMLSelectElement>(`#${selectId}`);
    const customWrap = this.root.querySelector<HTMLElement>(`#${customWrapId}`);
    const customInput = this.root.querySelector<HTMLInputElement>(`#${customInputId}`);
    if (!sel) return;
    if (curated.includes(value)) {
      sel.value = value;
      if (customWrap) customWrap.hidden = true;
    } else {
      sel.value = '__custom__';
      if (customWrap) customWrap.hidden = false;
      if (customInput && document.activeElement !== customInput) {
        customInput.value = value;
      }
    }
  }

  private applySttSettings(settings?: Partial<BridgeSettings>, opts?: { preserveFocused?: boolean }): void {
    const preserve = opts?.preserveFocused === true;
    const active = document.activeElement;
    const sttDetails = this.root.querySelector<HTMLElement>('#stt-settings-details');
    const editingInsideStt = Boolean(preserve && active && sttDetails?.contains(active));

    if (
      settings?.sttProvider === 'local' ||
      settings?.sttProvider === 'gemini' ||
      settings?.sttProvider === 'openai' ||
      settings?.sttProvider === 'groq' ||
      settings?.sttProvider === 'elevenlabs' ||
      settings?.sttProvider === 'clova'
    ) {
      this.sttProvider = settings.sttProvider;
    }
    if (typeof settings?.geminiSttModel === 'string' && settings.geminiSttModel.trim()) {
      this.geminiSttModel = settings.geminiSttModel.trim();
    }
    if (typeof settings?.openaiSttModel === 'string' && settings.openaiSttModel.trim()) {
      this.openaiSttModel = settings.openaiSttModel.trim();
    }
    if (typeof settings?.groqSttModel === 'string' && settings.groqSttModel.trim()) {
      this.groqSttModel = settings.groqSttModel.trim();
    }
    if (typeof settings?.elevenlabsSttModel === 'string' && settings.elevenlabsSttModel.trim()) {
      this.elevenlabsSttModel = settings.elevenlabsSttModel.trim();
    }
    if (typeof settings?.showSttTime === 'boolean') {
      this.showSttTime = settings.showSttTime;
    }
    if (typeof settings?.hasGeminiApiKey === 'boolean') {
      this.hasGeminiApiKey = settings.hasGeminiApiKey;
    }
    if (typeof settings?.hasOpenaiApiKey === 'boolean') {
      this.hasOpenaiApiKey = settings.hasOpenaiApiKey;
    }
    if (typeof settings?.hasGroqApiKey === 'boolean') {
      this.hasGroqApiKey = settings.hasGroqApiKey;
    }
    if (typeof settings?.hasElevenlabsApiKey === 'boolean') {
      this.hasElevenlabsApiKey = settings.hasElevenlabsApiKey;
    }
    if (typeof settings?.hasClovaSpeechSecretKey === 'boolean') {
      this.hasClovaSpeechSecretKey = settings.hasClovaSpeechSecretKey;
    }
    if (typeof settings?.hasClovaCsrClientId === 'boolean') {
      this.hasClovaCsrClientId = settings.hasClovaCsrClientId;
    }
    if (typeof settings?.hasClovaCsrClientSecret === 'boolean') {
      this.hasClovaCsrClientSecret = settings.hasClovaCsrClientSecret;
    }
    if (settings && 'clovaSpeechInvokeUrl' in settings) {
      this.clovaSpeechInvokeUrl = normalizeClovaInvokeUrlForInput(settings.clovaSpeechInvokeUrl);
    }
    if (settings && 'clovaBoostings' in settings) {
      this.clovaBoostings = typeof settings.clovaBoostings === 'string' ? settings.clovaBoostings.trim() : '';
    }

    if (!editingInsideStt) {
      const providerSel = this.root.querySelector<HTMLSelectElement>('#set-stt-provider');
      if (providerSel) providerSel.value = this.sttProvider;

      this.setModelSelectValue(
        'set-gemini-model',
        'set-gemini-model-custom-wrap',
        'set-gemini-model-custom',
        GEMINI_STT_MODELS,
        this.geminiSttModel,
      );
      this.setModelSelectValue(
        'set-openai-model',
        'set-openai-model-custom-wrap',
        'set-openai-model-custom',
        OPENAI_STT_MODELS,
        this.openaiSttModel,
      );
      this.setModelSelectValue(
        'set-groq-model',
        'set-groq-model-custom-wrap',
        'set-groq-model-custom',
        GROQ_STT_MODELS,
        this.groqSttModel,
      );
      this.setModelSelectValue(
        'set-elevenlabs-model',
        'set-elevenlabs-model-custom-wrap',
        'set-elevenlabs-model-custom',
        ELEVENLABS_STT_MODELS,
        this.elevenlabsSttModel,
      );

      const showTimeCb = this.root.querySelector<HTMLInputElement>('#set-show-stt-time');
      if (showTimeCb) showTimeCb.checked = this.showSttTime;

      const clovaInvokeUrlInput = this.root.querySelector<HTMLInputElement>('#set-clova-invoke-url');
      if (clovaInvokeUrlInput && !this.clovaInvokeUrlDirty) {
        clovaInvokeUrlInput.value = this.clovaSpeechInvokeUrl;
      }
      const clovaBoostingsInput = this.root.querySelector<HTMLInputElement>('#set-clova-boostings');
      if (clovaBoostingsInput && !this.clovaBoostingsDirty) {
        clovaBoostingsInput.value = this.clovaBoostings;
      }
    }

    this.syncSttProviderVisibility();
    this.syncSttKeyBadges();
    this.syncSttTimeChip();
  }

  private formatWhisperStatusText(st: {
    whisper: string;
    whisperAdapter: string;
    sttProvider?: SttProvider;
    sttModel?: string;
    sttAvailable?: boolean;
  }): string {
    const provider =
      st.sttProvider ??
      (st.whisperAdapter === 'gemini'
        ? 'gemini'
        : st.whisperAdapter === 'openai'
          ? 'openai'
          : st.whisperAdapter === 'groq'
            ? 'groq'
            : st.whisperAdapter === 'elevenlabs'
              ? 'elevenlabs'
              : st.whisperAdapter === 'clova'
                ? 'clova'
                : 'local');
    if (
      provider === 'gemini' ||
      provider === 'openai' ||
      provider === 'groq' ||
      provider === 'elevenlabs' ||
      provider === 'clova'
    ) {
      const label = formatSttProviderLabel(provider);
      const missingKey = st.sttAvailable === false || st.whisper === 'unavailable';
      if (st.sttModel) {
        return missingKey
          ? t('status.sttSummaryWithModelMissingKey', { provider: label, model: st.sttModel })
          : t('status.sttSummaryWithModel', { provider: label, model: st.sttModel });
      }
      return missingKey
        ? t('status.sttSummaryMissingKey', { provider: label })
        : t('status.sttSummary', { provider: label });
    }
    const stateLabel =
      st.whisper === 'available'
        ? t('status.whisperAvailable')
        : st.whisper === 'unavailable'
          ? t('status.whisperUnavailable')
          : t('status.whisperUnknown');
    return t('status.whisperSummary', { state: stateLabel, adapter: st.whisperAdapter });
  }

  private applySiteConnectionSettings(
    settings?: Partial<BridgeSettings>,
    opts?: { preserveFocused?: boolean },
  ): void {
    if (settings && 'keepSiteConnected' in settings) {
      this.keepSiteConnected = normalizeKeepSiteConnected(settings.keepSiteConnected);
    }
    if (typeof settings?.lastUrl === 'string') {
      this.lastUrl = settings.lastUrl.trim();
    }
    const cb = this.root.querySelector<HTMLInputElement>('#set-keep-site-connected');
    if (cb && !(opts?.preserveFocused && document.activeElement === cb)) {
      cb.checked = this.keepSiteConnected;
    }
  }

  private applyHistoryLimitControl(limit?: unknown, opts?: { preserveFocused?: boolean }): void {
    const normalized = normalizeHistoryLimit(limit, this.cfg.historyLimit);
    const sel = this.root.querySelector<HTMLSelectElement>('#set-history-limit');
    if (!sel) return;
    if (opts?.preserveFocused && document.activeElement === sel) return;
    const valueStr = String(normalized);
    const existingCustom = sel.querySelector<HTMLOptionElement>('option[data-custom-history-limit="1"]');
    const hasOption = Array.from(sel.options).some(
      (opt) => opt.value === valueStr && opt.dataset.customHistoryLimit !== '1',
    );
    if (hasOption) {
      existingCustom?.remove();
    } else {
      const opt = existingCustom ?? document.createElement('option');
      opt.value = valueStr;
      opt.textContent = t('settings.optionCustom', { value: valueStr });
      opt.dataset.customHistoryLimit = '1';
      if (!existingCustom) sel.appendChild(opt);
    }
    sel.value = valueStr;
  }

  private applyKeepAliveControls(raw?: Partial<BridgeSettings>): void {
    const ka = normalizeKeepAliveSettings(raw);
    const intervalSel = this.root.querySelector<HTMLSelectElement>('#set-keepalive-interval');
    if (intervalSel) {
      const valueStr = String(ka.keepAliveIntervalMin);
      const existingCustom = intervalSel.querySelector<HTMLOptionElement>('option[data-custom-keepalive="1"]');
      const hasOption = Array.from(intervalSel.options).some(
        (opt) => opt.value === valueStr && opt.dataset.customKeepalive !== '1',
      );
      if (hasOption) {
        existingCustom?.remove();
      } else {
        const opt = existingCustom ?? document.createElement('option');
        opt.value = valueStr;
        opt.textContent = t('settings.optionCustom', { value: valueStr });
        opt.dataset.customKeepalive = '1';
        if (!existingCustom) intervalSel.appendChild(opt);
      }
      intervalSel.value = valueStr;
    }
    const reloadCb = this.root.querySelector<HTMLInputElement>('#set-keepalive-reload');
    if (reloadCb) reloadCb.checked = ka.keepAliveReload;
    const hoursInput = this.root.querySelector<HTMLInputElement>('#set-keepalive-reload-hours');
    if (hoursInput) hoursInput.value = String(ka.keepAliveReloadHours);
    const hoursWrap = this.root.querySelector<HTMLElement>('#set-keepalive-reload-hours-wrap');
    if (hoursWrap) hoursWrap.hidden = !ka.keepAliveReload;
  }

  private bindEvents(): void {
    this.el<HTMLFormElement>('pair-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const rawUrl = this.el<HTMLInputElement>('pair-url').value.trim();
      const rawToken = this.el<HTMLInputElement>('pair-token').value.trim();
      const remember = this.el<HTMLInputElement>('pair-remember').checked;
      try {
        const parsed = parsePairingInput(rawUrl);
        const urlChanged = parsed.url !== this.cfg.bridgeUrl;
        this.cfg.bridgeUrl = parsed.url;
        this.cfg.token = parsed.token ?? rawToken;
        this.cfg.rememberToken = remember;
        this.el<HTMLInputElement>('pair-url').value = this.cfg.bridgeUrl;
        if (parsed.token) this.el<HTMLInputElement>('pair-token').value = parsed.token;
        if (urlChanged) this.previewSync.reset();
        this.api.configure(this.cfg.bridgeUrl, this.cfg.token);
        void this.storage.saveConfig(this.cfg).then(() => this.connectAndSync({ force: true }));
      } catch (err) {
        this.setStatusMessage(err instanceof Error ? err.message : String(err));
      }
    });

    this.el<HTMLButtonElement>('btn-scan-camera').addEventListener('click', () => void this.scanQr('camera'));
    this.el<HTMLButtonElement>('btn-scan-album').addEventListener('click', () => void this.scanQr('album'));
    this.el<HTMLInputElement>('input-qr-file').addEventListener('change', (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => void this.applyQrDataUrl(String(reader.result));
      reader.readAsDataURL(file);
    });

    this.el<HTMLButtonElement>('btn-refresh-status').addEventListener('click', () => {
      void this.refreshStatus();
      void this.activeMirrorSync().refreshManual();
    });
    this.el<HTMLButtonElement>('btn-fullscreen').addEventListener('click', () => this.openFullscreenMirror());
    this.el<HTMLButtonElement>('btn-pick-answer').addEventListener('click', () => this.togglePicker('response'));
    this.el<HTMLButtonElement>('btn-pick-input').addEventListener('click', () => this.togglePicker('input'));
    this.el<HTMLButtonElement>('btn-fs-pick-answer').addEventListener('click', () => this.togglePicker('response'));
    this.el<HTMLButtonElement>('btn-fs-pick-input').addEventListener('click', () => this.togglePicker('input'));
    this.el<HTMLButtonElement>('btn-inline-picker-cancel').addEventListener('click', () => this.cancelPicker());
    this.el<HTMLButtonElement>('btn-inline-picker-panel-cancel').addEventListener('click', () => this.cancelPicker());
    this.el<HTMLButtonElement>('btn-inline-picker-retry').addEventListener('click', () => this.retryPicker());
    this.el<HTMLButtonElement>('btn-inline-picker-save').addEventListener('click', () => void this.savePickedElement());
    this.el<HTMLButtonElement>('btn-fs-picker-cancel').addEventListener('click', () => this.cancelPicker());
    this.el<HTMLButtonElement>('btn-fs-picker-panel-cancel').addEventListener('click', () => this.cancelPicker());
    this.el<HTMLButtonElement>('btn-fs-picker-retry').addEventListener('click', () => this.retryPicker());
    this.el<HTMLButtonElement>('btn-fs-picker-save').addEventListener('click', () => void this.savePickedElement());
    const previewWrap = this.el<HTMLImageElement>('preview-img').parentElement;
    if (previewWrap) {
      previewWrap.addEventListener('click', (e) => {
        if (e.target === previewWrap && !isMirrorPickerActive(this.pickerState)) {
          void this.previewSync.refreshManual();
        }
      });
    }
    this.el<HTMLImageElement>('preview-img').addEventListener('click', (e) => {
      if (!isMirrorPickerActive(this.pickerState)) {
        this.openFullscreenMirror();
        return;
      }
      if (!this.connected || !shouldMirrorTapPick(this.pickerState)) return;
      const img = this.el<HTMLImageElement>('preview-img');
      const rect = img.getBoundingClientRect();
      const mapped = mapZoomedTapToViewportCoords({
        clientX: e.clientX,
        clientY: e.clientY,
        rectLeft: rect.left,
        rectTop: rect.top,
        rectWidth: rect.width,
        rectHeight: rect.height,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        view: DEFAULT_MIRROR_ZOOM_VIEW,
      });
      if (!mapped) return;
      const wrap = img.parentElement;
      const wrapRect = wrap ? wrap.getBoundingClientRect() : rect;
      this.showInlineTapMarker(
        mapped.markerX + (rect.left - wrapRect.left),
        mapped.markerY + (rect.top - wrapRect.top),
      );
      void this.handlePickerTap(mapped.x, mapped.y);
    });
    this.el<HTMLButtonElement>('btn-fs-close').addEventListener('click', () => this.closeFullscreenMirror());
    this.el<HTMLImageElement>('fs-preview-img').addEventListener('click', (e) => {
      if (this.mirrorPointerMode) return;
      void this.handleMirrorImageTap(e.clientX, e.clientY);
    });
    this.el<HTMLImageElement>('fs-preview-img').addEventListener('load', () => this.syncMirrorLayout());
    this.bindMirrorGestures();
    this.el<HTMLButtonElement>('btn-fs-zoom-in').addEventListener('click', () => {
      this.syncMirrorLayout();
      this.mirrorZoom.zoomIn();
      this.applyMirrorView();
    });
    this.el<HTMLButtonElement>('btn-fs-zoom-out').addEventListener('click', () => {
      this.syncMirrorLayout();
      this.mirrorZoom.zoomOut();
      this.applyMirrorView();
    });
    this.el<HTMLButtonElement>('btn-fs-zoom-reset').addEventListener('click', () => this.resetMirrorZoom());
    window.addEventListener('resize', () => {
      if (this.fullscreenOpen) this.syncMirrorLayout();
    });
    this.el<HTMLButtonElement>('btn-fs-scroll-up').addEventListener('click', () => void this.sendRemoteScroll(-360));
    this.el<HTMLButtonElement>('btn-fs-scroll-down').addEventListener('click', () => void this.sendRemoteScroll(360));
    this.el<HTMLButtonElement>('btn-fs-keyboard').addEventListener('click', () => this.showMirrorKeyboard(true));
    this.el<HTMLButtonElement>('btn-fs-kbd-hide').addEventListener('click', () => this.showMirrorKeyboard(false));
    this.el<HTMLButtonElement>('btn-fs-enter').addEventListener('click', () => void this.sendRemoteKey('Enter'));
    this.el<HTMLButtonElement>('btn-fs-backspace').addEventListener('click', () => void this.sendRemoteKey('Backspace'));
    this.el<HTMLFormElement>('fs-kbd-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submitMirrorKeyboardText();
    });
    this.el<HTMLButtonElement>('btn-new-chat').addEventListener('click', () => {
      if (this.hud?.hasPendingConfirmation()) {
        this.hud.clearPendingConfirmation('cleared');
      }
      void this.api
        .newChat(this.activeSessionId ?? undefined)
        .then(() => {
          this.stopWebViewProgressPoller();
          this.replyMutationSeq += 1;
          this.replyState = clearReplyForNewChat(
            this.replyState,
            this.history.map((it) => it.id),
          );
          this.renderReplyCard();
          this.setStatusMessage(t('status.startedNewChat'));
          void this.activeMirrorSync().refreshAfterAction();
        })
        .catch((err) => {
          this.setStatusMessage(err instanceof Error ? err.message : String(err));
        });
    });

    this.el<HTMLFormElement>('nav-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const url = this.el<HTMLInputElement>('nav-url').value.trim();
      if (!url) return;
      void this.openSiteSession(url);
    });

    this.el<HTMLFormElement>('bm-add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = this.el<HTMLInputElement>('bm-name').value.trim();
      const url = this.el<HTMLInputElement>('bm-url').value.trim();
      if (!name) return;
      const next =
        this.editingBookmarkIndex !== null && this.bookmarks[this.editingBookmarkIndex]
          ? this.bookmarks.map((bm, i) =>
              i === this.editingBookmarkIndex ? { ...bm, name, url } : bm,
            )
          : [...this.bookmarks, { id: `bm-${Date.now()}`, name, url, profile: 'auto' }];
      void this.api.saveBookmarks(next).then((res) => {
        this.bookmarks = res.bookmarks;
        this.resetBookmarkForm();
        this.renderBookmarks();
        this.renderSessionTabs();
        this.renderHistorySiteLabel();
        this.renderedHistorySig = '';
        this.renderHistoryList();
        void this.hud?.refreshForHistoryScope().catch(() => {});
        if (this.connected) {
          void this.refreshStatus().then(() => void this.hud?.refreshHeader().catch(() => {}));
        } else {
          void this.hud?.refreshHeader().catch(() => {});
        }
      });
    });

    this.el<HTMLButtonElement>('bm-cancel-btn').addEventListener('click', () => {
      this.resetBookmarkForm();
    });

    this.el<HTMLSelectElement>('profile-select').addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      void this.api.setProfile(val).then((res) => {
        const display = res.activeProfileDisplay || res.activeProfile;
        this.selectedProfile = res.selected;
        this.siteLabel = display;
        this.renderHistorySiteLabel();
        this.syncControls();
        void this.hud?.refreshHeader().catch(() => {});
        void this.hud?.refreshForHistoryScope().catch(() => {});
        this.setStatusMessage(t('status.profileUpdated', { selected: res.selected, active: display }));
      });
    });

    this.el<HTMLFormElement>('prompt-form').addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.hud?.hasPendingConfirmation()) {
        this.hud.clearPendingConfirmation('cleared');
      }
      const input = this.el<HTMLTextAreaElement>('prompt-input');
      const text = input.value.trim();
      if (!text) return;
      const reqSeq = ++this.requestSeq;
      this.replyMutationSeq += 1;
      const knownIds = this.history.map((it) => it.id);
      this.replyState = beginTypedPrompt(this.replyState, text, reqSeq, knownIds);
      this.renderReplyCard();
      this.beginMirrorPromptPolling();
      if (this.hud) {
        void this.hud.beginExternalPromptWaiting(text).catch(() => {});
      } else {
        this.stopWebViewProgressPoller();
        this.startWebViewProgressPollerIfNeeded();
      }
      void this.api
        .textPrompt(text, { mode: this.cfg.promptMode, sessionId: this.activeSessionId ?? undefined })
        .then(async (res) => {
          this.stopWebViewProgressPoller();
          if (res.authRequired) {
            this.cancelMirrorPromptPolling();
            this.replyMutationSeq += 1;
            this.replyState = markTypedPromptAuthRequired(this.replyState, reqSeq, res.auth?.kind ?? null);
            this.renderReplyCard();
            await this.hud?.mirrorBridgeStatus('auth_required', t('reply.detail.authRequiredShort')).catch(() => {});
            await this.refreshAuth();
            void this.activeMirrorSync().refreshAfterAction();
            return;
          }
          this.replyMutationSeq += 1;
          this.replyState = completeTypedPrompt(this.replyState, reqSeq, res, Date.now());
          this.renderReplyCard();
          this.completeMirrorPromptPolling();
          if (input.value.trim() === text) {
            input.value = '';
          }
          if (this.hud) {
            try {
              await this.hud.showAnswerPages(this.replyState.pages, {
                question: this.replyState.prompt,
                answer: this.replyState.answer,
                sources: this.replyState.sources,
              });
            } catch {
              // ignore HUD errors so WebView still displays reply and history
            }
          }
          await this.refreshHistory('after_typed');
        })
        .catch((err) => {
          this.stopWebViewProgressPoller();
          this.cancelMirrorPromptPolling();
          this.replyMutationSeq += 1;
          const rawMsg = err instanceof Error ? err.message : String(err);
          const msg =
            err instanceof BridgeApiError ? resolveBridgeErrorMessage(err.code, err.message) : rawMsg;
          this.replyState = failTypedPrompt(this.replyState, reqSeq, msg);
          this.renderReplyCard();
          void this.hud?.mirrorBridgeStatus('error', msg, null, null, err instanceof BridgeApiError ? err.code : null).catch(() => {});
        });
    });

    this.el<HTMLButtonElement>('btn-hud-prev').addEventListener('click', () => {
      this.replyState = stepReplyPage(this.replyState, -1);
      this.renderReplyCard();
    });

    this.el<HTMLButtonElement>('btn-hud-next').addEventListener('click', () => {
      this.replyState = stepReplyPage(this.replyState, 1);
      this.renderReplyCard();
    });

    this.el<HTMLButtonElement>('btn-copy-reply').addEventListener('click', () => {
      const text = this.replyState.answer;
      if (!text.trim()) return;
      void this.copyTextToClipboard(text).then((ok) => {
        this.showCopyFeedback(ok ? t('reply.copySuccess') : t('reply.copyFailed'));
      });
    });

    this.el<HTMLInputElement>('set-keepalive-reload').addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      this.el<HTMLElement>('set-keepalive-reload-hours-wrap').hidden = !checked;
    });

    this.el<HTMLButtonElement>('btn-confirm-send-yes').addEventListener('click', () => {
      if (!this.pendingConfirmationTranscript || this.pendingConfirmationBusy) return;
      this.pendingConfirmationBusy = true;
      this.renderReplyCard();
      void this.hud?.confirmPendingPrompt();
    });

    this.el<HTMLButtonElement>('btn-confirm-send-no').addEventListener('click', () => {
      if (!this.pendingConfirmationTranscript || this.pendingConfirmationBusy) return;
      this.pendingConfirmationBusy = true;
      this.renderReplyCard();
      void this.hud?.discardPendingPrompt();
    });

    this.el<HTMLInputElement>('set-confirm-before-send').addEventListener('change', (e) => {
      this.cfg.confirmBeforeSend = (e.target as HTMLInputElement).checked;
      const autoInput = this.root.querySelector<HTMLInputElement>('#set-confirm-auto-seconds');
      if (autoInput) autoInput.disabled = !this.cfg.confirmBeforeSend;
      void this.storage.saveConfig(this.cfg);
    });

    this.el<HTMLInputElement>('set-confirm-auto-seconds').addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      const next = normalizeConfirmAutoSeconds(input.value);
      this.cfg.confirmAutoSeconds = next;
      input.value = String(next);
      void this.storage.saveConfig(this.cfg);
    });

    this.el<HTMLInputElement>('set-quiet-voice-boost').addEventListener('change', (e) => {
      void this.quietVoiceSync.setFromWebView((e.target as HTMLInputElement).checked);
    });

    this.el<HTMLSelectElement>('set-audio-upload-format').addEventListener('change', (e) => {
      this.cfg.audioUploadFormat = normalizeAudioUploadFormat((e.target as HTMLSelectElement).value);
      void this.storage.saveConfig(this.cfg);
    });

    this.el<HTMLSelectElement>('set-quiet-voice-stt').addEventListener('change', (e) => {
      this.cfg.quietVoiceStt = normalizeQuietVoiceStt((e.target as HTMLSelectElement).value);
      void this.storage.saveConfig(this.cfg);
    });

    this.el<HTMLSelectElement>('set-mode').addEventListener('change', (e) => {
      const nextMode = normalizePromptMode((e.target as HTMLSelectElement).value);
      void this.promptModeSync.selectMode(nextMode);
    });

    this.el<HTMLSelectElement>('set-history-scope').addEventListener('change', (e) => {
      const nextScope = normalizeHistoryScope((e.target as HTMLSelectElement).value);
      this.cfg.historyScope = nextScope;
      this.closeClearHistoryConfirm();
      void this.storage.saveConfig(this.cfg);
      this.renderHistorySiteLabel();
      this.renderedHistorySig = '';
      if (this.connected) {
        void this.refreshHistory('manual');
      } else {
        this.renderHistoryList();
      }
      void this.hud?.refreshForHistoryScope().catch(() => {});
    });

    this.el<HTMLInputElement>('set-suffix').addEventListener('input', (e) => {
      const rawVal = (e.target as HTMLInputElement).value;
      this.conciseSuffixState = updateConciseSuffixFromInput(
        this.conciseSuffixState,
        rawVal,
        this.cfg.whisperLang,
      );
      this.conciseSuffixDirty = true;
    });

    this.el<HTMLSelectElement>('set-lang').addEventListener('change', (e) => {
      const nextLang = (e.target as HTMLSelectElement).value.trim() || 'auto';
      this.cfg.whisperLang = nextLang;
      this.whisperLangDirty = true;
      const saveSeq = ++this.whisperLangSaveSeq;
      if (this.conciseSuffixState.usingDefault) {
        this.conciseSuffixState = updateConciseSuffixForLanguage(this.conciseSuffixState, nextLang);
        this.syncConciseSuffixControl();
      }
      void this.storage.saveConfig(this.cfg);
      if (this.connected) {
        void this.api
          .saveSettings({ whisperLang: nextLang })
          .then((res) => {
            if (saveSeq !== this.whisperLangSaveSeq) return;
            const savedLang =
              typeof res.settings.whisperLang === 'string' && res.settings.whisperLang.trim()
                ? res.settings.whisperLang.trim()
                : nextLang;
            this.cfg.whisperLang = savedLang;
            this.whisperLangDirty = false;
            void this.storage.saveConfig(this.cfg);
          })
          .catch((err) => {
            if (saveSeq !== this.whisperLangSaveSeq) return;
            this.whisperLangDirty = true;
            this.setStatusMessage(
              t('status.settingsError', { message: err instanceof Error ? err.message : String(err) }),
            );
          });
      }
    });

    this.el<HTMLSelectElement>('set-stt-provider').addEventListener('change', () => {
      this.syncSttProviderVisibility();
    });

    this.el<HTMLSelectElement>('set-gemini-model').addEventListener('change', (e) => {
      const isCustom = (e.target as HTMLSelectElement).value === '__custom__';
      this.el<HTMLElement>('set-gemini-model-custom-wrap').hidden = !isCustom;
      this.syncSttSummaryBadge();
    });

    this.el<HTMLInputElement>('set-gemini-model-custom').addEventListener('input', () => {
      this.syncSttSummaryBadge();
    });

    this.el<HTMLSelectElement>('set-openai-model').addEventListener('change', (e) => {
      const isCustom = (e.target as HTMLSelectElement).value === '__custom__';
      this.el<HTMLElement>('set-openai-model-custom-wrap').hidden = !isCustom;
      this.syncSttSummaryBadge();
    });

    this.el<HTMLInputElement>('set-openai-model-custom').addEventListener('input', () => {
      this.syncSttSummaryBadge();
    });

    this.el<HTMLSelectElement>('set-groq-model').addEventListener('change', (e) => {
      const isCustom = (e.target as HTMLSelectElement).value === '__custom__';
      this.el<HTMLElement>('set-groq-model-custom-wrap').hidden = !isCustom;
      this.syncSttSummaryBadge();
    });

    this.el<HTMLInputElement>('set-groq-model-custom').addEventListener('input', () => {
      this.syncSttSummaryBadge();
    });

    this.el<HTMLSelectElement>('set-elevenlabs-model').addEventListener('change', (e) => {
      const isCustom = (e.target as HTMLSelectElement).value === '__custom__';
      this.el<HTMLElement>('set-elevenlabs-model-custom-wrap').hidden = !isCustom;
      this.syncSttSummaryBadge();
    });

    this.el<HTMLInputElement>('set-elevenlabs-model-custom').addEventListener('input', () => {
      this.syncSttSummaryBadge();
    });

    this.el<HTMLButtonElement>('btn-clear-gemini-key').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearGeminiApiKey: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-gemini-key').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.geminiKeyCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLButtonElement>('btn-clear-openai-key').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearOpenaiApiKey: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-openai-key').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.openaiKeyCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLButtonElement>('btn-clear-groq-key').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearGroqApiKey: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-groq-key').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.groqKeyCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLButtonElement>('btn-clear-elevenlabs-key').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearElevenlabsApiKey: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-elevenlabs-key').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.elevenlabsKeyCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLInputElement>('set-clova-invoke-url').addEventListener('input', () => {
      this.clovaInvokeUrlDirty = true;
    });

    this.el<HTMLInputElement>('set-clova-boostings').addEventListener('input', () => {
      this.clovaBoostingsDirty = true;
    });

    this.el<HTMLButtonElement>('btn-clear-clova-speech-secret-key').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearClovaSpeechSecretKey: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-clova-speech-secret-key').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.clovaSpeechSecretKeyCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLButtonElement>('btn-clear-clova-client-id').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearClovaCsrClientId: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-clova-client-id').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.clovaClientIdCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLButtonElement>('btn-clear-clova-client-secret').addEventListener('click', () => {
      if (!this.connected) {
        this.setStatusMessage(t('status.connectBridgeFirst'));
        return;
      }
      void this.api
        .saveSettings({ clearClovaCsrClientSecret: true })
        .then((res) => {
          this.el<HTMLInputElement>('set-clova-client-secret').value = '';
          this.applySttSettings(res.settings);
          this.setStatusMessage(t('status.clovaClientSecretCleared'));
          void this.refreshStatus();
        })
        .catch((err) => {
          this.setStatusMessage(
            t('status.clearKeyFailed', { message: err instanceof Error ? err.message : String(err) }),
          );
        });
    });

    this.el<HTMLButtonElement>('btn-save-settings').addEventListener('click', () => {
      const nextMode = normalizePromptMode(this.el<HTMLSelectElement>('set-mode').value);
      this.cfg.promptMode = nextMode;
      this.cfg.whisperLang = this.el<HTMLSelectElement>('set-lang').value.trim() || 'auto';
      this.cfg.audioUploadFormat = normalizeAudioUploadFormat(
        this.el<HTMLSelectElement>('set-audio-upload-format').value,
      );
      const langSaveSeq = ++this.whisperLangSaveSeq;
      const historyLimit = normalizeHistoryLimit(
        this.el<HTMLSelectElement>('set-history-limit').value,
        DEFAULT_HISTORY_LIMIT,
      );
      this.cfg.historyLimit = historyLimit;
      const historyScope = normalizeHistoryScope(this.el<HTMLSelectElement>('set-history-scope').value);
      this.cfg.historyScope = historyScope;
      const prevQuietVoiceBoost = this.cfg.quietVoiceBoost;
      this.cfg.quietVoiceBoost = this.el<HTMLInputElement>('set-quiet-voice-boost').checked;
      this.cfg.confirmBeforeSend = this.el<HTMLInputElement>('set-confirm-before-send').checked;
      const confirmAutoInput = this.el<HTMLInputElement>('set-confirm-auto-seconds');
      this.cfg.confirmAutoSeconds = normalizeConfirmAutoSeconds(confirmAutoInput.value);
      confirmAutoInput.value = String(this.cfg.confirmAutoSeconds);
      confirmAutoInput.disabled = !this.cfg.confirmBeforeSend;
      if (prevQuietVoiceBoost !== this.cfg.quietVoiceBoost) {
        void this.hud?.refreshForQuietVoiceBoost().catch(() => {});
      }
      this.cfg.quietVoiceStt = normalizeQuietVoiceStt(this.el<HTMLSelectElement>('set-quiet-voice-stt').value);
      void this.hud?.refreshForHistoryScope().catch(() => {});
      const conciseSuffix = resolveConciseSuffixForSave(
        this.conciseSuffixState,
        this.el<HTMLInputElement>('set-suffix').value,
        this.cfg.whisperLang,
      );
      const ka = normalizeKeepAliveSettings({
        keepAliveIntervalMin: this.el<HTMLSelectElement>('set-keepalive-interval').value,
        keepAliveReload: this.el<HTMLInputElement>('set-keepalive-reload').checked,
        keepAliveReloadHours: this.el<HTMLInputElement>('set-keepalive-reload-hours').value,
      });
      const keepSiteConnected = this.el<HTMLInputElement>('set-keep-site-connected').checked;
      const sttProvider = this.getSelectedSttProviderFromUi();
      const geminiSttModel = this.getSelectedModelFromUi(
        'set-gemini-model',
        'set-gemini-model-custom',
        DEFAULT_GEMINI_STT_MODEL,
      );
      const openaiSttModel = this.getSelectedModelFromUi(
        'set-openai-model',
        'set-openai-model-custom',
        DEFAULT_OPENAI_STT_MODEL,
      );
      const groqSttModel = this.getSelectedModelFromUi(
        'set-groq-model',
        'set-groq-model-custom',
        DEFAULT_GROQ_STT_MODEL,
      );
      const elevenlabsSttModel = this.getSelectedModelFromUi(
        'set-elevenlabs-model',
        'set-elevenlabs-model-custom',
        DEFAULT_ELEVENLABS_STT_MODEL,
      );
      const showSttTime = this.el<HTMLInputElement>('set-show-stt-time').checked;
      const geminiKeyInput = this.el<HTMLInputElement>('set-gemini-key');
      const openaiKeyInput = this.el<HTMLInputElement>('set-openai-key');
      const groqKeyInput = this.el<HTMLInputElement>('set-groq-key');
      const elevenlabsKeyInput = this.el<HTMLInputElement>('set-elevenlabs-key');
      const clovaSpeechSecretKeyInput = this.el<HTMLInputElement>('set-clova-speech-secret-key');
      const clovaInvokeUrlInput = this.el<HTMLInputElement>('set-clova-invoke-url');
      const clovaBoostingsInput = this.el<HTMLInputElement>('set-clova-boostings');
      const clovaClientIdInput = this.el<HTMLInputElement>('set-clova-client-id');
      const clovaClientSecretInput = this.el<HTMLInputElement>('set-clova-client-secret');
      const newGeminiKey = geminiKeyInput.value.trim();
      const newOpenaiKey = openaiKeyInput.value.trim();
      const newGroqKey = groqKeyInput.value.trim();
      const newElevenlabsKey = elevenlabsKeyInput.value.trim();
      const clovaPatch = buildClovaSettingsPatch({
        speechSecretKeyInput: clovaSpeechSecretKeyInput.value,
        invokeUrlInput: clovaInvokeUrlInput.value,
        invokeUrlLoaded: this.clovaSpeechInvokeUrl,
        invokeUrlDirty: this.clovaInvokeUrlDirty,
        boostingsInput: clovaBoostingsInput.value,
        boostingsLoaded: this.clovaBoostings,
        boostingsDirty: this.clovaBoostingsDirty,
        csrClientIdInput: clovaClientIdInput.value,
        csrClientSecretInput: clovaClientSecretInput.value,
      });

      this.showSttTime = showSttTime;
      this.keepSiteConnected = keepSiteConnected;
      this.sttProvider = sttProvider;
      this.geminiSttModel = geminiSttModel;
      this.openaiSttModel = openaiSttModel;
      this.groqSttModel = groqSttModel;
      this.elevenlabsSttModel = elevenlabsSttModel;
      this.applyKeepAliveControls(ka);
      this.applyHistoryLimitControl(historyLimit);
      this.syncSttTimeChip();
      this.syncSttSummaryBadge();
      this.renderHistoryList();
      // Never persist API keys in app storage
      void this.storage.saveConfig(this.cfg);
      const modeSaveSeq = this.promptModeSync.beginExternalSave(nextMode);

      if (this.connected) {
        const patch: BridgeSettingsPatch = {
          promptMode: this.cfg.promptMode,
          conciseSuffix,
          whisperLang: this.cfg.whisperLang,
          historyLimit,
          ...ka,
          keepSiteConnected,
          sttProvider,
          geminiSttModel,
          openaiSttModel,
          groqSttModel,
          elevenlabsSttModel,
          showSttTime,
        };
        if (newGeminiKey) patch.geminiApiKey = newGeminiKey;
        if (newOpenaiKey) patch.openaiApiKey = newOpenaiKey;
        if (newGroqKey) patch.groqApiKey = newGroqKey;
        if (newElevenlabsKey) patch.elevenlabsApiKey = newElevenlabsKey;
        Object.assign(patch, clovaPatch);

        void this.api
          .saveSettings(patch)
          .then((res) => {
            geminiKeyInput.value = '';
            openaiKeyInput.value = '';
            groqKeyInput.value = '';
            elevenlabsKeyInput.value = '';
            clovaSpeechSecretKeyInput.value = '';
            clovaClientIdInput.value = '';
            clovaClientSecretInput.value = '';
            this.clovaInvokeUrlDirty = false;
            this.clovaBoostingsDirty = false;
            let shouldSaveCfg = false;
            if (typeof res.settings.historyLimit === 'number') {
              const nextLimit = normalizeHistoryLimit(res.settings.historyLimit, this.cfg.historyLimit);
              if (nextLimit !== this.cfg.historyLimit) {
                this.cfg.historyLimit = nextLimit;
                shouldSaveCfg = true;
              }
            }
            if (langSaveSeq === this.whisperLangSaveSeq) {
              if (typeof res.settings.whisperLang === 'string' && res.settings.whisperLang.trim()) {
                const nextLang = res.settings.whisperLang.trim();
                if (nextLang !== this.cfg.whisperLang) {
                  this.cfg.whisperLang = nextLang;
                  shouldSaveCfg = true;
                }
              }
              this.whisperLangDirty = false;
            }
            if (this.promptModeSync.completeExternalSave(modeSaveSeq, res.settings.promptMode)) {
              shouldSaveCfg = true;
            }
            if (shouldSaveCfg) {
              void this.storage.saveConfig(this.cfg);
            }
            this.conciseSuffixDirty = false;
            this.conciseSuffixState = resolveConciseSuffixUiState(
              res.settings.conciseSuffix,
              this.cfg.whisperLang,
            );
            this.syncConciseSuffixControl();
            this.applyHistoryLimitControl(this.cfg.historyLimit);
            this.applyKeepAliveControls(res.settings);
            this.applySiteConnectionSettings(res.settings);
            this.applySttSettings(res.settings);
            this.setStatusMessage(t('status.settingsSaved'));
            void this.hud?.refreshHeader().catch(() => {});
            void this.refreshStatus();
            void this.refreshHistory('manual');
          })
          .catch((err) => {
            this.promptModeSync.failExternalSave(modeSaveSeq);
            if (langSaveSeq === this.whisperLangSaveSeq) {
              this.whisperLangDirty = true;
            }
            this.setStatusMessage(
              t('status.settingsError', { message: err instanceof Error ? err.message : String(err) }),
            );
          });
      } else {
        this.conciseSuffixState = resolveConciseSuffixUiState(conciseSuffix, this.cfg.whisperLang);
        this.syncConciseSuffixControl();
        this.whisperLangDirty = true;
      }
      this.syncControls();
    });

    this.el<HTMLButtonElement>('btn-refresh-history').addEventListener('click', () => void this.refreshHistory());
    this.el<HTMLButtonElement>('btn-clear-history').addEventListener('click', () => this.openClearHistoryConfirm());
    this.el<HTMLButtonElement>('btn-clear-history-no').addEventListener('click', () => this.closeClearHistoryConfirm());
    this.el<HTMLButtonElement>('btn-clear-history-yes').addEventListener('click', () => void this.executeClearHistory());
    this.el<HTMLButtonElement>('btn-delete-history-no').addEventListener('click', () => this.closeDeleteHistoryDialog());
    this.el<HTMLButtonElement>('btn-delete-history-yes').addEventListener('click', () => {
      if (this.pendingDeleteHistoryId) {
        void this.executeDeleteHistoryItem(this.pendingDeleteHistoryId);
      }
    });
    const deleteDialog = this.el<HTMLElement>('history-delete-dialog');
    deleteDialog.addEventListener('click', (e) => {
      if (e.target === deleteDialog) {
        this.closeDeleteHistoryDialog();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.pendingDeleteHistoryId !== null) {
        this.closeDeleteHistoryDialog();
      }
    });
    this.el<HTMLButtonElement>('btn-auth-refresh').addEventListener('click', () => void this.refreshAuth(true));
    this.el<HTMLButtonElement>('btn-auth-done').addEventListener('click', () => void this.refreshAuth());

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') {
        if (!this.connected && this.api.hasConfig()) {
          void this.connectAndSync();
          return;
        }
        if (this.connected) {
          void this.refreshStatus();
        }
      }
      this.previewSync.handleVisibilityChange();
      this.fullscreenSync.handleVisibilityChange();
    });
    window.addEventListener('beforeunload', () => {
      this.hud?.dispose();
      this.stopWebViewProgressPoller();
      this.clearSseRetryTimer();
      this.previewSync.cancelPromptPolling();
      this.fullscreenSync.cancelPromptPolling();
      this.previewSync.stop();
      this.fullscreenSync.stop();
      if (this.tapMarkerTimer !== null) {
        window.clearTimeout(this.tapMarkerTimer);
        this.tapMarkerTimer = null;
      }
      if (this.previewBlobUrl) {
        URL.revokeObjectURL(this.previewBlobUrl);
        this.previewBlobUrl = null;
      }
    });
  }

  private clearSseRetryTimer(): void {
    if (this.sseRetryTimer !== null) {
      window.clearTimeout(this.sseRetryTimer);
      this.sseRetryTimer = null;
    }
  }

  private scheduleSseReconnect(): void {
    if (this.sseRetryTimer !== null || !this.api.hasConfig() || document.visibilityState === 'hidden') {
      return;
    }
    this.sseRetryTimer = window.setTimeout(() => {
      this.sseRetryTimer = null;
      if (!this.connected && this.api.hasConfig() && document.visibilityState !== 'hidden') {
        void this.connectAndSync();
      }
    }, 5000);
  }

  private async scanQr(mode: 'camera' | 'album'): Promise<void> {
    if (!this.sdkBridge) {
      this.setStatusMessage(t('pairing.cameraUnavailable'));
      return;
    }
    try {
      const asset =
        mode === 'camera'
          ? await this.sdkBridge.captureImageFromCamera()
          : await this.sdkBridge.pickImageFromAlbum();
      if (!asset?.base64) return;
      await this.applyQrDataUrl(assetToDataUrl(asset.base64, asset.mimeType));
    } catch (err) {
      this.setStatusMessage(
        t('pairing.qrScanFailed', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private async applyQrDataUrl(dataUrl: string): Promise<void> {
    try {
      const decoded = await decodeQrFromDataUrl(dataUrl);
      if (!decoded) {
        this.setStatusMessage(t('pairing.qrNotFound'));
        return;
      }
      const parsed = parsePairingInput(decoded);
      const urlChanged = parsed.url !== this.cfg.bridgeUrl;
      this.cfg.bridgeUrl = parsed.url;
      if (parsed.token) this.cfg.token = parsed.token;
      this.el<HTMLInputElement>('pair-url').value = this.cfg.bridgeUrl;
      if (parsed.token) this.el<HTMLInputElement>('pair-token').value = parsed.token;
      if (urlChanged) this.previewSync.reset();
      this.api.configure(this.cfg.bridgeUrl, this.cfg.token);
      await this.storage.saveConfig(this.cfg);
      await this.connectAndSync({ force: true });
    } catch (err) {
      this.setStatusMessage(
        t('pairing.qrParseError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private connectAndSync(opts?: { force?: boolean }): Promise<void> {
    if (!opts?.force && this.connectInFlight) {
      return this.connectInFlight;
    }
    const seq = ++this.connectSeq;
    const task = this.performConnectAndSync(seq).finally(() => {
      if (this.connectInFlight === task) {
        this.connectInFlight = null;
      }
    });
    this.connectInFlight = task;
    return task;
  }

  private async performConnectAndSync(seq: number): Promise<void> {
    try {
      await this.api.health();
      if (seq !== this.connectSeq) return;
      const status = await this.refreshStatus();
      if (seq !== this.connectSeq) return;
      const [profs, bms, settings] = await Promise.all([
        this.api.getProfiles(),
        this.api.getBookmarks(),
        this.api.getSettings(),
      ]);
      if (seq !== this.connectSeq) return;
      this.profiles = profs.profiles;
      this.selectedProfile = profs.selected;
      const prevSiteLabel = this.getSiteLabel();
      this.bookmarks = bms.bookmarks;
      const siteLabelChanged = this.getSiteLabel() !== prevSiteLabel;
      let cfgChanged = false;
      let promptModeChanged = false;
      const modeSel = this.root.querySelector<HTMLSelectElement>('#set-mode');
      if (
        (settings.promptMode === 'concise' || settings.promptMode === 'detailed') &&
        shouldSyncBridgeSetting({
          dirty: this.promptModeSync.isDirty(),
          focused: document.activeElement === modeSel,
          incoming: settings.promptMode,
          current: this.cfg.promptMode,
        })
      ) {
        this.cfg.promptMode = settings.promptMode;
        promptModeChanged = true;
        cfgChanged = true;
      }
      const langSel = this.root.querySelector<HTMLSelectElement>('#set-lang');
      if (
        shouldSyncBridgeSetting({
          dirty: this.whisperLangDirty,
          focused: document.activeElement === langSel,
          incoming: settings.whisperLang,
          current: this.cfg.whisperLang,
        })
      ) {
        this.cfg.whisperLang = settings.whisperLang.trim();
        cfgChanged = true;
      }
      const suffixInput = this.root.querySelector<HTMLInputElement>('#set-suffix');
      if (!this.conciseSuffixDirty && document.activeElement !== suffixInput) {
        this.conciseSuffixState = resolveConciseSuffixUiState(
          settings.conciseSuffix,
          this.cfg.whisperLang,
        );
        this.syncConciseSuffixControl({ preserveFocused: true });
      }
      if (typeof settings.historyLimit === 'number') {
        const nextLimit = normalizeHistoryLimit(settings.historyLimit, this.cfg.historyLimit);
        if (nextLimit !== this.cfg.historyLimit) {
          this.cfg.historyLimit = nextLimit;
          cfgChanged = true;
        }
        this.applyHistoryLimitControl(this.cfg.historyLimit, { preserveFocused: true });
      }
      if (cfgChanged) {
        void this.storage.saveConfig(this.cfg);
      }
      if (promptModeChanged || siteLabelChanged) {
        void this.hud?.refreshHeader().catch(() => {});
      }
      this.syncControls();
      this.applyKeepAliveControls(settings);
      this.applySiteConnectionSettings(settings, { preserveFocused: true });
      this.applySttSettings(settings, { preserveFocused: true });
      this.renderProfiles();
      this.renderBookmarks();
      this.renderSessionTabs();
      await this.refreshHistory('initial');
      if (seq !== this.connectSeq) return;

      this.clearSseRetryTimer();
      this.lastSsePhase = status?.phase ?? '';
      this.unsubscribeSse?.();
      this.unsubscribeSse = this.api.subscribeEvents(
        (ev) => {
          this.clearSseRetryTimer();
          if (ev.phase === 'transcribing' && Date.now() - this.lastHudVoiceOutcomeAt < 2000) {
            return;
          }
          const prevPhase = this.lastSsePhase;
          this.lastSsePhase = ev.phase;
          if (!this.connected) {
            this.connected = true;
            this.syncControls();
            this.activeMirrorSync().sync(true);
          }
          const statusMsg =
            ev.phase === 'error'
              ? resolveBridgeErrorMessage(ev.code, ev.message)
              : ev.phase === 'idle' && isEmptySpeechMessage(ev.message, ev.code)
                ? t('reply.detail.noSpeechDetected')
                : ev.message;
          this.setStatusMessage(statusMsg);
        if (typeof ev.sttDurationMs === 'number' && Number.isFinite(ev.sttDurationMs) && ev.sttDurationMs >= 0) {
          this.recordSttTiming(ev.sttDurationMs, ev.sttProvider ?? this.sttProvider);
        }
        void this.hud?.mirrorBridgeStatus(ev.phase, ev.message, ev.sttDurationMs, ev.transcript, ev.code).catch(() => {});
        if (!this.hud) {
          if (ev.phase === 'sending' || ev.phase === 'waiting' || ev.phase === 'streaming') {
            this.startWebViewProgressPollerIfNeeded();
          } else if (
            ev.phase === 'done' ||
            ev.phase === 'error' ||
            ev.phase === 'auth_required' ||
            ev.phase === 'idle' ||
            ev.phase === 'transcribing' ||
            ev.phase === 'navigating'
          ) {
            this.stopWebViewProgressPoller();
          }
        }
        if (ev.phase === 'idle' && (prevPhase === 'navigating' || isBlankBrowserUrl(this.bridgeUrlLabel))) {
          void this.refreshStatus().then(() => {
            void this.activeMirrorSync().refreshAfterAction();
            void this.hud?.refreshHeader().catch(() => {});
          });
        }
        const prev = this.replyState;
        const next = applyStatusEvent(prev, ev, Date.now());
        if (next.shouldClearForNewChat) {
          this.replyMutationSeq += 1;
          this.replyState = clearReplyForNewChat(
            next.state,
            this.history.map((it) => it.id),
          );
          this.renderReplyCard();
          void this.activeMirrorSync().refreshAfterAction();
        } else {
          const isReplyStateMutation =
            next.state.status !== prev.status ||
            next.state.statusLabel !== prev.statusLabel ||
            next.state.prompt !== prev.prompt ||
            next.state.answer !== prev.answer ||
            next.state.historyId !== prev.historyId ||
            next.state.pinnedHistoryId !== prev.pinnedHistoryId ||
            next.state.clearedAfterNewChat !== prev.clearedAfterNewChat ||
            (prev.pendingSseDoneHistory && !next.state.pendingSseDoneHistory);
          if (isReplyStateMutation) {
            this.replyMutationSeq += 1;
          }
          this.replyState = next.state;
          if (isReplyStateMutation || next.state.statusDetail !== prev.statusDetail) {
            this.renderReplyCard();
          }
        }
        if (next.shouldFetchHistory) {
          void this.refreshHistory('sse_done');
        }
        if (ev.phase === 'sending' || ev.phase === 'waiting' || ev.phase === 'streaming') {
          this.beginMirrorPromptPolling();
        } else if (ev.phase === 'done') {
          this.completeMirrorPromptPolling();
        } else if (
          ev.phase === 'error' ||
          ev.phase === 'auth_required' ||
          ev.phase === 'idle' ||
          ev.phase === 'navigating'
        ) {
          this.cancelMirrorPromptPolling();
        }
        if (ev.phase === 'auth_required') {
          void this.refreshAuth();
        } else if (ev.phase === 'idle' || ev.phase === 'done') {
          this.hideAuth();
        }
      },
      () => {
        this.connected = false;
        this.syncControls();
        this.previewSync.sync(false);
        this.fullscreenSync.sync(false);
        this.scheduleSseReconnect();
      },
      (replyEv) => {
        const next = applySseReplyEvent(this.replyState, replyEv);
        if (next !== this.replyState) {
          this.replyMutationSeq += 1;
          this.replyState = next;
          this.renderReplyCard();
          this.completeMirrorPromptPolling();
        }
      },
      (sessionsEv) => {
        // A switch in flight applies the bridge's final state itself; an older broadcast must not win.
        if (this.siteSwitch.isSwitching()) return;
        this.applyBridgeSessions(sessionsEv);
      },
      );

      if (this.authPollTimer !== null) window.clearInterval(this.authPollTimer);
      this.authPollTimer = window.setInterval(() => {
        if (this.authState?.required) {
          void this.refreshAuth();
        }
      }, 2500);

      this.previewSync.sync(true);
      const restoreUrl = resolveAutoRestoreUrl({
        currentUrl: status?.url ?? this.bridgeUrlLabel,
        phase: status?.phase,
        navigatingUrl: status?.navigatingUrl,
        keepSiteConnected: this.keepSiteConnected,
        lastUrl: this.lastUrl || status?.lastUrl,
      });
      if (restoreUrl && seq === this.connectSeq) {
        await this.navigateTo(restoreUrl, { autoRestore: true });
      }
      await this.hud?.showIdle().catch(() => {});
    } catch (err) {
      if (seq !== this.connectSeq) return;
      this.connected = false;
      this.setStatusMessage(
        t('status.connectionFailed', { message: err instanceof Error ? err.message : String(err) }),
      );
      this.syncControls();
      this.previewSync.sync(false);
    }
  }

  private async refreshStatus(): Promise<BridgeStatus | null> {
    try {
      const switchToken = this.siteSwitch.stateToken();
      const prevSiteLabel = this.getSiteLabel();
      const st = await this.api.status();
      const sessionStateStale = this.siteSwitch.isStale(switchToken);
      this.connected = st.ok;
      if (!sessionStateStale) {
        this.siteLabel = st.activeProfileDisplay || st.activeProfile || '';
        this.bridgeUrlLabel = st.url;
        this.bridgeTitleLabel = st.title;
      }
      this.lastWhisperStatus = st;
      this.whisperLabel = this.formatWhisperStatusText(st);
      if (typeof st.showSttTime === 'boolean') {
        this.showSttTime = st.showSttTime;
      }
      if (typeof st.keepSiteConnected === 'boolean') {
        this.keepSiteConnected = st.keepSiteConnected;
      }
      if (typeof st.lastUrl === 'string') {
        this.lastUrl = st.lastUrl.trim();
      }
      if (typeof st.lastSttDurationMs === 'number' && Number.isFinite(st.lastSttDurationMs) && st.lastSttDurationMs >= 0) {
        this.lastSttDurationMs = st.lastSttDurationMs;
        this.lastSttProvider = st.lastSttProvider ?? st.sttProvider ?? this.sttProvider;
      }
      this.setStatusMessage(st.message);
      if (!sessionStateStale && Array.isArray(st.sessions)) {
        this.applySessionsPayload({
          sessions: st.sessions,
          activeSessionId: st.activeSessionId ?? st.sessionId ?? this.activeSessionId,
          maxSessions: st.maxSessions ?? this.maxSessions,
        });
      }
      this.syncControls();
      this.renderHistorySiteLabel();
      if (!sessionStateStale && this.getSiteLabel() !== prevSiteLabel) {
        void this.hud?.refreshHeader().catch(() => {});
        void this.hud?.refreshForHistoryScope().catch(() => {});
      }
      if (st.phase === 'sending' || st.phase === 'waiting' || st.phase === 'streaming') {
        this.beginMirrorPromptPolling();
      }
      this.activeMirrorSync().sync(false);
      if (st.authRequired) {
        await this.refreshAuth();
      } else {
        this.hideAuth();
      }
      return st;
    } catch (err) {
      this.connected = false;
      this.setStatusMessage(
        t('status.statusError', { message: err instanceof Error ? err.message : String(err) }),
      );
      this.syncControls();
      this.previewSync.sync(false);
      this.fullscreenSync.sync(false);
      return null;
    }
  }

  private applyPreviewBlob(blob: Blob, manual: boolean): Promise<boolean> {
    if (!blob || blob.size === 0) {
      return Promise.resolve(false);
    }
    const nextUrl = URL.createObjectURL(blob);
    const token = ++this.previewImgToken;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        if (!ok) URL.revokeObjectURL(nextUrl);
        resolve(ok);
      };
      const timeout = window.setTimeout(() => finish(false), 10_000);
      const pre = new Image();
      pre.onload = () => {
        if (token !== this.previewImgToken || (!manual && !this.fullscreenOpen && this.isAuthInteracting())) {
          finish(false);
          return;
        }
        const img = this.el<HTMLImageElement>('preview-img');
        const fsImg = this.el<HTMLImageElement>('fs-preview-img');
        const prevUrl = this.previewBlobUrl;
        this.previewBlobUrl = nextUrl;
        img.src = nextUrl;
        img.hidden = false;
        fsImg.src = nextUrl;
        fsImg.hidden = false;
        if (prevUrl && prevUrl !== nextUrl) {
          URL.revokeObjectURL(prevUrl);
        }
        finish(true);
      };
      pre.onerror = () => {
        finish(false);
      };
      pre.src = nextUrl;
    });
  }

  private sessionTabLabel(s: SessionSummary): string {
    const resolved = resolveSessionDisplayLabel(s, this.bookmarks);
    if (resolved) {
      return resolved;
    }
    const title = (s.title || '').trim();
    if (title) {
      return title.length > 18 ? `${title.slice(0, 17)}…` : title;
    }
    try {
      const host = new URL(s.url).hostname.replace(/^www\./i, '');
      return host || t('status.untitledTab');
    } catch {
      return t('status.untitledTab');
    }
  }

  private applySessionsPayload(payload: {
    sessions: SessionSummary[];
    activeSessionId: string | null;
    maxSessions: number;
  }): void {
    if (payload.activeSessionId !== this.activeSessionId) {
      this.resetMirrorZoom();
      this.cancelPicker();
      // Drop a previous-tab frame that is still decoding so it cannot paint over the new tab.
      this.previewImgToken += 1;
    }
    this.sessions = payload.sessions;
    this.activeSessionId = payload.activeSessionId;
    this.maxSessions = payload.maxSessions || 4;
    const active =
      this.sessions.find((s) => s.sessionId === this.activeSessionId) ??
      this.sessions.find((s) => s.active) ??
      null;
    if (active) {
      this.bridgeUrlLabel = active.url;
      this.bridgeTitleLabel = active.title;
      this.siteLabel = active.profileDisplay || active.profile || '';
      if (!isBlankBrowserUrl(active.url)) {
        this.lastUrl = active.url;
      }
      this.syncControls();
    }
    this.renderSessionTabs();
    this.renderHistorySiteLabel();
  }

  private renderTabPicker(pickerEl: HTMLElement, isOpen: boolean, closeFn: () => void): void {
    pickerEl.hidden = !isOpen;
    if (!isOpen) {
      pickerEl.textContent = '';
      return;
    }
    const validBookmarks = this.bookmarks.filter((b) => Boolean(b.url && b.url.trim()));
    pickerEl.textContent = '';

    const label = document.createElement('div');
    label.className = 'small muted tab-picker-title';
    label.textContent = `${t('tabs.openSitePrompt')} (${t('tabs.count', { count: this.sessions.length, max: this.maxSessions })})`;
    pickerEl.appendChild(label);

    if (validBookmarks.length > 0) {
      const list = document.createElement('div');
      list.className = 'tab-picker-list';
      for (const bm of validBookmarks) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-small tab-picker-bm';
        btn.textContent = bm.name;
        btn.addEventListener('click', () => {
          closeFn();
          void this.openSiteSession(bm.url);
        });
        list.appendChild(btn);
      }
      pickerEl.appendChild(list);
    }

    const form = document.createElement('form');
    form.className = 'inline-form tab-picker-form';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = 'https://example.com';
    const goBtn = document.createElement('button');
    goBtn.type = 'submit';
    goBtn.className = 'btn-primary btn-compact';
    goBtn.textContent = t('nav.go');
    form.appendChild(inp);
    form.appendChild(goBtn);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const url = inp.value.trim();
      if (!url) return;
      closeFn();
      void this.openSiteSession(url);
    });
    pickerEl.appendChild(form);
  }

  private renderSessionTabBar(container: HTMLElement, onToggleAdd: () => void): void {
    container.textContent = '';
    for (const s of this.sessions) {
      const isActive = s.sessionId === this.activeSessionId || s.active;
      const chip = document.createElement('div');
      chip.className = `session-tab${isActive ? ' session-tab-active' : ''}`;
      chip.dataset.sessionId = s.sessionId;

      const labelBtn = document.createElement('button');
      labelBtn.type = 'button';
      labelBtn.className = 'session-tab-btn';
      labelBtn.textContent = this.sessionTabLabel(s);
      labelBtn.title = s.url || s.title || s.sessionId;
      if (isActive) labelBtn.setAttribute('aria-current', 'true');
      labelBtn.addEventListener('click', () => {
        if (!isActive) {
          void this.switchToSession(s.sessionId);
        }
      });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'session-tab-close';
      closeBtn.textContent = '×';
      closeBtn.title = t('tabs.closeTitle');
      closeBtn.setAttribute('aria-label', t('tabs.closeTitle'));
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.closeSessionTab(s.sessionId);
      });

      chip.appendChild(labelBtn);
      chip.appendChild(closeBtn);
      container.appendChild(chip);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'session-tab-add';
    addBtn.textContent = '+';
    addBtn.title = t('tabs.addTitle');
    addBtn.setAttribute('aria-label', t('tabs.addTitle'));
    addBtn.addEventListener('click', onToggleAdd);
    container.appendChild(addBtn);
  }

  private renderSessionTabs(): void {
    const mainBar = this.root.querySelector<HTMLElement>('#session-tabs');
    if (mainBar) {
      this.renderSessionTabBar(mainBar, () => {
        this.tabPickerOpen = !this.tabPickerOpen;
        this.renderSessionTabs();
      });
    }
    const fsBar = this.root.querySelector<HTMLElement>('#fs-session-tabs');
    if (fsBar) {
      this.renderSessionTabBar(fsBar, () => {
        this.fsTabPickerOpen = !this.fsTabPickerOpen;
        this.renderSessionTabs();
      });
    }
    const mainPicker = this.root.querySelector<HTMLElement>('#tab-picker');
    if (mainPicker) {
      this.renderTabPicker(mainPicker, this.tabPickerOpen, () => {
        this.tabPickerOpen = false;
        this.renderSessionTabs();
      });
    }
    const fsPicker = this.root.querySelector<HTMLElement>('#fs-tab-picker');
    if (fsPicker) {
      this.renderTabPicker(fsPicker, this.fsTabPickerOpen, () => {
        this.fsTabPickerOpen = false;
        this.renderSessionTabs();
      });
    }
  }

  private openSiteSession(url: string, opts: { throwOnError?: boolean } = {}): Promise<boolean> {
    if (this.hud?.hasPendingConfirmation()) {
      this.hud.clearPendingConfirmation('cleared');
    }
    return this.siteSwitch.open(url, opts);
  }

  private switchToSession(sessionId: string, opts: { throwOnError?: boolean } = {}): Promise<boolean> {
    if (this.hud?.hasPendingConfirmation()) {
      this.hud.clearPendingConfirmation('cleared');
    }
    return this.siteSwitch.activate(sessionId, opts);
  }

  private async applySiteSwitchResult(res: OpenSessionResponse | SwitchSessionResponse): Promise<void> {
    this.resetMirrorZoom();
    this.applySessionsPayload(res);
    this.previewSync.reset();
    this.fullscreenSync.reset();
    this.setStatusMessage(t('status.openedTarget', { target: res.session.title || res.session.url }));
    this.syncControls();
    void this.hud?.refreshHeader().catch(() => {});
    void this.hud?.refreshForHistoryScope().catch(() => {});
    if (res.authRequired) {
      await this.refreshAuth();
    } else {
      this.hideAuth();
    }
    await this.activeMirrorSync().refreshAfterAction();
    await this.refreshHistory('manual');
  }

  private applyBridgeSessions(payload: SessionsResponse): void {
    const prevActive = this.activeSessionId;
    const prevSiteLabel = this.getSiteLabel();
    this.applySessionsPayload(payload);
    if (prevActive !== this.activeSessionId) {
      this.previewSync.reset();
      this.fullscreenSync.reset();
      void this.activeMirrorSync().refreshAfterAction();
      void this.refreshHistory('manual');
      void this.hud?.refreshHeader().catch(() => {});
      void this.hud?.refreshForHistoryScope().catch(() => {});
    } else if (this.getSiteLabel() !== prevSiteLabel) {
      void this.hud?.refreshHeader().catch(() => {});
      void this.hud?.refreshForHistoryScope().catch(() => {});
    }
  }

  private async closeSessionTab(sessionId: string): Promise<void> {
    try {
      const res = await this.api.closeSession(sessionId);
      this.applySessionsPayload(res);
      if (res.sessions.length === 0) {
        this.bridgeUrlLabel = '';
        this.bridgeTitleLabel = '';
        this.siteLabel = '';
        this.hideAuth();
        this.syncControls();
      } else {
        await this.activeMirrorSync().refreshAfterAction();
      }
      await this.refreshHistory('manual');
      void this.hud?.refreshHeader().catch(() => {});
      void this.hud?.refreshForHistoryScope().catch(() => {});
    } catch (err) {
      this.setStatusMessage(
        t('status.statusError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private openFullscreenMirror(): void {
    if (this.fullscreenOpen) return;
    this.fullscreenOpen = true;
    this.fsTabPickerOpen = false;
    this.el<HTMLElement>('mirror-overlay').hidden = false;
    document.body.classList.add('mirror-open');
    this.resetMirrorZoom();
    this.syncMirrorLayout();
    this.renderSessionTabs();
    this.previewSync.stop();
    this.fullscreenSync.sync(true);
  }

  private closeFullscreenMirror(): void {
    if (!this.fullscreenOpen) return;
    this.fullscreenOpen = false;
    this.fsTabPickerOpen = false;
    this.resetMirrorZoom();
    this.showMirrorKeyboard(false);
    this.fullscreenSync.stop();
    this.el<HTMLElement>('mirror-overlay').hidden = true;
    document.body.classList.remove('mirror-open');
    this.previewSync.sync(true);
  }

  private showMirrorKeyboard(open: boolean): void {
    this.fsKeyboardOpen = open;
    const bar = this.root.querySelector<HTMLElement>('#fs-kbd-bar');
    if (bar) bar.hidden = !open;
    const input = this.root.querySelector<HTMLInputElement>('#fs-kbd-input');
    if (open && input) {
      input.focus({ preventScroll: true });
    } else if (!open && input) {
      input.value = '';
      input.blur();
    }
    if (this.fullscreenOpen) {
      window.requestAnimationFrame(() => this.syncMirrorLayout());
    }
  }

  private showTapMarker(x: number, y: number): void {
    const marker = this.root.querySelector<HTMLElement>('#fs-tap-marker');
    if (!marker) return;
    marker.style.left = `${x}px`;
    marker.style.top = `${y}px`;
    marker.hidden = false;
    marker.classList.remove('tap-marker-pulse');
    void marker.offsetWidth;
    marker.classList.add('tap-marker-pulse');
    if (this.tapMarkerTimer !== null) {
      window.clearTimeout(this.tapMarkerTimer);
    }
    this.tapMarkerTimer = window.setTimeout(() => {
      this.tapMarkerTimer = null;
      marker.hidden = true;
    }, 650);
  }

  /** Untransformed client-space box of the fullscreen image (getBoundingClientRect would include the zoom transform). */
  private mirrorImageBox(): { left: number; top: number; width: number; height: number } | null {
    const stage = this.root.querySelector<HTMLElement>('#fs-stage');
    const img = this.root.querySelector<HTMLImageElement>('#fs-preview-img');
    if (!stage || !img || img.hidden || img.offsetWidth <= 0 || img.offsetHeight <= 0) return null;
    const stageRect = stage.getBoundingClientRect();
    return {
      left: stageRect.left + stage.clientLeft + img.offsetLeft,
      top: stageRect.top + stage.clientTop + img.offsetTop,
      width: img.offsetWidth,
      height: img.offsetHeight,
    };
  }

  private syncMirrorLayout(): void {
    const box = this.mirrorImageBox();
    if (!box) return;
    const img = this.el<HTMLImageElement>('fs-preview-img');
    this.mirrorZoom.setLayout({
      boxWidth: box.width,
      boxHeight: box.height,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
    });
    this.applyMirrorView();
  }

  private applyMirrorView(): void {
    const view = this.mirrorZoom.getView();
    const zoomed = view.scale > 1;
    const img = this.root.querySelector<HTMLImageElement>('#fs-preview-img');
    if (img) {
      img.style.transform =
        zoomed || view.panX !== 0 || view.panY !== 0
          ? `translate(${view.panX}px, ${view.panY}px) scale(${view.scale})`
          : '';
    }
    this.root.querySelector<HTMLElement>('#fs-stage')?.classList.toggle('is-zoomed', zoomed);
    const zoomOut = this.root.querySelector<HTMLButtonElement>('#btn-fs-zoom-out');
    if (zoomOut) zoomOut.disabled = !this.mirrorZoom.canZoomOut();
    const zoomIn = this.root.querySelector<HTMLButtonElement>('#btn-fs-zoom-in');
    if (zoomIn) zoomIn.disabled = !this.mirrorZoom.canZoomIn();
    const level = this.root.querySelector<HTMLButtonElement>('#btn-fs-zoom-reset');
    if (level) level.textContent = formatMirrorZoomPercent(view.scale);
  }

  private resetMirrorZoom(): void {
    this.mirrorZoom.reset();
    this.applyMirrorView();
  }

  private bindMirrorGestures(): void {
    const stage = this.el<HTMLElement>('fs-stage');
    if (!this.mirrorPointerMode) return;
    const local = (e: PointerEvent | WheelEvent): { x: number; y: number } | null => {
      const box = this.mirrorImageBox();
      return box ? { x: e.clientX - box.left, y: e.clientY - box.top } : null;
    };
    stage.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      this.syncMirrorLayout();
      const p = local(e);
      if (!p) return;
      e.preventDefault();
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        // pointer capture is best-effort
      }
      this.mirrorZoom.pointerDown(e.pointerId, p.x, p.y);
    });
    stage.addEventListener('pointermove', (e) => {
      const p = local(e);
      if (!p) return;
      const res = this.mirrorZoom.pointerMove(e.pointerId, p.x, p.y);
      if (res.kind === 'view') {
        e.preventDefault();
        this.applyMirrorView();
      }
    });
    stage.addEventListener('pointerup', (e) => {
      const p = local(e);
      const res = p
        ? this.mirrorZoom.pointerUp(e.pointerId, p.x, p.y)
        : this.mirrorZoom.pointerCancel(e.pointerId);
      if (res.kind === 'tap') {
        void this.handleMirrorImageTap(e.clientX, e.clientY);
      }
    });
    const cancel = (e: PointerEvent) => {
      this.mirrorZoom.pointerCancel(e.pointerId);
    };
    stage.addEventListener('pointercancel', cancel);
    stage.addEventListener('lostpointercapture', cancel);
    // Taps are dispatched from pointerup; swallow click/compat mouse clicks so nothing fires twice.
    stage.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
    stage.addEventListener(
      'touchmove',
      (e) => {
        if (e.cancelable) e.preventDefault();
      },
      { passive: false },
    );
    stage.addEventListener('gesturestart', (e) => e.preventDefault());
    stage.addEventListener('dragstart', (e) => e.preventDefault());
    stage.addEventListener(
      'wheel',
      (e) => {
        const p = local(e);
        if (!p) return;
        e.preventDefault();
        this.syncMirrorLayout();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
        this.mirrorZoom.wheel(e.deltaY * unit, p.x, p.y);
        this.applyMirrorView();
      },
      { passive: false },
    );
  }

  private async handleMirrorImageTap(clientX: number, clientY: number): Promise<void> {
    if (!this.connected) return;
    const img = this.el<HTMLImageElement>('fs-preview-img');
    const box = this.mirrorImageBox();
    if (!box) return;
    const mapped = mapZoomedTapToViewportCoords({
      clientX,
      clientY,
      rectLeft: box.left,
      rectTop: box.top,
      rectWidth: box.width,
      rectHeight: box.height,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      view: this.mirrorZoom.getView(),
    });
    if (!mapped) return;
    dispatchMirrorTap({
      pickerState: this.pickerState,
      coords: { x: mapped.x, y: mapped.y },
      onRemoteClick: (x, y) => {
        this.showTapMarker(mapped.markerX + img.offsetLeft, mapped.markerY + img.offsetTop);
        void this.executeRemoteClick(x, y);
      },
      onPickElement: (x, y) => {
        this.showTapMarker(mapped.markerX + img.offsetLeft, mapped.markerY + img.offsetTop);
        void this.handlePickerTap(x, y);
      },
    });
  }

  private async executeRemoteClick(x: number, y: number): Promise<void> {
    try {
      const res = await this.api.remoteClick(x, y, this.activeSessionId ?? undefined);
      if (res.editable) {
        this.showMirrorKeyboard(true);
      }
      void this.fullscreenSync.refreshAfterAction();
      if (res.authRequired) {
        void this.refreshAuth();
      }
    } catch (err) {
      this.setStatusMessage(
        t('status.previewError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private showInlineTapMarker(x: number, y: number): void {
    const marker = this.root.querySelector<HTMLElement>('#inline-tap-marker');
    if (!marker) return;
    marker.style.left = `${x}px`;
    marker.style.top = `${y}px`;
    marker.hidden = false;
    marker.classList.remove('tap-marker-pulse');
    void marker.offsetWidth;
    marker.classList.add('tap-marker-pulse');
    if (this.inlineTapMarkerTimer !== null) {
      window.clearTimeout(this.inlineTapMarkerTimer);
    }
    this.inlineTapMarkerTimer = window.setTimeout(() => {
      this.inlineTapMarkerTimer = null;
      marker.hidden = true;
    }, 650);
  }

  private showPickerToast(msg: string): void {
    this.pickerToastText = msg;
    this.renderPickerToast();
    if (this.pickerToastTimer !== null) {
      window.clearTimeout(this.pickerToastTimer);
    }
    this.pickerToastTimer = window.setTimeout(() => {
      this.pickerToastTimer = null;
      this.pickerToastText = '';
      this.renderPickerToast();
    }, 3000);
  }

  private renderPickerToast(): void {
    for (const id of ['inline-picker-toast', 'fs-picker-toast']) {
      const node = this.root.querySelector<HTMLElement>(`#${id}`);
      if (!node) continue;
      this.setTextIfChanged(node, this.pickerToastText);
      node.hidden = this.pickerToastText.length === 0;
    }
  }

  private togglePicker(target: ElementPickTarget): void {
    if (!this.connected) return;
    this.pickerReqSeq += 1;
    this.pickerState = toggleMirrorPicker(this.pickerState, target);
    this.renderPickerUi();
    if (this.fullscreenOpen) {
      window.requestAnimationFrame(() => this.syncMirrorLayout());
    }
  }

  private retryPicker(): void {
    this.pickerReqSeq += 1;
    this.pickerState = retryMirrorPick(this.pickerState);
    this.renderPickerUi();
  }

  private cancelPicker(): void {
    this.pickerReqSeq += 1;
    this.pickerState = cancelMirrorPicker();
    this.renderPickerUi();
  }

  private async handlePickerTap(x: number, y: number): Promise<void> {
    if (!this.connected || !shouldMirrorTapPick(this.pickerState)) return;
    const target = this.pickerState.target;
    const sessionAtStart = this.activeSessionId;
    const seq = ++this.pickerReqSeq;
    this.pickerState = beginMirrorPickRequest(this.pickerState);
    this.renderPickerUi();
    try {
      const res = await this.api.pickElement(x, y, target, this.activeSessionId ?? undefined);
      if (seq !== this.pickerReqSeq || this.activeSessionId !== sessionAtStart) return;
      if (!res || !res.ok) {
        this.pickerState = resolveMirrorPickFailure(
          this.pickerState,
          t('picker.pickFailed', { message: t('reply.detail.genericError') }),
        );
      } else {
        this.pickerState = resolveMirrorPickSuccess(this.pickerState, res);
      }
      this.renderPickerUi();
    } catch (err) {
      if (seq !== this.pickerReqSeq || this.activeSessionId !== sessionAtStart) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.pickerState = resolveMirrorPickFailure(
        this.pickerState,
        t('picker.pickFailed', { message: msg }),
      );
      this.renderPickerUi();
    }
  }

  private async savePickedElement(): Promise<void> {
    if (!this.pickerState.result || this.pickerState.phase === 'saving') return;
    const picked = this.pickerState.result;
    const sessionAtStart = this.activeSessionId;
    const seq = ++this.pickerReqSeq;
    this.pickerState = beginMirrorPickSave(this.pickerState);
    this.renderPickerUi();
    try {
      const saved = await this.api.saveCustomProfile(buildCustomProfileSavePayload(picked));
      if (seq !== this.pickerReqSeq || this.activeSessionId !== sessionAtStart) return;
      this.pickerState = resolveMirrorPickSaveSuccess();
      this.renderPickerUi();
      try {
        const profs = await this.api.getProfiles();
        this.profiles = profs.profiles;
        this.selectedProfile = profs.selected;
        this.renderProfiles();
      } catch {
        // profile list refresh is best-effort after a successful save
      }
      await this.refreshStatus();
      const targetLabel = t(picked.target === 'input' ? 'picker.targetInput' : 'picker.targetAnswer');
      const hostLabel = saved.profile.displayName || picked.host || saved.profile.name;
      const msg = t('picker.savedToast', { host: hostLabel, target: targetLabel });
      this.setStatusMessage(msg);
      this.showPickerToast(msg);
    } catch (err) {
      if (seq !== this.pickerReqSeq || this.activeSessionId !== sessionAtStart) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.pickerState = resolveMirrorPickSaveFailure(
        this.pickerState,
        t('picker.saveFailed', { message: msg }),
      );
      this.renderPickerUi();
    }
  }

  private renderPickerUi(): void {
    const state = this.pickerState;
    const active = isMirrorPickerActive(state);
    const busy = state.phase === 'loading' || state.phase === 'saving';
    const bannerVisible = state.phase === 'picking' || state.phase === 'loading';
    const panelVisible =
      state.phase === 'confirm' || state.phase === 'saving' || (state.phase === 'picking' && Boolean(state.error));

    const bannerText =
      state.phase === 'loading'
        ? t('picker.picking')
        : state.target === 'input'
          ? t('picker.bannerInput')
          : t('picker.bannerAnswer');

    const result = state.result;
    const rawPreview = result ? truncatePickPreview(result.previewText, 160) : '';
    const previewText = rawPreview || t('picker.emptyPreview');
    const selectorText = result?.selector ?? '';
    const matchesText = result ? t('picker.matchCount', { count: result.matchCount }) : '';
    const errorText = state.error ?? '';
    const saveLabel = state.phase === 'saving' ? t('picker.saving') : t('picker.save');

    for (const prefix of ['inline', 'fs'] as const) {
      const banner = this.root.querySelector<HTMLElement>(`#${prefix}-picker-banner`);
      if (banner) banner.hidden = !bannerVisible;
      this.setTextIfChanged(this.root.querySelector<HTMLElement>(`#${prefix}-picker-banner-text`), bannerText);
      const cancelBannerBtn = this.root.querySelector<HTMLButtonElement>(`#btn-${prefix}-picker-cancel`);
      if (cancelBannerBtn) cancelBannerBtn.disabled = state.phase === 'saving';

      const panel = this.root.querySelector<HTMLElement>(`#${prefix}-picker-panel`);
      if (panel) panel.hidden = !panelVisible;

      const previewEl = this.root.querySelector<HTMLElement>(`#${prefix}-picker-preview`);
      const selectorEl = this.root.querySelector<HTMLElement>(`#${prefix}-picker-selector`);
      const matchesEl = this.root.querySelector<HTMLElement>(`#${prefix}-picker-matches`);
      const hasResult = Boolean(result);
      if (previewEl) {
        this.setTextIfChanged(previewEl, hasResult ? previewText : '');
        previewEl.classList.toggle('muted', !rawPreview);
        const sec = previewEl.parentElement;
        if (sec) sec.hidden = !hasResult;
      }
      if (selectorEl) {
        this.setTextIfChanged(selectorEl, hasResult ? selectorText : '');
        const sec = selectorEl.closest<HTMLElement>('.picker-panel-section');
        if (sec) sec.hidden = !hasResult;
      }
      if (matchesEl) {
        this.setTextIfChanged(matchesEl, hasResult ? matchesText : '');
      }

      const errorEl = this.root.querySelector<HTMLElement>(`#${prefix}-picker-error`);
      if (errorEl) {
        this.setTextIfChanged(errorEl, errorText);
        errorEl.hidden = errorText.length === 0;
      }

      const saveBtn = this.root.querySelector<HTMLButtonElement>(`#btn-${prefix}-picker-save`);
      if (saveBtn) {
        this.setTextIfChanged(saveBtn, saveLabel);
        saveBtn.hidden = !hasResult;
        saveBtn.disabled = !hasResult || busy;
      }

      const retryBtn = this.root.querySelector<HTMLButtonElement>(`#btn-${prefix}-picker-retry`);
      if (retryBtn) {
        retryBtn.disabled = busy;
      }

      const panelCancelBtn = this.root.querySelector<HTMLButtonElement>(`#btn-${prefix}-picker-panel-cancel`);
      if (panelCancelBtn) {
        panelCancelBtn.disabled = state.phase === 'saving';
      }
    }

    const answerBtns = [
      this.root.querySelector<HTMLButtonElement>('#btn-pick-answer'),
      this.root.querySelector<HTMLButtonElement>('#btn-fs-pick-answer'),
    ];
    for (const btn of answerBtns) {
      if (!btn) continue;
      btn.classList.toggle('is-active', active && state.target === 'response');
      btn.disabled = !this.connected || busy;
    }

    const inputBtns = [
      this.root.querySelector<HTMLButtonElement>('#btn-pick-input'),
      this.root.querySelector<HTMLButtonElement>('#btn-fs-pick-input'),
    ];
    for (const btn of inputBtns) {
      if (!btn) continue;
      btn.classList.toggle('is-active', active && state.target === 'input');
      btn.disabled = !this.connected || busy;
    }

    const previewWrap = this.root.querySelector<HTMLElement>('#status-card .preview-wrap');
    if (previewWrap) previewWrap.classList.toggle('is-picking', active);
    const fsStage = this.root.querySelector<HTMLElement>('#fs-stage');
    if (fsStage) fsStage.classList.toggle('is-picking', active);

    this.renderPickerToast();

    const fsChromeVisible = bannerVisible || panelVisible;
    if (fsChromeVisible !== this.lastFsPickerChromeVisible) {
      this.lastFsPickerChromeVisible = fsChromeVisible;
      if (this.fullscreenOpen) {
        window.requestAnimationFrame(() => this.syncMirrorLayout());
      }
    }
  }

  private async submitMirrorKeyboardText(): Promise<void> {
    const input = this.root.querySelector<HTMLInputElement>('#fs-kbd-input');
    if (!input) return;
    const text = input.value;
    // Clear immediately so sensitive inputs (passwords/2FA) never linger in DOM
    input.value = '';
    if (!text) {
      await this.sendRemoteKey('Enter');
      return;
    }
    try {
      await this.api.remoteType(text, this.activeSessionId ?? undefined);
      void this.fullscreenSync.refreshAfterAction();
    } catch (err) {
      this.setStatusMessage(
        t('status.previewError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private async sendRemoteKey(key: string): Promise<void> {
    try {
      await this.api.remoteKey(key, this.activeSessionId ?? undefined);
      void this.fullscreenSync.refreshAfterAction();
    } catch (err) {
      this.setStatusMessage(
        t('status.previewError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private async sendRemoteScroll(deltaY: number): Promise<void> {
    try {
      await this.api.remoteScroll(deltaY, 0, this.activeSessionId ?? undefined);
      void this.fullscreenSync.refreshAfterAction();
    } catch (err) {
      this.setStatusMessage(
        t('status.previewError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private async navigateTo(url: string, opts?: { autoRestore?: boolean }): Promise<void> {
    try {
      const res = await this.api.navigate(url, opts);
      this.bridgeUrlLabel = res.url;
      this.bridgeTitleLabel = res.title;
      this.siteLabel = res.activeProfileDisplay || res.activeProfile || '';
      if (!isBlankBrowserUrl(res.url)) {
        this.lastUrl = res.url;
      }
      this.setStatusMessage(t('status.openedTarget', { target: res.title || res.url }));
      this.syncControls();
      void this.hud?.refreshHeader().catch(() => {});
      void this.hud?.refreshForHistoryScope().catch(() => {});
      if (res.authRequired) {
        await this.refreshAuth();
      } else {
        this.hideAuth();
      }
      await this.previewSync.refreshAfterAction();
    } catch (err) {
      this.setStatusMessage(
        t('status.navigateFailed', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private renderProfiles(): void {
    const sel = this.el<HTMLSelectElement>('profile-select');
    const options = [
      `<option value="auto"${this.selectedProfile === 'auto' ? ' selected' : ''}>${esc(t('profile.autoOption'))}</option>`,
      ...this.profiles.map(
        (p) =>
          `<option value="${esc(p.name)}"${this.selectedProfile === p.name ? ' selected' : ''}>${esc(
            p.isCustom ? t('profile.customOption', { name: p.displayName }) : p.displayName,
          )}</option>`,
      ),
    ];
    sel.innerHTML = options.join('');
  }

  private resetBookmarkForm(): void {
    this.editingBookmarkIndex = null;
    this.el<HTMLInputElement>('bm-name').value = '';
    this.el<HTMLInputElement>('bm-url').value = '';
    this.el<HTMLButtonElement>('bm-save-btn').textContent = t('bookmarks.addButton');
    this.el<HTMLButtonElement>('bm-cancel-btn').hidden = true;
    this.el<HTMLElement>('bm-editor-summary').textContent = t('bookmarks.editorSummary');
  }

  private renderBookmarks(): void {
    const box = this.el<HTMLElement>('bookmarks-list');
    const editLabel = esc(t('bookmarks.editButton'));
    const deleteTitle = esc(t('bookmarks.deleteTitle'));
    box.innerHTML = this.bookmarks
      .map(
        (bm, idx) => `
          <div class="bm-row">
            <button type="button" class="btn-bm" data-idx="${idx}" ${bm.url ? '' : 'disabled'}>
              ${esc(bm.name)}
            </button>
            <button type="button" class="btn-edit" data-edit="${idx}" title="${editLabel}">${editLabel}</button>
            <button type="button" class="btn-del" data-del="${idx}" title="${deleteTitle}">x</button>
          </div>`,
      )
      .join('');
    box.querySelectorAll<HTMLButtonElement>('.btn-bm').forEach((btn) => {
      btn.addEventListener('click', () => {
        const bm = this.bookmarks[Number(btn.dataset.idx)];
        if (bm?.url) {
          this.el<HTMLInputElement>('nav-url').value = bm.url;
          void this.openSiteSession(bm.url);
        }
      });
    });
    box.querySelectorAll<HTMLButtonElement>('.btn-edit').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.edit);
        const bm = this.bookmarks[idx];
        if (!bm) return;
        this.editingBookmarkIndex = idx;
        this.el<HTMLInputElement>('bm-name').value = bm.name;
        this.el<HTMLInputElement>('bm-url').value = bm.url;
        this.el<HTMLButtonElement>('bm-save-btn').textContent = t('bookmarks.saveButton');
        this.el<HTMLButtonElement>('bm-cancel-btn').hidden = false;
        this.el<HTMLElement>('bm-editor-summary').textContent = t('bookmarks.editingSummary', { name: bm.name });
        this.el<HTMLDetailsElement>('bm-editor').open = true;
        this.el<HTMLInputElement>('bm-url').focus();
      });
    });
    box.querySelectorAll<HTMLButtonElement>('.btn-del').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.del);
        if (this.editingBookmarkIndex === idx) {
          this.resetBookmarkForm();
        }
        const next = this.bookmarks.filter((_, i) => i !== idx);
        void this.api.saveBookmarks(next).then((res) => {
          this.bookmarks = res.bookmarks;
          this.renderBookmarks();
          this.renderSessionTabs();
          this.renderHistorySiteLabel();
          this.renderedHistorySig = '';
          this.renderHistoryList();
          if (this.connected) {
            void this.refreshStatus().then(() => {
              void this.hud?.refreshHeader().catch(() => {});
              void this.hud?.refreshForHistoryScope().catch(() => {});
            });
          } else {
            void this.hud?.refreshHeader().catch(() => {});
            void this.hud?.refreshForHistoryScope().catch(() => {});
          }
        });
      });
    });
  }

  private authFormSig = '';
  private authImgSrc = '';
  private authImgToken = 0;

  private isAuthInteracting(): boolean {
    const a = document.activeElement;
    return (
      !!a &&
      (a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement || a instanceof HTMLSelectElement) &&
      this.el<HTMLElement>('auth-card').contains(a)
    );
  }

  private hideAuth(): void {
    this.authState = null;
    const card = this.el<HTMLElement>('auth-card');
    if (card.hidden) return;
    card.hidden = true;
    this.authImgToken += 1; // invalidate pending preloads
    this.authFormSig = '';
    this.authImgSrc = '';
    this.el<HTMLFormElement>('auth-form').innerHTML = '';
  }

  private formatAuthKind(kind: AuthStateResponse['kind']): string {
    switch (kind) {
      case 'login':
        return t('auth.kind.login');
      case 'password':
        return t('auth.kind.password');
      case 'otp':
        return t('auth.kind.otp');
      case 'captcha':
        return t('auth.kind.captcha');
      case 'other':
        return t('auth.kind.other');
      default:
        return t('auth.kind.unknown');
    }
  }

  private async refreshAuth(force = false): Promise<void> {
    try {
      const st = await this.api.getAuthState(this.activeSessionId ?? undefined);
      this.authState = st;
      const card = this.el<HTMLElement>('auth-card');
      if (!st.required) {
        this.hideAuth();
        await this.hud?.showIdle().catch(() => {});
        return;
      }
      card.hidden = false;
      this.el<HTMLElement>('auth-kind').textContent =
        st.kind === 'captcha'
          ? t('auth.captchaNotice')
          : t('auth.detectedNotice', { kind: this.formatAuthKind(st.kind) });

      // Update screenshot only when changed, never while the user is typing
      // (avoids layout shift / scroll jumps), and swap only after preload.
      const img = this.el<HTMLImageElement>('auth-img');
      if (st.screenshot) {
        if (st.screenshot !== this.authImgSrc && (force || !this.isAuthInteracting())) {
          const next = st.screenshot;
          const token = ++this.authImgToken;
          const pre = new Image();
          pre.onload = () => {
            if (token !== this.authImgToken || card.hidden) return; // stale
            if (!force && this.isAuthInteracting()) return;
            this.authImgSrc = next;
            img.src = next;
            img.hidden = false;
          };
          pre.src = next;
        }
      } else {
        this.authImgToken += 1;
        img.hidden = true;
        this.authImgSrc = '';
      }

      const form = this.el<HTMLFormElement>('auth-form');
      if (st.kind === 'captcha' || st.fields.length === 0) {
        if (this.authFormSig !== '') {
          this.authFormSig = '';
          form.innerHTML = '';
        }
        return;
      }
      const sig = authFieldsSignature(st.fields);
      if (sig === this.authFormSig && form.childElementCount > 0) {
        return; // unchanged: keep existing inputs, focus and typed text
      }
      this.authFormSig = sig;
      form.innerHTML =
        st.fields
          .map((f) => {
            const inputType = f.type === 'password' ? 'password' : f.type === 'email' ? 'email' : 'text';
            const modeAttr = f.type === 'otp' ? ' inputmode="numeric"' : '';
            return `
              <label>
                ${esc(f.label)}
                <input type="${inputType}" data-auth-id="${esc(f.id)}" autocomplete="off"${modeAttr} />
              </label>`;
          })
          .join('') + `<button type="submit" class="btn-primary">${esc(t('auth.submitOnce'))}</button>`;

      form.onsubmit = (e) => {
        e.preventDefault();
        const values: Record<string, string> = {};
        const inputs = form.querySelectorAll<HTMLInputElement>('input[data-auth-id]');
        inputs.forEach((inp) => {
          const id = inp.dataset.authId;
          if (id) values[id] = inp.value;
          // Clear DOM input immediately (zero-persistence relay)
          inp.value = '';
        });
        void this.api
          .submitAuth(values, 'submit', this.activeSessionId ?? undefined)
          .then((res) => {
            if (!res.auth.required) {
              this.hideAuth();
              this.setStatusMessage(t('auth.completed'));
              void this.hud?.showIdle().catch(() => {});
            } else {
              void this.refreshAuth();
            }
            void this.activeMirrorSync().refreshAfterAction();
          })
          .catch((err) => {
            this.setStatusMessage(
              t('auth.submitFailed', { message: err instanceof Error ? err.message : String(err) }),
            );
          })
          .finally(() => {
            for (const k of Object.keys(values)) {
              values[k] = '';
              delete values[k];
            }
          });
      };
    } catch (err) {
      this.setStatusMessage(
        t('auth.stateError', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private setTextIfChanged(node: HTMLElement | null, text: string): void {
    if (node && node.textContent !== text) {
      node.textContent = text;
    }
  }

  private renderReplyCard(): void {
    const state = this.replyState;
    const badge = this.root.querySelector<HTMLElement>('#reply-state-badge');
    if (badge) {
      const badgeClass =
        state.status === 'done'
          ? 'badge badge-on'
          : state.status === 'sending' || state.status === 'progress'
            ? 'badge badge-progress'
            : state.status === 'auth_required'
              ? 'badge badge-warn'
              : state.status === 'error'
                ? 'badge badge-off'
                : 'badge badge-idle';
      this.setTextIfChanged(badge, this.pendingConfirmationTranscript !== null ? t('confirm.statusBadge') : state.statusLabel);
      if (badge.className !== badgeClass) badge.className = badgeClass;
    }

    const detailEl = this.root.querySelector<HTMLElement>('#reply-status-detail');
    this.setTextIfChanged(detailEl, state.statusDetail);

    const metaEl = this.root.querySelector<HTMLElement>('#reply-meta');
    if (metaEl) {
      const metaText = formatReplyMeta(state);
      this.setTextIfChanged(metaEl, metaText);
      const shouldHide = metaText.length === 0;
      if (metaEl.hidden !== shouldHide) metaEl.hidden = shouldHide;
    }

    const promptEl = this.root.querySelector<HTMLElement>('#reply-prompt');
    if (promptEl) {
      const displayPrompt =
        this.pendingConfirmationTranscript !== null ? this.pendingConfirmationTranscript : state.prompt;
      const hasPrompt = displayPrompt.trim().length > 0;
      const promptText = hasPrompt
        ? displayPrompt
        : state.status === 'sending' || state.status === 'progress'
          ? t('reply.promptInProgress')
          : t('reply.noPromptYet');
      this.setTextIfChanged(promptEl, promptText);
      promptEl.classList.toggle('muted', !hasPrompt);
    }

    const confirmBar = this.root.querySelector<HTMLElement>('#confirm-prompt-bar');
    const confirmActive = this.pendingConfirmationTranscript !== null;
    if (confirmBar && confirmBar.hidden === confirmActive) {
      confirmBar.hidden = !confirmActive;
    }
    const confirmYesBtn = this.root.querySelector<HTMLButtonElement>('#btn-confirm-send-yes');
    if (confirmYesBtn) {
      const yesLabel =
        confirmActive &&
        this.pendingConfirmationCountdownSec !== null &&
        this.pendingConfirmationCountdownSec > 0
          ? `${t('hud.confirm.yes')} (${this.pendingConfirmationCountdownSec}s)`
          : t('hud.confirm.yes');
      this.setTextIfChanged(confirmYesBtn, yesLabel);
      const disabled = !confirmActive || this.pendingConfirmationBusy;
      if (confirmYesBtn.disabled !== disabled) confirmYesBtn.disabled = disabled;
    }
    const confirmNoBtn = this.root.querySelector<HTMLButtonElement>('#btn-confirm-send-no');
    if (confirmNoBtn) {
      const disabled = !confirmActive || this.pendingConfirmationBusy;
      if (confirmNoBtn.disabled !== disabled) confirmNoBtn.disabled = disabled;
    }

    const copyBtn = this.root.querySelector<HTMLButtonElement>('#btn-copy-reply');
    if (copyBtn) {
      const disabled = state.answer.trim().length === 0;
      if (copyBtn.disabled !== disabled) copyBtn.disabled = disabled;
    }

    const replyBox = this.root.querySelector<HTMLPreElement>('#prompt-reply');
    if (replyBox) {
      const hasAnswer = state.answer.length > 0;
      const nextBodyText = hasAnswer
        ? state.answer
        : state.status === 'sending' || state.status === 'progress'
          ? state.statusDetail || t('reply.detail.waitingForReply')
          : state.status === 'auth_required'
            ? t('reply.detail.authRequired')
            : state.status === 'error'
              ? state.statusDetail || t('reply.body.requestFailed')
              : t('reply.body.empty');
      const prevText = replyBox.textContent ?? '';
      if (prevText !== nextBodyText) {
        const prevScrollTop = replyBox.scrollTop;
        const grewInPlace = prevText.length > 0 && nextBodyText.startsWith(prevText);
        const continuingStreamAnswer =
          this.lastRenderedReplyHadAnswer &&
          hasAnswer &&
          this.lastRenderedReplyStatus === 'progress' &&
          (state.status === 'progress' || state.status === 'done') &&
          state.origin !== 'history';
        replyBox.textContent = nextBodyText;
        if (grewInPlace || continuingStreamAnswer) {
          replyBox.scrollTop = prevScrollTop;
        } else if (hasAnswer) {
          replyBox.scrollTop = 0;
        }
      }
      replyBox.classList.toggle('reply-box-placeholder', !hasAnswer);
      this.lastRenderedReplyStatus = state.status;
      this.lastRenderedReplyHadAnswer = hasAnswer;
    }

    const hudDisplay = getHudPageDisplay(state.pages, state.pageIndex);
    const pageLabel = this.root.querySelector<HTMLElement>('#hud-page-label');
    this.setTextIfChanged(pageLabel, hudDisplay.label);

    const prevBtn = this.root.querySelector<HTMLButtonElement>('#btn-hud-prev');
    if (prevBtn && prevBtn.disabled !== !hudDisplay.canPrev) {
      prevBtn.disabled = !hudDisplay.canPrev;
    }

    const nextBtn = this.root.querySelector<HTMLButtonElement>('#btn-hud-next');
    if (nextBtn && nextBtn.disabled !== !hudDisplay.canNext) {
      nextBtn.disabled = !hudDisplay.canNext;
    }

    const hudBox = this.root.querySelector<HTMLPreElement>('#hud-preview-box');
    if (hudBox) {
      const hasPages = hudDisplay.total > 0;
      const hudText = hasPages
        ? hudDisplay.text
        : state.status === 'sending' || state.status === 'progress'
          ? state.statusDetail || t('reply.detail.waitingForReply')
          : t('reply.hudPreview.empty');
      this.setTextIfChanged(hudBox, hudText);
      hudBox.classList.toggle('reply-box-placeholder', !hasPages);
    }

    this.updateHistorySelectionHighlight();
  }

  private showCopyFeedback(msg: string): void {
    const el = this.root.querySelector<HTMLElement>('#reply-copy-feedback');
    this.setTextIfChanged(el, msg);
    if (this.copyFeedbackTimer !== null) {
      window.clearTimeout(this.copyFeedbackTimer);
    }
    this.copyFeedbackTimer = window.setTimeout(() => {
      this.copyFeedbackTimer = null;
      this.setTextIfChanged(this.root.querySelector<HTMLElement>('#reply-copy-feedback'), '');
    }, 2500);
  }

  private async copyTextToClipboard(text: string): Promise<boolean> {
    const res = await copyTextWithFallback(text, {
      clipboardWriteText:
        navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
          ? (value) => navigator.clipboard.writeText(value)
          : null,
      execCommandCopy: (value) => this.execCommandCopyFallback(value),
    });
    return res.ok;
  }

  private execCommandCopyFallback(text: string): boolean {
    // Fallback 1: offscreen <pre> + Selection range (does not steal focus or jump scroll)
    try {
      const pre = document.createElement('pre');
      pre.style.position = 'fixed';
      pre.style.top = '0';
      pre.style.left = '0';
      pre.style.width = '1px';
      pre.style.height = '1px';
      pre.style.overflow = 'hidden';
      pre.style.opacity = '0';
      pre.style.pointerEvents = 'none';
      pre.style.whiteSpace = 'pre-wrap';
      pre.setAttribute('aria-hidden', 'true');
      pre.textContent = text;
      document.body.appendChild(pre);

      const sel = window.getSelection();
      const savedRanges: Range[] = [];
      if (sel) {
        for (let i = 0; i < sel.rangeCount; i += 1) {
          savedRanges.push(sel.getRangeAt(i).cloneRange());
        }
        const range = document.createRange();
        range.selectNodeContents(pre);
        sel.removeAllRanges();
        sel.addRange(range);
      }

      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;

      if (sel) {
        sel.removeAllRanges();
        for (const r of savedRanges) {
          sel.addRange(r);
        }
      }
      pre.remove();
      if (ok) return true;
    } catch {
      // Fall through to textarea fallback
    }

    // Fallback 2: offscreen readonly <textarea> for Android WebView compatibility
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      return false;
    }
    const prevFocus = active instanceof HTMLElement ? active : null;
    try {
      const ta = document.createElement('textarea');
      ta.readOnly = true;
      ta.value = text;
      ta.setAttribute('aria-hidden', 'true');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.width = '1px';
      ta.style.height = '1px';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      ta.style.fontSize = '16px';
      document.body.appendChild(ta);

      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      prevFocus?.focus({ preventScroll: true });
      return ok;
    } catch {
      prevFocus?.focus({ preventScroll: true });
      return false;
    }
  }

  private showHistoryNotice(msg: string): void {
    this.historyNoticeText = msg;
    const el = this.root.querySelector<HTMLElement>('#history-notice');
    this.setTextIfChanged(el, msg);
    if (this.historyNoticeTimer !== null) {
      window.clearTimeout(this.historyNoticeTimer);
    }
    this.historyNoticeTimer = window.setTimeout(() => {
      this.historyNoticeTimer = null;
      this.historyNoticeText = '';
      this.setTextIfChanged(this.root.querySelector<HTMLElement>('#history-notice'), '');
    }, 2200);
  }

  private renderHistorySiteLabel(): void {
    const label = this.root.querySelector<HTMLElement>('#history-site-label');
    if (!label) return;
    const title = formatHistoryScopeTitle({
      scope: this.cfg.historyScope,
      siteLabel: this.siteLabel,
      url: this.bridgeUrlLabel,
      bookmarks: this.bookmarks,
    });
    label.textContent = title;
    label.hidden = title.length === 0;
  }

  private openClearHistoryConfirm(): void {
    if (!this.connected) return;
    this.clearHistoryConfirmOpen = true;
    const bar = this.root.querySelector<HTMLElement>('#history-clear-confirm');
    const text = this.root.querySelector<HTMLElement>('#history-clear-confirm-text');
    if (text) {
      text.textContent = resolveClearHistoryConfirmMessage({
        scope: this.cfg.historyScope,
        siteLabel: this.siteLabel,
        url: this.bridgeUrlLabel,
        bookmarks: this.bookmarks,
      });
    }
    if (bar) bar.hidden = false;
  }

  private closeClearHistoryConfirm(): void {
    this.clearHistoryConfirmOpen = false;
    const bar = this.root.querySelector<HTMLElement>('#history-clear-confirm');
    if (bar) bar.hidden = true;
  }

  private openDeleteHistoryDialog(item: HistoryItem): void {
    this.pendingDeleteHistoryId = item.id;
    const dialog = this.root.querySelector<HTMLElement>('#history-delete-dialog');
    const preview = this.root.querySelector<HTMLElement>('#history-delete-dialog-preview');
    if (preview) {
      const promptText = (item.prompt ?? '').replace(/\s+/g, ' ').trim() || t('history.emptyQuestion');
      preview.textContent = promptText;
    }
    if (dialog) {
      dialog.hidden = false;
    }
    this.root.querySelector<HTMLButtonElement>('#btn-delete-history-no')?.focus({ preventScroll: true });
  }

  private closeDeleteHistoryDialog(): void {
    this.pendingDeleteHistoryId = null;
    const dialog = this.root.querySelector<HTMLElement>('#history-delete-dialog');
    if (dialog) {
      dialog.hidden = true;
    }
  }

  private async executeClearHistory(): Promise<void> {
    this.closeClearHistoryConfirm();
    this.closeDeleteHistoryDialog();
    try {
      const opts = resolveHistoryRequestOpts(
        this.cfg.historyScope,
        this.bridgeUrlLabel,
        this.activeSessionId,
      );
      await this.api.clearHistory(opts);
      this.expandedHistoryIds.clear();
      this.showHistoryNotice(t('history.cleared'));
      await this.refreshHistory('manual');
      void this.hud?.syncHistoryFromExternal(this.history).catch(() => {});
    } catch (err) {
      this.showHistoryNotice(
        t('history.deleteFailed', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private async executeSetHistoryItemHidden(id: string, hidden: boolean): Promise<void> {
    try {
      await this.api.setHistoryItemHidden(id, hidden);
      this.showHistoryNotice(t(hidden ? 'hud.history.hiddenNotice' : 'history.restored'));
      await this.refreshHistory('manual');
      void this.hud?.syncHistoryFromExternal(this.history).catch(() => {});
    } catch (err) {
      this.showHistoryNotice(
        t('history.restoreFailed', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private async executeDeleteHistoryItem(id: string): Promise<void> {
    try {
      await this.api.deleteHistoryItem(id);
      this.closeDeleteHistoryDialog();
      this.expandedHistoryIds.delete(id);
      this.showHistoryNotice(t('history.deleted'));
      await this.refreshHistory('manual');
      void this.hud?.syncHistoryFromExternal(this.history).catch(() => {});
    } catch (err) {
      this.closeDeleteHistoryDialog();
      this.showHistoryNotice(
        t('history.deleteFailed', { message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  private selectHistoryItem(item: HistoryItem): void {
    this.replyMutationSeq += 1;
    this.replyState = selectHistoryReply(this.replyState, item);
    this.renderReplyCard();
  }

  private updateHistorySelectionHighlight(): void {
    const activeId = this.replyState.historyId;
    const folders = this.root.querySelectorAll<HTMLElement>('#history-list .history-folder');
    folders.forEach((folder) => {
      const id = folder.dataset.historyId ?? '';
      const isSelected = Boolean(activeId && id === activeId);
      const isExpanded = this.expandedHistoryIds.has(id);
      folder.classList.toggle('history-item-active', isSelected);
      folder.classList.toggle('history-folder-open', isExpanded);
      const toggle = folder.querySelector<HTMLButtonElement>('.history-item-toggle');
      if (toggle) {
        toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
        if (isSelected) {
          toggle.setAttribute('aria-current', 'true');
        } else {
          toggle.removeAttribute('aria-current');
        }
        const chevron = toggle.querySelector<HTMLElement>('.history-chevron');
        if (chevron) chevron.textContent = isExpanded ? '▾' : '▸';
      }
      const body = folder.querySelector<HTMLElement>('.history-item-body');
      if (body) body.hidden = !isExpanded;
    });
  }

  private renderHistoryList(): void {
    const box = this.el<HTMLElement>('history-list');
    this.renderHistorySiteLabel();
    const visible = getWebViewHistoryItems(this.history, this.cfg.historyLimit);
    const clearBtn = this.root.querySelector<HTMLButtonElement>('#btn-clear-history');
    if (clearBtn) clearBtn.disabled = !this.connected || visible.length === 0;
    this.expandedHistoryIds = pruneExpandedHistoryIds(
      this.expandedHistoryIds,
      visible.map((it) => it.id),
    );
    if (this.pendingDeleteHistoryId && !visible.some((it) => it.id === this.pendingDeleteHistoryId)) {
      this.closeDeleteHistoryDialog();
    }
    if (visible.length === 0) {
      if (this.renderedHistorySig !== '__empty__') {
        this.renderedHistorySig = '__empty__';
        box.textContent = '';
        const p = document.createElement('p');
        p.className = 'muted small';
        p.textContent = t('history.empty');
        box.appendChild(p);
      }
      return;
    }

    const scopeKey = this.cfg.historyScope;
    const siteKey = scopeKey === 'site' ? this.bridgeUrlLabel : '';
    const sig = `${this.cfg.historyLimit}|${scopeKey}|${siteKey}\n${visible
      .map(
        (it, idx) =>
          `${idx + 1}|${it.id}|${it.ts}|${it.hidden ? 1 : 0}|${resolveHistoryBookmarkName(it, this.bookmarks)}|${it.siteLabel ?? ''}|${it.prompt.length}|${it.answer.length}`,
      )
      .join('\n')}`;
    if (sig === this.renderedHistorySig && box.childElementCount === visible.length) {
      this.updateHistorySelectionHighlight();
      return;
    }
    this.renderedHistorySig = sig;

    const frag = document.createDocumentFragment();
    for (let i = 0; i < visible.length; i += 1) {
      const it = visible[i]!;
      const rowParts = formatWebViewHistoryRow(it, i + 1, this.bookmarks, t('history.emptyQuestion'));
      const isExpanded = this.expandedHistoryIds.has(it.id);
      const folder = document.createElement('div');
      folder.className = `history-folder${isExpanded ? ' history-folder-open' : ''}${rowParts.hidden ? ' history-folder-hidden' : ''}`;
      folder.dataset.historyId = it.id;
      folder.dataset.historyHidden = rowParts.hidden ? '1' : '0';

      const headerRow = document.createElement('div');
      headerRow.className = 'history-row-header';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'history-item-toggle';
      toggle.dataset.historyId = it.id;
      toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

      const chevron = document.createElement('span');
      chevron.className = 'history-chevron';
      chevron.setAttribute('aria-hidden', 'true');
      chevron.textContent = isExpanded ? '▾' : '▸';

      const promptRow = document.createElement('span');
      promptRow.className = 'history-item-prompt';

      const numSpan = document.createElement('span');
      numSpan.className = 'history-item-num';
      numSpan.textContent = `${rowParts.indexLabel} `;
      promptRow.appendChild(numSpan);

      if (rowParts.hidden) {
        const hiddenBadge = document.createElement('span');
        hiddenBadge.className = 'history-hidden-badge';
        hiddenBadge.textContent = rowParts.hiddenBadge;
        promptRow.appendChild(hiddenBadge);
      }

      if (rowParts.siteName) {
        const siteSpan = document.createElement('span');
        siteSpan.className = 'history-item-site';
        siteSpan.textContent = rowParts.siteName;
        promptRow.appendChild(siteSpan);
        promptRow.appendChild(document.createTextNode('  '));
      }

      const textSpan = document.createElement('span');
      textSpan.className = 'history-item-text';
      textSpan.textContent = rowParts.promptText;
      promptRow.appendChild(textSpan);

      toggle.appendChild(chevron);
      toggle.appendChild(promptRow);

      const actions = document.createElement('div');
      actions.className = 'history-row-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-small history-action-btn';
      copyBtn.textContent = t('action.copy');
      copyBtn.disabled = !(it.answer && it.answer.trim());
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const value = it.answer || '';
        if (!value.trim()) return;
        void this.copyTextToClipboard(value).then((ok) => {
          const label = ok ? t('reply.copySuccess') : t('reply.copyFailed');
          copyBtn.textContent = ok ? t('reply.copySuccess') : t('action.copy');
          this.showHistoryNotice(label);
          window.setTimeout(() => {
            copyBtn.textContent = t('action.copy');
          }, 1800);
        });
      });

      actions.appendChild(copyBtn);

      if (rowParts.hidden) {
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'btn-small history-action-btn history-restore-btn';
        restoreBtn.textContent = t('history.restore');
        restoreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.executeSetHistoryItemHidden(it.id, false);
        });
        actions.appendChild(restoreBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-small history-action-btn btn-danger-subtle';
      delBtn.textContent = t('history.delete');
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openDeleteHistoryDialog(it);
      });

      actions.appendChild(delBtn);

      headerRow.appendChild(toggle);
      headerRow.appendChild(actions);

      const body = document.createElement('div');
      body.className = 'history-item-body';
      body.hidden = !isExpanded;

      const meta = document.createElement('div');
      meta.className = 'small muted history-item-meta';
      const sourcesSuffix =
        it.sources !== null && it.sources > 0 ? ` · ${t('reply.meta.sources', { count: it.sources })}` : '';
      const displaySite =
        resolveHistoryBookmarkName(it, this.bookmarks) ||
        resolveDisplaySiteLabel({
          siteLabel: it.profile === 'generic' ? '' : it.profile,
          url: it.url,
          bookmarks: this.bookmarks,
        }) ||
        it.profile;
      meta.textContent = `${displaySite} · ${formatHistoryTime(it.ts)}${sourcesSuffix}`;

      const answerEl = document.createElement('pre');
      answerEl.className = 'history-item-answer';
      answerEl.textContent = it.answer || t('reply.emptyAnswer');

      body.appendChild(meta);
      body.appendChild(answerEl);

      toggle.addEventListener('click', () => {
        this.expandedHistoryIds = toggleExpandedHistoryId(this.expandedHistoryIds, it.id);
        const expanded = this.expandedHistoryIds.has(it.id);
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        chevron.textContent = expanded ? '▾' : '▸';
        folder.classList.toggle('history-folder-open', expanded);
        body.hidden = !expanded;
        if (expanded) {
          this.selectHistoryItem(it);
        } else {
          this.updateHistorySelectionHighlight();
        }
      });

      folder.appendChild(headerRow);
      folder.appendChild(body);
      frag.appendChild(folder);
    }

    box.textContent = '';
    box.appendChild(frag);
    this.updateHistorySelectionHighlight();
  }

  async refreshHistory(
    source: 'initial' | 'sse_done' | 'after_typed' | 'manual' = 'manual',
  ): Promise<HistoryItem[]> {
    const fetchSeq = ++this.historyFetchSeq;
    const mutationAtStart = this.replyMutationSeq;
    try {
      const scope = this.cfg.historyScope;
      const reqOpts = resolveHistoryRequestOpts(scope, this.bridgeUrlLabel, this.activeSessionId);
      const res = await this.api.getHistory(MAX_HISTORY_LIMIT, reqOpts);
      if (fetchSeq !== this.historyFetchSeq) {
        return this.history;
      }
      this.history = applyHistoryScopeFilter(res.items, scope, this.bridgeUrlLabel);
      this.renderHistoryList();
      if (mutationAtStart === this.replyMutationSeq || this.replyState.pendingSseDoneHistory) {
        const visibleForReply = this.history.filter((it) => it.hidden !== true);
        const nextState = applyHistoryResult(this.replyState, visibleForReply, source);
        if (nextState !== this.replyState) {
          this.replyState = nextState;
          this.renderReplyCard();
        }
      }
      return this.history;
    } catch {
      return [];
    }
  }
}
