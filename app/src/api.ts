import { t } from './i18n/index.js';
import { quietVoiceSttParam } from './shared.js';
import type {
  AudioUploadFormat,
  CustomProfileSavePayload,
  ElementPickTarget,
  PickedElementResult,
} from './shared.js';

export type SttProvider = 'local' | 'gemini' | 'openai' | 'groq' | 'elevenlabs' | 'clova';

export interface KeepAliveStatus {
  intervalMin: number;
  reload: boolean;
  reloadHours: number;
  lastActivityAt: number;
  lastPingAt: number | null;
  lastPingResult: string | null;
  lastReloadAt: number | null;
  lastReloadResult: string | null;
}

export interface SessionSummary {
  sessionId: string;
  url: string;
  title: string;
  active: boolean;
  profile: string;
  profileDisplay: string;
  authRequired: boolean;
  authKind: string | null;
  busy: boolean;
  createdAt: number;
  lastUsedAt: number;
}

export interface SessionsResponse {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  maxSessions: number;
}

export interface OpenSessionResponse extends SessionsResponse {
  ok: boolean;
  session: SessionSummary;
  reused: boolean;
  evictedSessionId: string | null;
  authRequired: boolean;
  auth?: AuthStateResponse;
}

export interface SwitchSessionResponse extends SessionsResponse {
  ok: boolean;
  session: SessionSummary;
  authRequired: boolean;
  auth?: AuthStateResponse;
}

export interface CloseSessionResponse extends SessionsResponse {
  ok: boolean;
  closedSessionId: string;
}

export interface SessionsEvent extends SessionsResponse {
  ts: string;
}

export interface RemoteClickResponse {
  ok: boolean;
  sessionId: string;
  x: number;
  y: number;
  viewport: { width: number; height: number };
  editable: boolean;
  elementTag: string;
  inputType: string;
  authRequired: boolean;
}

export interface BridgeStatus {
  ok: boolean;
  phase: string;
  message: string;
  browserReady: boolean;
  browserMode: string;
  sessionId?: string | null;
  activeSessionId?: string | null;
  sessions?: SessionSummary[];
  maxSessions?: number;
  url: string;
  title: string;
  selectedProfile: string;
  activeProfile: string;
  activeProfileDisplay: string;
  authRequired: boolean;
  authKind: string | null;
  whisper: 'available' | 'unavailable';
  whisperAdapter: string;
  whisperDetail: string;
  sttProvider?: SttProvider;
  sttModel?: string;
  sttAvailable?: boolean;
  sttDetail?: string;
  showSttTime?: boolean;
  quietVoiceBoost?: boolean;
  lastSttDurationMs?: number | null;
  lastSttProvider?: SttProvider | null;
  keepSiteConnected?: boolean;
  lastUrl?: string;
  navigatingUrl?: string | null;
  keepAlive?: KeepAliveStatus;
}

export interface ProfileSummary {
  name: string;
  displayName: string;
  urlPatterns: string[];
  isCustom: boolean;
}

export interface CustomProfileSummary extends ProfileSummary {
  frame?: string | null;
  response?: string[];
  input?: string[];
}

export interface SaveCustomProfileResponse {
  ok: boolean;
  created: boolean;
  profile: CustomProfileSummary;
  selected: string;
  activeProfile: string;
  activeProfileDisplay?: string;
}

export interface DeleteCustomProfileResponse {
  ok: boolean;
  deleted: string;
  selected: string;
  activeProfile: string;
  activeProfileDisplay?: string;
}

export interface Bookmark {
  id: string;
  name: string;
  url: string;
  profile?: string;
}

export interface AuthField {
  id: string;
  type: 'password' | 'otp' | 'text' | 'email';
  label: string;
}

export interface AuthStateResponse {
  required: boolean;
  kind: 'login' | 'password' | 'otp' | 'captcha' | 'other' | null;
  fields: AuthField[];
  screenshot: string | null;
  sessionId?: string | null;
}

