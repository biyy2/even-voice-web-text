import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GROQ_STT_MODEL,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_KEEP_SITE_CONNECTED,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_SHOW_STT_TIME,
  DEFAULT_STT_PROVIDER,
  parseHistoryLimit,
  parseKeepAliveBool,
  parseKeepAliveIntervalMin,
  parseKeepAliveReloadHours,
  parseSttProvider,
  type BridgeConfig,
  type SttProvider,
} from './config.js';
import { normalizeRestorableUrl, tryNormalizeRestorableUrl } from './text.js';

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

export interface BridgeSettings {
  promptMode: 'concise' | 'detailed';
  concisePrefix: string;
  conciseSuffix: string;
  whisperLang: string;
  keepAliveIntervalMin: number;
  keepAliveReload: boolean;
  keepAliveReloadHours: number;
  keepSiteConnected: boolean;
  lastUrl: string;
  sttProvider: SttProvider;
  geminiSttModel: string;
  openaiSttModel: string;
  groqSttModel: string;
  showSttTime: boolean;
  historyLimit: number;
  hasGeminiApiKey: boolean;
  hasOpenaiApiKey: boolean;
  hasGroqApiKey: boolean;
}

export interface BridgeSettingsPatch
  extends Partial<Omit<BridgeSettings, 'hasGeminiApiKey' | 'hasOpenaiApiKey' | 'hasGroqApiKey'>> {
  geminiApiKey?: string;
  openaiApiKey?: string;
  groqApiKey?: string;
  clearGeminiApiKey?: boolean;
  clearOpenaiApiKey?: boolean;
  clearGroqApiKey?: boolean;
}

interface PersistedSettingsFile {
  promptMode: 'concise' | 'detailed';
  concisePrefix: string;
  conciseSuffix: string;
  whisperLang: string;
  keepAliveIntervalMin: number;
  keepAliveReload: boolean;
  keepAliveReloadHours: number;
  keepSiteConnected: boolean;
  lastUrl: string;
  sttProvider: SttProvider;
  geminiSttModel: string;
  openaiSttModel: string;
  groqSttModel: string;
  showSttTime: boolean;
  historyLimit: number;
}

interface SttSecrets {
  geminiApiKey: string;
  openaiApiKey: string;
  groqApiKey: string;
}

export class SettingsStore {
  private readonly filePath: string;
  private readonly secretsFilePath: string;
  private value: PersistedSettingsFile;
  private secrets: SttSecrets;

