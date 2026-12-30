import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { parseStoredConfig, type StoredConfig } from './shared.js';

export type { StoredConfig } from './shared.js';

const KEYS = {
  bridgeUrl: 'evwt_bridge_url',
  token: 'evwt_bridge_token',
  rememberToken: 'evwt_remember_token',
  promptMode: 'evwt_prompt_mode',
  whisperLang: 'evwt_whisper_lang',
  audioUploadFormat: 'evwt_audio_upload_format',
  quietVoiceBoost: 'evwt_quiet_voice_boost',
  quietVoiceStt: 'evwt_quiet_voice_stt',
  confirmBeforeSend: 'evwt_confirm_before_send',
  confirmAutoSeconds: 'evwt_confirm_auto_seconds',
  historyLimit: 'evwt_history_limit',
  historyScope: 'evwt_history_scope',
} as const;

export class AppStorage {
  private memory = new Map<string, string>();
  private bridge: EvenAppBridge | null = null;

  attachBridge(bridge: EvenAppBridge): void {
    this.bridge = bridge;
  }

  async get(key: string): Promise<string> {
    if (this.bridge) {
      try {
        const v = await this.bridge.getLocalStorage(key);
        if (typeof v === 'string' && v.length > 0) return v;
      } catch {
        // Fallback to window.localStorage / memory
      }
    }
    try {
      const v = window.localStorage.getItem(key);
      if (v !== null) return v;
    } catch {
      // ignore
    }
    return this.memory.get(key) ?? '';
  }

  async set(key: string, value: string): Promise<void> {
    this.memory.set(key, value);
    if (this.bridge) {
      try {
        await this.bridge.setLocalStorage(key, value);
      } catch {
        // ignore
      }
    }
    try {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }

  async loadConfig(): Promise<StoredConfig> {
    const [
      bridgeUrl,
      token,
      rememberRaw,
      modeRaw,
      langRaw,
      audioUploadFormatRaw,
      quietVoiceBoostRaw,
      quietVoiceSttRaw,
      confirmBeforeSendRaw,
      confirmAutoSecondsRaw,
      historyLimitRaw,
      historyScopeRaw,
    ] = await Promise.all([
      this.get(KEYS.bridgeUrl),
      this.get(KEYS.token),
      this.get(KEYS.rememberToken),
      this.get(KEYS.promptMode),
      this.get(KEYS.whisperLang),
      this.get(KEYS.audioUploadFormat),
      this.get(KEYS.quietVoiceBoost),
      this.get(KEYS.quietVoiceStt),
      this.get(KEYS.confirmBeforeSend),
      this.get(KEYS.confirmAutoSeconds),
      this.get(KEYS.historyLimit),
      this.get(KEYS.historyScope),
    ]);
    return parseStoredConfig({
      bridgeUrl,
      token,
      rememberToken: rememberRaw,
      promptMode: modeRaw,
      whisperLang: langRaw,
      audioUploadFormat: audioUploadFormatRaw,
      quietVoiceBoost: quietVoiceBoostRaw,
      quietVoiceStt: quietVoiceSttRaw,
      confirmBeforeSend: confirmBeforeSendRaw,
      confirmAutoSeconds: confirmAutoSecondsRaw,
      historyLimit: historyLimitRaw,
      historyScope: historyScopeRaw,
    });
  }

  async saveConfig(cfg: StoredConfig): Promise<void> {
    await Promise.all([
      this.set(KEYS.bridgeUrl, cfg.bridgeUrl),
      this.set(KEYS.rememberToken, cfg.rememberToken ? '1' : '0'),
      this.set(KEYS.token, cfg.rememberToken ? cfg.token : ''),
      this.set(KEYS.promptMode, cfg.promptMode),
      this.set(KEYS.whisperLang, cfg.whisperLang),
      this.set(KEYS.audioUploadFormat, cfg.audioUploadFormat),
      this.set(KEYS.quietVoiceBoost, cfg.quietVoiceBoost ? '1' : '0'),
      this.set(KEYS.quietVoiceStt, cfg.quietVoiceStt),
      this.set(KEYS.confirmBeforeSend, cfg.confirmBeforeSend ? '1' : '0'),
      this.set(KEYS.confirmAutoSeconds, String(cfg.confirmAutoSeconds)),
      this.set(KEYS.historyLimit, String(cfg.historyLimit)),
      this.set(KEYS.historyScope, cfg.historyScope),
    ]);
  }
}