export interface PromptResult {
  authRequired: boolean;
  auth?: AuthStateResponse;
  sessionId?: string | null;
  pendingConfirmation?: boolean;
  transcript: string;
  answer: string;
  pages: string[];
  sources: number | null;
  profile: string;
  siteLabel?: string;
  sttDurationMs?: number;
  sttProvider?: SttProvider;
}

export interface PromptProgressResponse {
  active: boolean;
  requestId: string | number;
  seq: number;
  text: string;
  done: boolean;
  phase?: string;
  sessionId?: string | null;
}

export interface HistoryItem {
  id: string;
  ts: string;
  url: string;
  profile: string;
  siteLabel?: string;
  prompt: string;
  answer: string;
  pages: string[];
  sources: number | null;
  hidden?: boolean;
}

export interface BridgeSettings {
  promptMode: 'concise' | 'detailed';
  concisePrefix: string;
  conciseSuffix: string;
  whisperLang: string;
  keepAliveIntervalMin?: number;
  keepAliveReload?: boolean;
  keepAliveReloadHours?: number;
  keepSiteConnected?: boolean;
  lastUrl?: string;
  sttProvider?: SttProvider;
  geminiSttModel?: string;
  openaiSttModel?: string;
  groqSttModel?: string;
  elevenlabsSttModel?: string;
  clovaSpeechInvokeUrl?: string;
  clovaBoostings?: string;
  showSttTime?: boolean;
  quietVoiceBoost?: boolean;
  historyLimit?: number;
  hasGeminiApiKey?: boolean;
  hasOpenaiApiKey?: boolean;
  hasGroqApiKey?: boolean;
  hasElevenlabsApiKey?: boolean;
  hasClovaSpeechSecretKey?: boolean;
  hasClovaCsrClientId?: boolean;
  hasClovaCsrClientSecret?: boolean;
}

export interface BridgeSettingsPatch extends Partial<BridgeSettings> {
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

export interface StatusEvent {
  phase: string;
  message: string;
  ts: string;
  code?: string;
  activeSessionId?: string | null;
  sttDurationMs?: number | null;
  sttProvider?: SttProvider | null;
  transcript?: string | null;
}

export class BridgeApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly emptySpeech?: boolean;
  readonly sttDurationMs?: number;
  readonly sttProvider?: SttProvider;

  constructor(
    message: string,
    status: number,
    meta?: {
      code?: string;
      emptySpeech?: boolean;
      sttDurationMs?: number;
      sttProvider?: SttProvider;
    },
  ) {
    super(message);
    this.name = 'BridgeApiError';
    this.status = status;
    this.code = meta?.code;
    this.emptySpeech = meta?.emptySpeech;
    this.sttDurationMs = meta?.sttDurationMs;
    this.sttProvider = meta?.sttProvider;
  }
}

export interface ReplyEvent {
  id?: string;
  ts?: string;
  profile?: string;
  siteLabel?: string;
  prompt?: string;
  transcript?: string;
  answer?: string;
  pages?: string[];
  sources?: number | null;
}

export type ScreenshotFetchResult =
  | { changed: false; etag: string | null }
  | { changed: true; etag: string | null; blob: Blob };

export class BridgeApiClient {
  private baseUrl = '';
  private token = '';
  private eventSource: EventSource | null = null;

  configure(baseUrl: string, token: string): void {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '');
    this.token = token.trim();
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  hasConfig(): boolean {
    return Boolean(this.baseUrl && this.token);
  }

