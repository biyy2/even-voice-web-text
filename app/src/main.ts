import './styles.css';
import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { BridgeApiClient } from './api';
import { G2HudController } from './hud';
import { applyI18nToDom, initI18n, onLocaleChange, t } from './i18n/index.js';
import { DEFAULT_HISTORY_LIMIT, DEFAULT_HISTORY_SCOPE } from './shared';
import { AppStorage } from './storage';
import { PhoneControlUi } from './ui';

async function tryInitSdkBridge(): Promise<EvenAppBridge | null> {
  // Outside the Even App WebView (e.g., desktop preview), waitForEvenAppBridge may hang forever.
  // Detect flutter_inappwebview / existing bridge or timeout gracefully so the HTML UI stays usable.
  const hasHost =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as Record<string, unknown>).flutter_inappwebview || (window as unknown as Record<string, unknown>).EvenAppBridge);

  if (!hasHost) {
    return null;
  }

  try {
    return await waitForEvenAppBridge();
  } catch {
    return null;
  }
}

async function bootstrap(): Promise<void> {
  initI18n();
  applyI18nToDom(document);
  const root = document.getElementById('app');
  if (!root) return;

  const storage = new AppStorage();
  const api = new BridgeApiClient();
  const sdkBridge = await tryInitSdkBridge();
  if (sdkBridge) {
    storage.attachBridge(sdkBridge);
  }

  const cfg = await storage.loadConfig();

  let uiRef: PhoneControlUi | null = null;
  let hud: G2HudController | null = null;

  if (sdkBridge) {
    hud = new G2HudController(sdkBridge, api, {
      getSiteLabel: () => uiRef?.getSiteLabel() ?? t('hud.header.defaultSite'),
      isConnected: () => uiRef?.isConnected() ?? false,
      getPromptMode: () => uiRef!.getPromptMode(),
      getWhisperLang: () => uiRef!.getWhisperLang(),
      getAudioUploadFormat: () => uiRef!.getAudioUploadFormat(),
      getQuietVoiceBoost: () => uiRef!.getQuietVoiceBoost(),
      getQuietVoiceStt: () => uiRef!.getQuietVoiceStt(),
      getConfirmBeforeSend: () => uiRef!.getConfirmBeforeSend(),
      getConfirmAutoSeconds: () => uiRef!.getConfirmAutoSeconds(),
      getHistoryLimit: () => uiRef?.getHistoryLimit() ?? DEFAULT_HISTORY_LIMIT,
      getHistoryScope: () => uiRef?.getHistoryScope() ?? DEFAULT_HISTORY_SCOPE,
      getShowSttTime: () => uiRef?.getShowSttTime() ?? false,
      getLastSttDurationMs: () => uiRef?.getLastSttDurationMs() ?? null,
      getActiveSessionId: () => uiRef?.getActiveSessionId() ?? null,
      getActiveSiteUrl: () => uiRef?.getActiveSiteUrl() ?? '',
      getSessions: () => uiRef?.getSessions() ?? [],
      getBookmarks: () => uiRef?.getBookmarks() ?? [],
      onSwitchSite: (target) => uiRef!.switchSiteFromHud(target),
      onNewChatDone: () => uiRef?.notifyNewChatFromHud(),
      onToggleQuietVoiceBoost: () => uiRef!.toggleQuietVoiceBoostFromHud(),
      onPendingConfirmationChange: (pending, reason) => uiRef?.setPendingConfirmation(pending, reason),
      onPendingConfirmationCountdown: (sec) => uiRef?.setPendingConfirmationCountdown(sec),
      onConfirmedReply: (res) => uiRef?.handleConfirmedHudReply(res),
      onVoiceOutcome: (outcome) => uiRef?.handleHudVoiceOutcome(outcome),
      onSttTiming: (durationMs, provider) => uiRef?.recordSttTiming(durationMs, provider),
      onStreamingText: (text) => uiRef?.applyStreamingReplyText(text),
      onHistoryRefresh: () => uiRef!.refreshHistory(),
    });
  }

  uiRef = new PhoneControlUi(root, api, storage, sdkBridge, hud, cfg);
  uiRef.mount();

  if (hud) {
    await hud.init();
  }

  onLocaleChange(() => {
    applyI18nToDom(document);
    uiRef?.applyLocale();
    void hud?.refreshForLocale().catch(() => {});
  });
}

void bootstrap();