  constructor(dataDir: string, config: BridgeConfig) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'settings.json');
    this.secretsFilePath = path.join(dataDir, 'stt-secrets.json');
    this.value = {
      promptMode: config.promptMode,
      concisePrefix: config.concisePrefix,
      conciseSuffix: config.conciseSuffix,
      whisperLang: config.whisperLang,
      keepAliveIntervalMin: parseKeepAliveIntervalMin(config.keepAliveIntervalMin, 60),
      keepAliveReload: parseKeepAliveBool(config.keepAliveReload, false),
      keepAliveReloadHours: parseKeepAliveReloadHours(config.keepAliveReloadHours, 1),
      keepSiteConnected: parseKeepAliveBool(config.keepSiteConnected, DEFAULT_KEEP_SITE_CONNECTED),
      lastUrl: '',
      sttProvider: parseSttProvider(config.sttProvider, DEFAULT_STT_PROVIDER),
      geminiSttModel: config.geminiSttModel?.trim() || DEFAULT_GEMINI_STT_MODEL,
      openaiSttModel: config.openaiSttModel?.trim() || DEFAULT_OPENAI_STT_MODEL,
      groqSttModel: config.groqSttModel?.trim() || DEFAULT_GROQ_STT_MODEL,
      showSttTime: parseKeepAliveBool(config.showSttTime, DEFAULT_SHOW_STT_TIME),
      historyLimit: parseHistoryLimit(config.historyLimit, DEFAULT_HISTORY_LIMIT),
    };
    this.secrets = {
      geminiApiKey: (config.geminiApiKey ?? '').trim(),
      openaiApiKey: (config.openaiApiKey ?? '').trim(),
      groqApiKey: (config.groqApiKey ?? '').trim(),
    };
    this.load();
    this.loadSecrets();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PersistedSettingsFile>;
      if (parsed.promptMode === 'concise' || parsed.promptMode === 'detailed') {
        this.value.promptMode = parsed.promptMode;
      }
      if (typeof parsed.concisePrefix === 'string') this.value.concisePrefix = parsed.concisePrefix;
      if (typeof parsed.conciseSuffix === 'string') this.value.conciseSuffix = parsed.conciseSuffix;
      if (typeof parsed.whisperLang === 'string' && parsed.whisperLang.trim()) {
        this.value.whisperLang = parsed.whisperLang.trim();
      }
      if ('keepAliveIntervalMin' in parsed) {
        this.value.keepAliveIntervalMin = parseKeepAliveIntervalMin(
          parsed.keepAliveIntervalMin,
          this.value.keepAliveIntervalMin,
        );
      }
      if ('keepAliveReload' in parsed) {
        this.value.keepAliveReload = parseKeepAliveBool(parsed.keepAliveReload, this.value.keepAliveReload);
      }
      if ('keepAliveReloadHours' in parsed) {
        this.value.keepAliveReloadHours = parseKeepAliveReloadHours(
          parsed.keepAliveReloadHours,
          this.value.keepAliveReloadHours,
        );
      }
      if ('keepSiteConnected' in parsed) {
        this.value.keepSiteConnected = parseKeepAliveBool(
          parsed.keepSiteConnected,
          this.value.keepSiteConnected,
        );
      }
      if (typeof parsed.lastUrl === 'string') {
        this.value.lastUrl = tryNormalizeRestorableUrl(parsed.lastUrl);
      }
      if ('sttProvider' in parsed) {
        this.value.sttProvider = parseSttProvider(parsed.sttProvider, this.value.sttProvider);
      }
      if (typeof parsed.geminiSttModel === 'string' && parsed.geminiSttModel.trim()) {
        this.value.geminiSttModel = parsed.geminiSttModel.trim();
      }
      if (typeof parsed.openaiSttModel === 'string' && parsed.openaiSttModel.trim()) {
        this.value.openaiSttModel = parsed.openaiSttModel.trim();
      }
      if (typeof parsed.groqSttModel === 'string' && parsed.groqSttModel.trim()) {
        this.value.groqSttModel = parsed.groqSttModel.trim();
      }
      if ('showSttTime' in parsed) {
        this.value.showSttTime = parseKeepAliveBool(parsed.showSttTime, this.value.showSttTime);
      }
      if ('historyLimit' in parsed) {
        this.value.historyLimit = parseHistoryLimit(parsed.historyLimit, this.value.historyLimit);
      }
    } catch {
      // keep defaults
    }
  }

  private loadSecrets(): void {
    if (!fs.existsSync(this.secretsFilePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.secretsFilePath, 'utf8')) as Partial<SttSecrets>;
      if ('geminiApiKey' in parsed && typeof parsed.geminiApiKey === 'string') {
        this.secrets.geminiApiKey = parsed.geminiApiKey.trim();
      }
      if ('openaiApiKey' in parsed && typeof parsed.openaiApiKey === 'string') {
        this.secrets.openaiApiKey = parsed.openaiApiKey.trim();
      }
      if ('groqApiKey' in parsed && typeof parsed.groqApiKey === 'string') {
        this.secrets.groqApiKey = parsed.groqApiKey.trim();
      }
    } catch {
      // keep env/config defaults
    }
  }

  get(): BridgeSettings {
    return {
      ...this.value,
      hasGeminiApiKey: Boolean(this.secrets.geminiApiKey),
      hasOpenaiApiKey: Boolean(this.secrets.openaiApiKey),
      hasGroqApiKey: Boolean(this.secrets.groqApiKey),
    };
  }

  getSttSecrets(): { geminiApiKey: string; openaiApiKey: string; groqApiKey: string } {
    return {
      geminiApiKey: this.secrets.geminiApiKey,
      openaiApiKey: this.secrets.openaiApiKey,
      groqApiKey: this.secrets.groqApiKey,
    };
  }

  getSecretsFilePath(): string {
    return this.secretsFilePath;
  }

  update(patch: BridgeSettingsPatch): BridgeSettings {
    let hasValidatedLastUrl = false;
    let validatedLastUrl = this.value.lastUrl;
    if ('lastUrl' in patch && patch.lastUrl !== undefined) {
      if (typeof patch.lastUrl !== 'string') {
        throw new SettingsValidationError('lastUrl must be a string');
      }
      try {
        validatedLastUrl = normalizeRestorableUrl(patch.lastUrl);
      } catch (err) {
        throw new SettingsValidationError(err instanceof Error ? err.message : String(err));
      }
      hasValidatedLastUrl = true;
    }

    if (patch.promptMode === 'concise' || patch.promptMode === 'detailed') {
      this.value.promptMode = patch.promptMode;
    }
    if (typeof patch.concisePrefix === 'string') this.value.concisePrefix = patch.concisePrefix;
    if (typeof patch.conciseSuffix === 'string') this.value.conciseSuffix = patch.conciseSuffix;
    if (typeof patch.whisperLang === 'string' && patch.whisperLang.trim()) {
      this.value.whisperLang = patch.whisperLang.trim();
    }
    if ('keepAliveIntervalMin' in patch) {
      this.value.keepAliveIntervalMin = parseKeepAliveIntervalMin(
        patch.keepAliveIntervalMin,
        this.value.keepAliveIntervalMin,
      );
    }
    if ('keepAliveReload' in patch) {
      this.value.keepAliveReload = parseKeepAliveBool(patch.keepAliveReload, this.value.keepAliveReload);
    }
    if ('keepAliveReloadHours' in patch) {
      this.value.keepAliveReloadHours = parseKeepAliveReloadHours(
        patch.keepAliveReloadHours,
        this.value.keepAliveReloadHours,
      );
    }
    if ('keepSiteConnected' in patch) {
      this.value.keepSiteConnected = parseKeepAliveBool(
        patch.keepSiteConnected,
        this.value.keepSiteConnected,
      );
    }
    if (hasValidatedLastUrl) {
      this.value.lastUrl = validatedLastUrl;
    }
    if ('sttProvider' in patch) {
      this.value.sttProvider = parseSttProvider(patch.sttProvider, this.value.sttProvider);
    }
    if (typeof patch.geminiSttModel === 'string' && patch.geminiSttModel.trim()) {
      this.value.geminiSttModel = patch.geminiSttModel.trim();
    }
    if (typeof patch.openaiSttModel === 'string' && patch.openaiSttModel.trim()) {
      this.value.openaiSttModel = patch.openaiSttModel.trim();
    }
    if (typeof patch.groqSttModel === 'string' && patch.groqSttModel.trim()) {
      this.value.groqSttModel = patch.groqSttModel.trim();
    }
    if ('showSttTime' in patch) {
      this.value.showSttTime = parseKeepAliveBool(patch.showSttTime, this.value.showSttTime);
    }
    if ('historyLimit' in patch) {
      this.value.historyLimit = parseHistoryLimit(patch.historyLimit, this.value.historyLimit);
    }

    let secretsChanged = false;
    if (patch.clearGeminiApiKey === true) {
      this.secrets.geminiApiKey = '';
      secretsChanged = true;
    } else if (typeof patch.geminiApiKey === 'string') {
      const trimmed = patch.geminiApiKey.trim();
      this.secrets.geminiApiKey = trimmed;
      secretsChanged = true;
    }

    if (patch.clearOpenaiApiKey === true) {
      this.secrets.openaiApiKey = '';
      secretsChanged = true;
    } else if (typeof patch.openaiApiKey === 'string') {
      const trimmed = patch.openaiApiKey.trim();
      this.secrets.openaiApiKey = trimmed;
      secretsChanged = true;
    }

    if (patch.clearGroqApiKey === true) {
      this.secrets.groqApiKey = '';
      secretsChanged = true;
    } else if (typeof patch.groqApiKey === 'string') {
      const trimmed = patch.groqApiKey.trim();
      this.secrets.groqApiKey = trimmed;
      secretsChanged = true;
    }

    fs.writeFileSync(this.filePath, `${JSON.stringify(this.value, null, 2)}\n`, 'utf8');
    if (secretsChanged) {
      let existingObj: Record<string, unknown> = {};
      if (fs.existsSync(this.secretsFilePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(this.secretsFilePath, 'utf8')) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            existingObj = parsed as Record<string, unknown>;
          }
        } catch {
          existingObj = {};
        }
      }
      const mergedSecrets: Record<string, unknown> = {
        ...existingObj,
        geminiApiKey: this.secrets.geminiApiKey,
        openaiApiKey: this.secrets.openaiApiKey,
        groqApiKey: this.secrets.groqApiKey,
      };
      fs.writeFileSync(this.secretsFilePath, `${JSON.stringify(mergedSecrets, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
    return this.get();
  }
}