  private async request<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
    if (!this.baseUrl) throw new Error(t('error.bridgeUrlNotConfigured'));
    const headers = new Headers(init.headers);
    if (auth) {
      if (!this.token) throw new Error(t('error.pairingTokenNotConfigured'));
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    if (!res.ok) {
      let msg = t('error.httpStatus', { status: res.status });
      let meta: {
        code?: string;
        emptySpeech?: boolean;
        sttDurationMs?: number;
        sttProvider?: SttProvider;
      } = {};
      try {
        const errBody = (await res.json()) as {
          error?: string;
          code?: string;
          emptySpeech?: boolean;
          sttDurationMs?: number;
          sttProvider?: SttProvider;
        };
        if (errBody.error) msg = errBody.error;
        meta = {
          code: errBody.code,
          emptySpeech: errBody.emptySpeech,
          sttDurationMs: errBody.sttDurationMs,
          sttProvider: errBody.sttProvider,
        };
      } catch {
        // ignore
      }
      throw new BridgeApiError(msg, res.status, meta);
    }
    return (await res.json()) as T;
  }

  health(): Promise<{ ok: boolean; version: string }> {
    return this.request('/api/health', {}, false);
  }

  status(sessionId?: string): Promise<BridgeStatus> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request(`/api/status${qs}`);
  }

  getSessions(): Promise<SessionsResponse> {
    return this.request('/api/sessions');
  }

  openSession(url: string, opts?: { activate?: boolean; forceNew?: boolean }): Promise<OpenSessionResponse> {
    return this.request('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, ...opts }),
    });
  }

  activateSession(sessionId: string): Promise<SwitchSessionResponse> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/activate`, {
      method: 'POST',
    });
  }

  closeSession(sessionId: string): Promise<CloseSessionResponse> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  }

  navigate(
    url: string,
    opts?: { autoRestore?: boolean; sessionId?: string },
  ): Promise<{
    ok: boolean;
    sessionId?: string | null;
    url: string;
    title: string;
    activeProfile: string;
    activeProfileDisplay?: string;
    authRequired: boolean;
    skipped?: boolean;
  }> {
    const payload: { url: string; autoRestore?: boolean; sessionId?: string } = { url };
    if (opts?.autoRestore) payload.autoRestore = true;
    if (opts?.sessionId) payload.sessionId = opts.sessionId;
    return this.request('/api/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  getProfiles(): Promise<{ selected: string; profiles: ProfileSummary[] }> {
    return this.request('/api/profiles');
  }

  setProfile(
    profile: string,
  ): Promise<{ ok: boolean; selected: string; activeProfile: string; activeProfileDisplay?: string }> {
    return this.request('/api/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile }),
    });
  }

  pickElement(
    x: number,
    y: number,
    target: ElementPickTarget = 'response',
    sessionId?: string,
  ): Promise<PickedElementResult> {
    return this.request('/api/profiles/pick-element', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x, y, target, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  getCustomProfiles(): Promise<{ profiles: CustomProfileSummary[] }> {
    return this.request('/api/profiles/custom');
  }

  saveCustomProfile(payload: CustomProfileSavePayload): Promise<SaveCustomProfileResponse> {
    return this.request('/api/profiles/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  deleteCustomProfile(name: string): Promise<DeleteCustomProfileResponse> {
    return this.request(`/api/profiles/custom/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  }

  getBookmarks(): Promise<{ bookmarks: Bookmark[] }> {
    return this.request('/api/bookmarks');
  }

  saveBookmarks(bookmarks: Bookmark[]): Promise<{ ok: boolean; bookmarks: Bookmark[] }> {
    return this.request('/api/bookmarks', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookmarks }),
    });
  }

  textPrompt(
    text: string,
    opts: { mode?: string; profile?: string; sessionId?: string } = {},
  ): Promise<PromptResult> {
    return this.request('/api/text-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, ...opts }),
    });
  }

  getPromptProgress(sessionId?: string): Promise<PromptProgressResponse> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request(`/api/prompt/progress${qs}`);
  }

  voicePrompt(
    audio: ArrayBuffer,
    opts: {
      lang?: string;
      mode?: string;
      profile?: string;
      sessionId?: string;
      quietVoiceBoost?: boolean;
      quietVoiceStt?: string;
      confirm?: boolean;
      spk?: string;
      contentType?: string;
      audioFormat?: AudioUploadFormat;
      audioFallback?: boolean;
    } = {},
  ): Promise<PromptResult> {
    const qs = new URLSearchParams();
    if (opts.lang) qs.set('lang', opts.lang);
    qs.set('boost', opts.quietVoiceBoost ? '1' : '0');
    if (opts.quietVoiceBoost && opts.quietVoiceStt !== undefined) {
      const boostStt = quietVoiceSttParam(opts.quietVoiceStt);
      if (boostStt) qs.set('boostStt', boostStt);
    }
    if (opts.mode) qs.set('mode', opts.mode);
    if (opts.profile) qs.set('profile', opts.profile);
    if (opts.sessionId) qs.set('sessionId', opts.sessionId);
    if (opts.confirm) qs.set('confirm', '1');
    if (opts.spk && opts.spk.trim()) qs.set('spk', opts.spk.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const headers: Record<string, string> = {
      'Content-Type': opts.contentType || 'audio/wav',
    };
    if (opts.audioFormat) {
      headers['X-Evwt-Audio-Format'] = opts.audioFormat;
    }
    if (opts.audioFallback !== undefined) {
      headers['X-Evwt-Audio-Fallback'] = opts.audioFallback ? '1' : '0';
    }
    return this.request(`/api/voice-prompt${suffix}`, {
      method: 'POST',
      headers,
      body: audio,
    });
  }

  clientLog(payload: {
    tag?: string;
    spk?: string;
    reason?: string;
    message?: string;
  }): Promise<{ ok: boolean }> {
    return this.request('/api/client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  newChat(sessionId?: string): Promise<{ ok: boolean; profile: string; sessionId?: string }> {
    return this.request('/api/new-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sessionId ? { sessionId } : {}),
    });
  }

  async fetchScreenshot(ifNoneMatch?: string | null, sessionId?: string): Promise<ScreenshotFetchResult> {
    if (!this.baseUrl || !this.token) throw new Error(t('error.bridgeNotConfigured'));
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (ifNoneMatch && ifNoneMatch.trim()) {
      headers['If-None-Match'] = ifNoneMatch.trim();
    }
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? globalThis.setTimeout(() => ctrl.abort(), 10_000) : null;
    try {
      const res = await fetch(`${this.baseUrl}/api/screenshot${qs}`, {
        headers,
        cache: 'no-store',
        signal: ctrl?.signal,
      });
      const responseEtag = res.headers.get('ETag');
      if (res.status === 304) {
        return { changed: false, etag: responseEtag ?? ifNoneMatch ?? null };
      }
      if (!res.ok) throw new Error(t('error.screenshotFailed', { status: res.status }));
      const blob = await res.blob();
      return { changed: true, etag: responseEtag, blob };
    } finally {
      if (timer !== null) globalThis.clearTimeout(timer);
    }
  }

  async screenshotDataUrl(sessionId?: string): Promise<string> {
    if (!this.baseUrl || !this.token) throw new Error(t('error.bridgeNotConfigured'));
    const qs = new URLSearchParams({ ts: String(Date.now()) });
    if (sessionId) qs.set('sessionId', sessionId);
    const res = await fetch(`${this.baseUrl}/api/screenshot?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw new Error(t('error.screenshotFailed', { status: res.status }));
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error(t('error.screenshotReadFailed')));
      reader.readAsDataURL(blob);
    });
  }

  remoteClick(x: number, y: number, sessionId?: string): Promise<RemoteClickResponse> {
    return this.request('/api/remote/click', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x, y, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  remoteType(text: string, sessionId?: string): Promise<{ ok: boolean; sessionId: string }> {
    return this.request('/api/remote/type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  remoteKey(key: string, sessionId?: string): Promise<{ ok: boolean; sessionId: string; key: string }> {
    return this.request('/api/remote/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  remoteScroll(
    deltaY: number,
    deltaX = 0,
    sessionId?: string,
  ): Promise<{ ok: boolean; sessionId: string; deltaX: number; deltaY: number }> {
    return this.request('/api/remote/scroll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deltaY, deltaX, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  getAuthState(sessionId?: string): Promise<AuthStateResponse> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request(`/api/auth/state${qs}`);
  }

  submitAuth(
    values: Record<string, string>,
    action: 'submit' | 'click' = 'submit',
    sessionId?: string,
  ): Promise<{
    ok: boolean;
    sessionId?: string;
    filledCount: number;
    submitted: boolean;
    auth: AuthStateResponse;
  }> {
    return this.request('/api/auth/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values, action, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  getHistory(
    limit?: number,
    opts?: { site?: string; sessionId?: string; includeHidden?: boolean },
  ): Promise<{ items: HistoryItem[]; site?: string | null }> {
    const qs = new URLSearchParams();
    if (typeof limit === 'number' && Number.isFinite(limit)) {
      qs.set('limit', String(Math.trunc(limit)));
    }
    if (opts?.site && opts.site.trim()) {
      qs.set('site', opts.site.trim());
    }
    if (opts?.sessionId && opts.sessionId.trim()) {
      qs.set('sessionId', opts.sessionId.trim());
    }
    if (opts?.includeHidden === false) {
      qs.set('includeHidden', '0');
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request(`/api/history${suffix}`);
  }

  setHistoryItemHidden(id: string, hidden: boolean): Promise<{ ok: boolean; item: HistoryItem }> {
    const trimmed = id.trim();
    if (!trimmed) {
      return Promise.reject(new Error('History item id is required'));
    }
    return this.request(`/api/history/${encodeURIComponent(trimmed)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden }),
    });
  }

  deleteHistoryItem(id: string): Promise<{ ok: boolean; deletedId: string }> {
    const trimmed = id.trim();
    if (!trimmed) {
      return Promise.reject(new Error('History item id is required'));
    }
    return this.request(`/api/history/${encodeURIComponent(trimmed)}`, {
      method: 'DELETE',
    });
  }

  clearHistory(opts?: {
    site?: string;
    sessionId?: string;
  }): Promise<{ ok: boolean; deletedCount: number; site: string | null }> {
    return this.request('/api/history/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(opts?.site ? { site: opts.site } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      }),
    });
  }

  getSettings(): Promise<BridgeSettings> {
    return this.request('/api/settings');
  }

  saveSettings(patch: BridgeSettingsPatch): Promise<{ ok: boolean; settings: BridgeSettings }> {
    return this.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  subscribeEvents(
    onStatus: (ev: StatusEvent) => void,
    onError?: () => void,
    onReply?: (ev: ReplyEvent) => void,
    onSessions?: (ev: SessionsEvent) => void,
  ): () => void {
    this.disconnectEvents();
    if (!this.baseUrl || !this.token) return () => {};
    // EventSource cannot set Authorization headers; query param is documented for SSE only.
    const url = `${this.baseUrl}/api/events?token=${encodeURIComponent(this.token)}`;
    const es = new EventSource(url);
    this.eventSource = es;
    es.addEventListener('status', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as StatusEvent;
        onStatus(parsed);
      } catch {
        // ignore malformed event
      }
    });
    if (onReply) {
      es.addEventListener('reply', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as ReplyEvent;
          onReply(parsed);
        } catch {
          // ignore malformed event
        }
      });
    }
    if (onSessions) {
      es.addEventListener('sessions', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as SessionsEvent;
          onSessions(parsed);
        } catch {
          // ignore malformed event
        }
      });
    }
    es.onerror = () => {
      onError?.();
    };
    return () => {
      es.close();
      if (this.eventSource === es) this.eventSource = null;
    };
  }

  disconnectEvents(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }
}
