import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CLOVA_SPEECH_INVOKE_URL,
  DEFAULT_ELEVENLABS_STT_MODEL,
  DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GROQ_STT_MODEL,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_KEEP_SITE_CONNECTED,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_QUIET_VOICE_BOOST,
  DEFAULT_SHOW_STT_TIME,
  DEFAULT_STT_PROVIDER,
  parseHistoryLimit,
  parseKeepAliveBool,
  parseKeepAliveIntervalMin,
  parseKeepAliveReloadHours,
  parseSttProvider,
  validateClovaSpeechInvokeUrl,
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
  elevenlabsSttModel: string;
  clovaSpeechInvokeUrl: string;
  clovaBoostings: string;
  showSttTime: boolean;
  quietVoiceBoost: boolean;
  historyLimit: number;
  hasGeminiApiKey: boolean;
  hasOpenaiApiKey: boolean;
  hasGroqApiKey: boolean;
  hasElevenlabsApiKey: boolean;
  hasClovaSpeechSecretKey: boolean;
  hasClovaCsrClientId: boolean;
  hasClovaCsrClientSecret: boolean;
}

export interface BridgeSettingsPatch
  extends Partial<
    Omit<
      BridgeSettings,
      | 'hasGeminiApiKey'
      | 'hasOpenaiApiKey'
      | 'hasGroqApiKey'
      | 'hasElevenlabsApiKey'
      | 'hasClovaSpeechSecretKey'
      | 'hasClovaCsrClientId'
      | 'hasClovaCsrClientSecret'
    >
  > {
  geminiApiKey?: string;
  openaiApiKey?: string;
  groqApiKey?: string;
  elevenlabsApiKey?: string;
  clovaSpeechSecretKey?: string;
  clovaCsrClientId?: string;
  clovaCsrClientSecret?: string;
  clearGeminiApiKey?: boolean;
  clearOpenaiApiKey?: boolean;
  clearGroqApiKey?: boolean;
  clearElevenlabsApiKey?: boolean;
  clearClovaSpeechSecretKey?: boolean;
  clearClovaCsrClientId?: boolean;
  clearClovaCsrClientSecret?: boolean;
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
  elevenlabsSttModel: string;
  clovaSpeechInvokeUrl: string;
  clovaBoostings: string;
  showSttTime: boolean;
  quietVoiceBoost: boolean;
  historyLimit: number;
}

interface SttSecrets {
  geminiApiKey: string;
  openaiApiKey: string;
  groqApiKey: string;
  elevenlabsApiKey: string;
  clovaSpeechSecretKey: string;
  clovaCsrClientId: string;
  clovaCsrClientSecret: string;
}

export class SettingsStore {
  private readonly filePath: string;
  private readonly secretsFilePath: string;
  private value: PersistedSettingsFile;
  private secrets: SttSecrets;
  private persistedClovaSecrets: {
    clovaSpeechSecretKey: string;
    clovaCsrClientId: string;
    clovaCsrClientSecret: string;
  } = {
    clovaSpeechSecretKey: '',
    clovaCsrClientId: '',
    clovaCsrClientSecret: '',
  };
  private persistedClovaSpeechInvokeUrl: string | undefined;
  private persistedClovaBoostings: string | undefined;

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
      elevenlabsSttModel: config.elevenlabsSttModel?.trim() || DEFAULT_ELEVENLABS_STT_MODEL,
      clovaSpeechInvokeUrl: (config.clovaSpeechInvokeUrl ?? '').trim() || DEFAULT_CLOVA_SPEECH_INVOKE_URL,
      clovaBoostings: (config.clovaBoostings ?? '').trim(),
      showSttTime: parseKeepAliveBool(config.showSttTime, DEFAULT_SHOW_STT_TIME),
      quietVoiceBoost: parseKeepAliveBool(config.quietVoiceBoost, DEFAULT_QUIET_VOICE_BOOST),
      historyLimit: parseHistoryLimit(config.historyLimit, DEFAULT_HISTORY_LIMIT),
    };
    this.secrets = {
      geminiApiKey: (config.geminiApiKey ?? '').trim(),
      openaiApiKey: (config.openaiApiKey ?? '').trim(),
      groqApiKey: (config.groqApiKey ?? '').trim(),
      elevenlabsApiKey: (config.elevenlabsApiKey ?? '').trim(),
      clovaSpeechSecretKey: (config.clovaSpeechSecretKey ?? '').trim(),
      clovaCsrClientId: (config.clovaCsrClientId ?? '').trim(),
      clovaCsrClientSecret: (config.clovaCsrClientSecret ?? '').trim(),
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
      if (typeof parsed.elevenlabsSttModel === 'string' && parsed.elevenlabsSttModel.trim()) {
        this.value.elevenlabsSttModel = parsed.elevenlabsSttModel.trim();
      }
      if (typeof parsed.clovaSpeechInvokeUrl === 'string' && parsed.clovaSpeechInvokeUrl.trim()) {
        try {
          const validated = validateClovaSpeechInvokeUrl(parsed.clovaSpeechInvokeUrl);
          if (validated) {
            this.value.clovaSpeechInvokeUrl = validated;
            this.persistedClovaSpeechInvokeUrl = validated;
          }
        } catch {
          // ignore invalid persisted URL so env/default wins
        }
      }
      if (typeof parsed.clovaBoostings === 'string' && parsed.clovaBoostings.trim()) {
        const trimmed = parsed.clovaBoostings.trim();
        this.value.clovaBoostings = trimmed;
        this.persistedClovaBoostings = trimmed;
      }
      if ('showSttTime' in parsed) {
        this.value.showSttTime = parseKeepAliveBool(parsed.showSttTime, this.value.showSttTime);
      }
      if ('quietVoiceBoost' in parsed) {
        this.value.quietVoiceBoost = parseKeepAliveBool(
          parsed.quietVoiceBoost,
          this.value.quietVoiceBoost,
        );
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
      if ('elevenlabsApiKey' in parsed && typeof parsed.elevenlabsApiKey === 'string') {
        this.secrets.elevenlabsApiKey = parsed.elevenlabsApiKey.trim();
      }
      // For CLOVA, only a non-empty stored value overrides the env/config value.
      if (typeof parsed.clovaSpeechSecretKey === 'string' && parsed.clovaSpeechSecretKey.trim()) {
        const val = parsed.clovaSpeechSecretKey.trim();
        this.secrets.clovaSpeechSecretKey = val;
        this.persistedClovaSecrets.clovaSpeechSecretKey = val;
      }
      if (typeof parsed.clovaCsrClientId === 'string' && parsed.clovaCsrClientId.trim()) {
        const val = parsed.clovaCsrClientId.trim();
        this.secrets.clovaCsrClientId = val;
        this.persistedClovaSecrets.clovaCsrClientId = val;
      }
      if (typeof parsed.clovaCsrClientSecret === 'string' && parsed.clovaCsrClientSecret.trim()) {
        const val = parsed.clovaCsrClientSecret.trim();
        this.secrets.clovaCsrClientSecret = val;
        this.persistedClovaSecrets.clovaCsrClientSecret = val;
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
      hasElevenlabsApiKey: Boolean(this.secrets.elevenlabsApiKey),
      hasClovaSpeechSecretKey: Boolean(this.secrets.clovaSpeechSecretKey),
      hasClovaCsrClientId: Boolean(this.secrets.clovaCsrClientId),
      hasClovaCsrClientSecret: Boolean(this.secrets.clovaCsrClientSecret),
    };
  }

  getSttSecrets(): {
    geminiApiKey: string;
    openaiApiKey: string;
    groqApiKey: string;
    elevenlabsApiKey: string;
    clovaSpeechSecretKey: string;
    clovaCsrClientId: string;
    clovaCsrClientSecret: string;
  } {
    return {
      geminiApiKey: this.secrets.geminiApiKey,
      openaiApiKey: this.secrets.openaiApiKey,
      groqApiKey: this.secrets.groqApiKey,
      elevenlabsApiKey: this.secrets.elevenlabsApiKey,
      clovaSpeechSecretKey: this.secrets.clovaSpeechSecretKey,
      clovaCsrClientId: this.secrets.clovaCsrClientId,
      clovaCsrClientSecret: this.secrets.clovaCsrClientSecret,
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

    let hasValidatedClovaInvokeUrl = false;
    let validatedClovaInvokeUrl = '';
    if ('clovaSpeechInvokeUrl' in patch && patch.clovaSpeechInvokeUrl !== undefined) {
      if (typeof patch.clovaSpeechInvokeUrl !== 'string') {
        throw new SettingsValidationError('clovaSpeechInvokeUrl must be a string');
      }
      try {
        validatedClovaInvokeUrl = validateClovaSpeechInvokeUrl(patch.clovaSpeechInvokeUrl);
      } catch (err) {
        throw new SettingsValidationError(err instanceof Error ? err.message : String(err));
      }
      hasValidatedClovaInvokeUrl = true;
    }

    if ('clovaBoostings' in patch && patch.clovaBoostings !== undefined) {
      if (typeof patch.clovaBoostings !== 'string') {
        throw new SettingsValidationError('clovaBoostings must be a string');
      }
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
    if (typeof patch.elevenlabsSttModel === 'string' && patch.elevenlabsSttModel.trim()) {
      this.value.elevenlabsSttModel = patch.elevenlabsSttModel.trim();
    }
    if (hasValidatedClovaInvokeUrl) {
      if (validatedClovaInvokeUrl === '') {
        this.value.clovaSpeechInvokeUrl = DEFAULT_CLOVA_SPEECH_INVOKE_URL;
        this.persistedClovaSpeechInvokeUrl = undefined;
      } else {
        this.value.clovaSpeechInvokeUrl = validatedClovaInvokeUrl;
        this.persistedClovaSpeechInvokeUrl = validatedClovaInvokeUrl;
      }
    }
    if ('clovaBoostings' in patch && typeof patch.clovaBoostings === 'string') {
      const trimmed = patch.clovaBoostings.trim();
      this.value.clovaBoostings = trimmed;
      this.persistedClovaBoostings = trimmed ? trimmed : undefined;
    }
    if ('showSttTime' in patch) {
      this.value.showSttTime = parseKeepAliveBool(patch.showSttTime, this.value.showSttTime);
    }
    if ('quietVoiceBoost' in patch) {
      this.value.quietVoiceBoost = parseKeepAliveBool(
        patch.quietVoiceBoost,
        this.value.quietVoiceBoost,
      );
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

    if (patch.clearElevenlabsApiKey === true) {
      this.secrets.elevenlabsApiKey = '';
      secretsChanged = true;
    } else if (typeof patch.elevenlabsApiKey === 'string') {
      const trimmed = patch.elevenlabsApiKey.trim();
      this.secrets.elevenlabsApiKey = trimmed;
      secretsChanged = true;
    }

    if (patch.clearClovaSpeechSecretKey === true) {
      this.secrets.clovaSpeechSecretKey = '';
      this.persistedClovaSecrets.clovaSpeechSecretKey = '';
      secretsChanged = true;
    } else if (typeof patch.clovaSpeechSecretKey === 'string') {
      const trimmed = patch.clovaSpeechSecretKey.trim();
      this.secrets.clovaSpeechSecretKey = trimmed;
      this.persistedClovaSecrets.clovaSpeechSecretKey = trimmed;
      secretsChanged = true;
    }

    if (patch.clearClovaCsrClientId === true) {
      this.secrets.clovaCsrClientId = '';
      this.persistedClovaSecrets.clovaCsrClientId = '';
      secretsChanged = true;
    } else if (typeof patch.clovaCsrClientId === 'string') {
      const trimmed = patch.clovaCsrClientId.trim();
      this.secrets.clovaCsrClientId = trimmed;
      this.persistedClovaSecrets.clovaCsrClientId = trimmed;
      secretsChanged = true;
    }

    if (patch.clearClovaCsrClientSecret === true) {
      this.secrets.clovaCsrClientSecret = '';
      this.persistedClovaSecrets.clovaCsrClientSecret = '';
      secretsChanged = true;
    } else if (typeof patch.clovaCsrClientSecret === 'string') {
      const trimmed = patch.clovaCsrClientSecret.trim();
      this.secrets.clovaCsrClientSecret = trimmed;
      this.persistedClovaSecrets.clovaCsrClientSecret = trimmed;
      secretsChanged = true;
    }

    const persistedSettings: Record<string, unknown> = { ...this.value };
    if (this.persistedClovaSpeechInvokeUrl === undefined) {
      delete persistedSettings.clovaSpeechInvokeUrl;
    }
    if (this.persistedClovaBoostings === undefined) {
      delete persistedSettings.clovaBoostings;
    }
    fs.writeFileSync(this.filePath, `${JSON.stringify(persistedSettings, null, 2)}\n`, 'utf8');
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
        elevenlabsApiKey: this.secrets.elevenlabsApiKey,
      };
      if (this.persistedClovaSecrets.clovaSpeechSecretKey) {
        mergedSecrets.clovaSpeechSecretKey = this.persistedClovaSecrets.clovaSpeechSecretKey;
      } else {
        delete mergedSecrets.clovaSpeechSecretKey;
      }
      if (this.persistedClovaSecrets.clovaCsrClientId) {
        mergedSecrets.clovaCsrClientId = this.persistedClovaSecrets.clovaCsrClientId;
      } else {
        delete mergedSecrets.clovaCsrClientId;
      }
      if (this.persistedClovaSecrets.clovaCsrClientSecret) {
        mergedSecrets.clovaCsrClientSecret = this.persistedClovaSecrets.clovaCsrClientSecret;
      } else {
        delete mergedSecrets.clovaCsrClientSecret;
      }
      fs.writeFileSync(this.secretsFilePath, `${JSON.stringify(mergedSecrets, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
    return this.get();
  }
}
