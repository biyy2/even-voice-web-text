import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeApiClient } from '../src/api.js';
import {
  applyHistoryResult,
  applyHistoryScopeFilter,
  applySseReplyEvent,
  applyStatusEvent,
  applyStreamingProgress,
  authFieldsSignature,
  beginTypedPrompt,
  buildClovaSettingsPatch,
  buildHudAnswerPages,
  buildHudSiteItems,
  buildHudThinkingScreen,
  buildHudWaitingScreen,
  clampPageIndex,
  cleanAnswerText,
  clearReplyForNewChat,
  collapseHudHistoryToList,
  completeTypedPrompt,
  computeRmsEnergy,
  concatPcmChunks,
  copyTextWithFallback,
  createHudHistoryState,
  createHudMenuState,
  createHudSiteState,
  createInitialReplyState,
  DEFAULT_CLOVA_SPEECH_INVOKE_URL,
  DEFAULT_CONCISE_SUFFIX_EN,
  DEFAULT_CONCISE_SUFFIX_KO,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_HISTORY_SCOPE,
  DEFAULT_KEEP_SITE_CONNECTED,
  DEFAULT_PREVIEW_SYNC_INTERVAL_MS,
  DEFAULT_QUIET_VOICE_BOOST,
  encodePcm16ToWav,
  expandHudHistorySelection,
  extractHudGestureEventType,
  failTypedPrompt,
  filterHistoryBySite,
  findMatchingBookmarkName,
  formatHistoryScopeTitle,
  formatHudHeader,
  formatHudSttTiming,
  formatHudWaitingLine,
  formatPageIndicator,
  formatReplyMeta,
  formatSttDuration,
  formatSttProviderLabel,
  formatWebViewHistoryRow,
  formatWebViewSttTiming,
  getCurrentHudHistoryScreen,
  getDefaultConciseSuffix,
  getHudMenuItems,
  getHudOsMenuItems,
  getHudPageDisplay,
  getVisibleHistoryItems,
  HISTORY_LIMIT_OPTIONS,
  HUD_HISTORY_VISIBLE_ROWS,
  HUD_MENU_IDS,
  HUD_MENU_ITEM_MAX_CHARS,
  HUD_MENU_ITEMS,
  HUD_OS_MENU_ITEM_MAX_UTF8_BYTES,
  HUD_SITE_VISIBLE_ROWS,
  isBlankBrowserUrl,
  isDefaultConciseSuffix,
  isRawGenericProfileDisplay,
  LEGACY_DEFAULT_CONCISE_SUFFIX,
  mapTapToViewportCoords,
  markTypedPromptAuthRequired,
  moveHudHistorySelection,
  moveHudMenuSelection,
  moveHudSiteSelection,
  normalizeClovaInvokeUrlForInput,
  normalizeEventType,
  normalizeHistoryLimit,
  normalizeHistoryScope,
  normalizeKeepAliveSettings,
  normalizeKeepSiteConnected,
  normalizePcmChunk,
  normalizePromptMode,
  normalizeQuietVoiceBoost,
  normalizeQuietVoiceStt,
  quietVoiceSttParam,
  DEFAULT_QUIET_VOICE_STT,
  normalizeSiteKey,
  paginateForHud,
  parsePairingInput,
  parseStoredConfig,
  PreviewSyncController,
  PromptModeSyncController,
  pruneExpandedHistoryIds,
  QuietVoiceBoostSync,
  renderHudHistoryList,
  renderHudMenu,
  renderHudSiteList,
  resolveAutoRestoreUrl,
  resolveClearHistoryConfirmMessage,
  resolveConciseSuffixForSave,
  resolveConciseSuffixUiState,
  resolveDisplaySiteLabel,
  resolveHistoryBookmarkName,
  resolveHistoryRequestOpts,
  resolveHudPages,
  resolveSessionDisplayLabel,
  selectHistoryReply,
  shouldSyncBridgeSetting,
  SiteSwitchCoordinator,
  stepHudHistoryDetailPage,
  stepPageIndex,
  stepReplyPage,
  stringDisplayWidth,
  toggleExpandedHistoryId,
  truncateCodePointsSafe,
  truncateUtf8BytesSafe,
  updateConciseSuffixForLanguage,
  updateConciseSuffixFromInput,
} from '../src/shared.js';
import { AppStorage } from '../src/storage.js';

describe('App shared pure functions', () => {
  it('normalizes protobuf-omitted CLICK_EVENT (undefined -> 0)', () => {
    assert.equal(normalizeEventType(undefined), 0);
    assert.equal(normalizeEventType(null), 0);
    assert.equal(normalizeEventType(1), 1);
    assert.equal(normalizeEventType(3), 3);
  });

  it('parses evwt://pair URI and plain bridge URLs', () => {
    const uri = parsePairingInput('evwt://pair?url=https%3A%2F%2Fbridge.example%3A8788%2F&token=dummy-tok-123');
    assert.equal(uri.url, 'https://bridge.example:8788');
    assert.equal(uri.token, 'dummy-tok-123');

    const plain = parsePairingInput('bridge.example:8788/');
    assert.equal(plain.url, 'https://bridge.example:8788');
    assert.equal(plain.token, null);

    assert.throws(() => parsePairingInput('evwt://pair?token=missing-url'));
    assert.throws(() => parsePairingInput(''));
  });

  it('cleans markdown/citations and paginates Korean and ASCII text', () => {
    const cleaned = cleanAnswerText('### Title\n**Hello** [1] `world`\n* Bullet\nCopy\nInternal Sources 2');
    assert.equal(cleaned.sources, 2);
    assert.ok(!cleaned.text.includes('###'));
    assert.ok(!cleaned.text.includes('**'));
    assert.ok(!cleaned.text.includes('[1]'));
    assert.ok(!cleaned.text.includes('Copy'));
    assert.ok(cleaned.text.includes('- Bullet'));

    const pages = paginateForHud('한글 테스트 문장입니다. '.repeat(22), {
      maxCols: 40,
      linesPerPage: 8,
      sources: cleaned.sources,
    });
    assert.ok(pages.length >= 2);
    assert.ok(pages[0].endsWith(`1/${pages.length}  Sources: 2`));
  });

  it('concatenates PCM chunks, encodes WAV header, and computes RMS energy', () => {
    const c1 = new Uint8Array([0, 0, 0, 16]); // 2 samples
    const c2 = new Uint8Array([0, -16 & 0xff]); // 1 sample
    const combined = concatPcmChunks([c1, c2]);
    assert.equal(combined.byteLength, 6);
    assert.ok(computeRmsEnergy(combined) > 0);
    assert.equal(computeRmsEnergy(new Uint8Array(4)), 0);

    const wav = encodePcm16ToWav(combined, 16000, 1);
    const view = new DataView(wav);
    assert.equal(wav.byteLength, 44 + 6);
    assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), 'RIFF');
    assert.equal(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)), 'WAVE');
    assert.equal(view.getUint32(24, true), 16000);
    assert.equal(view.getUint16(22, true), 1);
    assert.equal(view.getUint32(40, true), 6);
  });
});

describe('parseStoredConfig', () => {
  it('ignores legacy micSource phone while preserving all other saved settings', () => {
    const cfg = parseStoredConfig({
      bridgeUrl: 'https://bridge.example:8788',
      token: 'dummy-tok-123',
      rememberToken: '1',
      micSource: 'phone',
      promptMode: 'detailed',
      whisperLang: 'ko',
    });
    assert.deepEqual(cfg, {
      bridgeUrl: 'https://bridge.example:8788',
      token: 'dummy-tok-123',
      rememberToken: true,
      promptMode: 'detailed',
      whisperLang: 'ko',
      audioUploadFormat: 'auto',
      quietVoiceBoost: false,
      quietVoiceStt: 'elevenlabs',
      confirmBeforeSend: false,
      confirmAutoSeconds: 3,
      historyLimit: 20,
      historyScope: 'all',
    });
    assert.equal('micSource' in cfg, false);

    const noRemember = parseStoredConfig({
      bridgeUrl: 'https://bridge.example:8788',
      token: 'dummy-tok-123',
      rememberToken: '0',
      micSource: 'phone',
    });
    assert.deepEqual(noRemember, {
      bridgeUrl: 'https://bridge.example:8788',
      token: '',
      rememberToken: false,
      promptMode: 'concise',
      whisperLang: 'auto',
      audioUploadFormat: 'auto',
      quietVoiceBoost: false,
      quietVoiceStt: 'elevenlabs',
      confirmBeforeSend: false,
      confirmAutoSeconds: 3,
      historyLimit: 20,
      historyScope: 'all',
    });

    assert.equal(parseStoredConfig({ audioUploadFormat: 'wav' }).audioUploadFormat, 'wav');
    assert.equal(parseStoredConfig({ audioUploadFormat: 'opus' }).audioUploadFormat, 'auto');
    assert.equal(parseStoredConfig({ audioUploadFormat: 'invalid' }).audioUploadFormat, 'auto');

    assert.equal(parseStoredConfig({ historyLimit: '50' }).historyLimit, 50);
    assert.equal(parseStoredConfig({ historyLimit: '10' }).historyLimit, 10);
    assert.equal(parseStoredConfig({ historyLimit: '999' }).historyLimit, 50);
    assert.equal(parseStoredConfig({ historyLimit: 'abc' }).historyLimit, 20);
    assert.equal(parseStoredConfig({}).historyScope, 'all');
    assert.equal(parseStoredConfig({ historyScope: 'site' }).historyScope, 'site');
    assert.equal(parseStoredConfig({ historyScope: 'all' }).historyScope, 'all');
    assert.equal(parseStoredConfig({ historyScope: 'invalid' }).historyScope, 'all');
  });
});

describe('authFieldsSignature', () => {
  it('is stable for identical fields and differs on change', () => {
    const a = [{ id: 'e', type: 'email', label: 'Email' }];
    assert.equal(authFieldsSignature(a), authFieldsSignature([{ ...a[0]! }]));
    assert.notEqual(authFieldsSignature(a), authFieldsSignature([{ id: 'e', type: 'password', label: 'Email' }]));
  });
});

describe('Reply / HUD Preview pagination helpers', () => {
  it('clamps, steps, and formats page indicators safely', () => {
    assert.equal(clampPageIndex(-2, 3), 0);
    assert.equal(clampPageIndex(1, 3), 1);
    assert.equal(clampPageIndex(9, 3), 2);
    assert.equal(clampPageIndex(2, 0), 0);
    assert.equal(clampPageIndex(Number.NaN, 3), 0);

    assert.equal(stepPageIndex(0, -1, 3), 0);
    assert.equal(stepPageIndex(0, 1, 3), 1);
    assert.equal(stepPageIndex(2, 1, 3), 2);

    assert.equal(formatPageIndicator(0, 0), 'Page 0/0');
    assert.equal(formatPageIndicator(0, 3), 'Page 1/3');
    assert.equal(formatPageIndicator(5, 3), 'Page 3/3');

    const empty = getHudPageDisplay([], 0);
    assert.equal(empty.total, 0);
    assert.equal(empty.label, 'Page 0/0');
    assert.equal(empty.canPrev, false);
    assert.equal(empty.canNext, false);

    const mid = getHudPageDisplay(['p1', 'p2', 'p3'], 1);
    assert.equal(mid.text, 'p2');
    assert.equal(mid.label, 'Page 2/3');
    assert.equal(mid.canPrev, true);
    assert.equal(mid.canNext, true);
  });

  it('prefers provided HUD pages and falls back to cleaning and paginating raw text', () => {
    assert.deepEqual(resolveHudPages('raw', ['page A', 'page B']), ['page A', 'page B']);
    assert.deepEqual(resolveHudPages('   ', []), []);
    const fallback = resolveHudPages('**Hello** world\nInternal Sources 3', []);
    assert.ok(fallback.length >= 1);
    assert.ok(fallback[0]!.includes('Hello world'));
    assert.ok(fallback[0]!.includes('Sources: 3'));
  });
});

describe('Reply / HUD Preview state machine', () => {
  const sampleItem = {
    id: 'h1',
    ts: '2026-12-27T12:34:56.000Z',
    profile: 'chatgpt',
    prompt: 'First Q',
    answer: 'First A',
    pages: ['First A\n1/2', 'cont\n2/2'],
    sources: 1,
  };

  it('populates on initial connect when empty and ignores empty history', () => {
    const init = createInitialReplyState();
    assert.equal(applyHistoryResult(init, [], 'initial'), init);

    const populated = applyHistoryResult(init, [sampleItem], 'initial');
    assert.equal(populated.status, 'done');
    assert.equal(populated.origin, 'initial');
    assert.equal(populated.historyId, 'h1');
    assert.equal(populated.prompt, 'First Q');
    assert.equal(populated.answer, 'First A');
    assert.equal(populated.pages.length, 2);
    assert.equal(formatReplyMeta(populated), 'chatgpt · 12:34:56 · Sources: 1');
  });

  it('clears prior answer when sending a typed prompt and preserves prompt during SSE progress', () => {
    let s = applyHistoryResult(createInitialReplyState(), [sampleItem], 'initial');
    s = beginTypedPrompt(s, 'New question', 1, ['h1']);
    assert.equal(s.status, 'sending');
    assert.equal(s.prompt, 'New question');
    assert.equal(s.answer, '');
    assert.deepEqual(s.pages, []);

    const sending = applyStatusEvent(s, { phase: 'sending', message: 'Sending to ChatGPT...', ts: 't1' });
    assert.equal(sending.state.status, 'sending');
    assert.equal(sending.state.prompt, 'New question');

    const waiting = applyStatusEvent(sending.state, { phase: 'waiting', message: 'Waiting for reply...', ts: 't2' });
    assert.equal(waiting.state.status, 'progress');
    assert.equal(waiting.state.prompt, 'New question');

    const streaming = applyStatusEvent(waiting.state, { phase: 'streaming', message: 'Receiving reply...', ts: 't3' });
    assert.equal(streaming.state.status, 'progress');
    assert.equal(streaming.state.statusLabel, 'Receiving reply');

    // Old pre-request history must not overwrite an in-flight typed prompt
    const staleHist = applyHistoryResult(streaming.state, [sampleItem], 'sse_done');
    assert.equal(staleHist, streaming.state);

    const completed = completeTypedPrompt(
      streaming.state,
      1,
      { authRequired: false, transcript: 'New question', answer: 'New answer', pages: ['New answer\n1/2', 'p2\n2/2'], sources: null, profile: 'chatgpt' },
      1000,
    );
    assert.equal(completed.status, 'done');
    assert.equal(completed.answer, 'New answer');
    assert.equal(completed.pages.length, 2);
  });

  it('handles HTTP completion racing ahead of SSE progress/done and preserves page index', () => {
    let s = beginTypedPrompt(createInitialReplyState(), 'Race Q', 2, ['h1']);
    s = completeTypedPrompt(
      s,
      2,
      { authRequired: false, transcript: 'Race Q', answer: 'Race A', pages: ['p1', 'p2'], sources: null, profile: 'chatgpt' },
      2000,
    );
    s = stepReplyPage(s, 1);
    assert.equal(s.pageIndex, 1);

    // Late SSE sending/waiting/streaming from the same prompt must not overwrite done reply
    const lateSending = applyStatusEvent(s, { phase: 'sending', message: 'Sending...', ts: 's1' }, 2200);
    assert.equal(lateSending.state.status, 'done');
    assert.equal(lateSending.state.answer, 'Race A');
    assert.equal(lateSending.state.pageIndex, 1);

    const lateWaiting = applyStatusEvent(lateSending.state, { phase: 'waiting', message: 'Waiting...', ts: 's2' }, 2300);
    assert.equal(lateWaiting.state.status, 'done');
    assert.equal(lateWaiting.state.answer, 'Race A');

    const doneEv = applyStatusEvent(lateWaiting.state, { phase: 'done', message: 'Reply ready (2 pages)', ts: 's3' }, 2400);
    assert.equal(doneEv.shouldFetchHistory, true);

    const linked = applyHistoryResult(
      doneEv.state,
      [{ id: 'h2', ts: '2026-12-27T12:35:00.000Z', profile: 'chatgpt', prompt: 'Race Q', answer: 'Race A', pages: ['p1', 'p2'], sources: null }],
      'sse_done',
    );
    assert.equal(linked.status, 'done');
    assert.equal(linked.historyId, 'h2');
    assert.equal(linked.pageIndex, 1);
  });

  it('ignores stale requestSeq results and duplicate SSE events', () => {
    let s = beginTypedPrompt(createInitialReplyState(), 'Q1', 1);
    s = beginTypedPrompt(s, 'Q2', 2);

    assert.equal(
      completeTypedPrompt(s, 1, { authRequired: false, transcript: 'Q1', answer: 'A1', pages: ['A1'], profile: 'p' }),
      s,
    );
    assert.equal(failTypedPrompt(s, 1, 'old err'), s);
    assert.equal(markTypedPromptAuthRequired(s, 1, 'login'), s);

    const ev = { phase: 'waiting', message: 'Waiting...', ts: 'same-ts' };
    const first = applyStatusEvent(s, ev);
    const dup = applyStatusEvent(first.state, ev);
    assert.equal(dup.state, first.state);
    assert.equal(dup.shouldFetchHistory, false);
  });

  it('handles voice prompt lifecycle via SSE and no-speech recovery', () => {
    let s = applyHistoryResult(createInitialReplyState(), [sampleItem], 'initial');
    const tr = applyStatusEvent(s, { phase: 'transcribing', message: 'Transcribing...', ts: 'v1' });
    assert.equal(tr.state.status, 'progress');
    assert.equal(tr.state.statusLabel, 'Transcribing');
    assert.equal(tr.state.answer, '');
    assert.equal(tr.state.prompt, '');

    const noSpeech = applyStatusEvent(tr.state, { phase: 'idle', message: 'No speech detected', ts: 'v2' });
    assert.equal(noSpeech.state.status, 'empty');
    assert.equal(noSpeech.state.statusDetail, 'No speech detected.');

    const tr2 = applyStatusEvent(noSpeech.state, { phase: 'transcribing', message: 'Transcribing...', ts: 'v3' });
    const done = applyStatusEvent(tr2.state, { phase: 'done', message: 'Reply ready (1 page)', ts: 'v4' });
    assert.equal(done.shouldFetchHistory, true);

    const voiceItem = {
      id: 'h-voice',
      ts: '2026-12-27T12:40:00.000Z',
      profile: 'chatgpt',
      prompt: 'Voice Q',
      answer: 'Voice A',
      pages: ['Voice A\n1/1'],
      sources: null,
    };
    const loaded = applyHistoryResult(done.state, [voiceItem, sampleItem], 'sse_done');
    assert.equal(loaded.status, 'done');
    assert.equal(loaded.origin, 'sse');
    assert.equal(loaded.prompt, 'Voice Q');
    assert.equal(loaded.answer, 'Voice A');
  });

  it('clears on New Chat and prevents old history from reappearing', () => {
    let s = applyHistoryResult(createInitialReplyState(), [sampleItem], 'initial');
    s = clearReplyForNewChat(s, ['h1']);
    assert.equal(s.status, 'empty');
    assert.equal(s.statusLabel, 'New chat');
    assert.equal(s.answer, '');

    assert.equal(applyHistoryResult(s, [sampleItem], 'initial'), s);
    assert.equal(applyHistoryResult(s, [sampleItem], 'manual'), s);
    assert.equal(applyHistoryResult(s, [sampleItem], 'sse_done'), s);

    // Brand new history item after New Chat should appear on SSE done
    const newer = { ...sampleItem, id: 'h-new', prompt: 'After new chat', answer: 'Fresh answer' };
    const afterNew = applyHistoryResult(s, [newer, sampleItem], 'sse_done');
    assert.equal(afterNew.status, 'done');
    assert.equal(afterNew.historyId, 'h-new');

    // In-flight typed prompt cancelled by New Chat must be ignored when it resolves later
    const inflight = beginTypedPrompt(createInitialReplyState(), 'Cancelled', 5);
    const cleared = clearReplyForNewChat(inflight, []);
    assert.equal(
      completeTypedPrompt(cleared, 5, { authRequired: false, transcript: 'Cancelled', answer: 'Late', pages: ['Late'], profile: 'p' }),
      cleared,
    );
  });

  it('pins selected history item against background progress and applies SSE reply events', () => {
    let s = selectHistoryReply(createInitialReplyState(), sampleItem);
    assert.equal(s.origin, 'history');
    assert.equal(s.pinnedHistoryId, 'h1');
    assert.equal(formatReplyMeta(s), 'History · chatgpt · 12:34:56 · Sources: 1');

    const bgWait = applyStatusEvent(s, { phase: 'waiting', message: 'Waiting...', ts: 'b1' });
    assert.equal(bgWait.state.historyId, 'h1');
    assert.equal(bgWait.state.answer, 'First A');

    const replied = applySseReplyEvent(bgWait.state, {
      id: 'h-live',
      prompt: 'Live Q',
      answer: 'Live A',
      profile: 'chatgpt',
      ts: '2026-12-27T12:45:00.000Z',
    });
    assert.equal(replied.status, 'done');
    assert.equal(replied.historyId, 'h-live');
    assert.equal(replied.prompt, 'Live Q');
    assert.equal(replied.answer, 'Live A');
    assert.ok(replied.pages.length >= 1);
  });

  it('recovers voice reply when sse_done is followed by idle or superseded by manual refresh', () => {
    const voiceItem = {
      id: 'h-voice-race',
      ts: '2026-12-27T12:50:00.000Z',
      profile: 'chatgpt',
      prompt: 'Voice race Q',
      answer: 'Voice race A',
      pages: ['Voice race A\n1/1'],
      sources: null,
    };

    const tr = applyStatusEvent(createInitialReplyState(), {
      phase: 'transcribing',
      message: 'Transcribing...',
      ts: 'vr1',
    });
    const done = applyStatusEvent(tr.state, {
      phase: 'done',
      message: 'Reply ready (1 page)',
      ts: 'vr2',
    });
    assert.equal(done.shouldFetchHistory, true);
    assert.equal(done.state.pendingSseDoneHistory, true);

    // Ordinary idle after done must keep pendingSseDoneHistory until history resolves
    const afterIdle = applyStatusEvent(done.state, {
      phase: 'idle',
      message: 'Ready',
      ts: 'vr3',
    });
    assert.equal(afterIdle.state.pendingSseDoneHistory, true);

    // Even if a manual history fetch supersedes sse_done, it resolves the voice reply
    const resolved = applyHistoryResult(afterIdle.state, [voiceItem, sampleItem], 'manual');
    assert.equal(resolved.status, 'done');
    assert.equal(resolved.origin, 'sse');
    assert.equal(resolved.historyId, 'h-voice-race');
    assert.equal(resolved.answer, 'Voice race A');
    assert.equal(resolved.pendingSseDoneHistory, false);

    // Empty history after done while in progress exits progress instead of sticking
    const emptyResolved = applyHistoryResult(afterIdle.state, [], 'manual');
    assert.equal(emptyResolved.status, 'empty');
    assert.equal(emptyResolved.statusDetail, 'No saved reply found.');
    assert.equal(emptyResolved.pendingSseDoneHistory, false);
  });

  it('clears pendingSseDoneHistory on user history selection and New chat', () => {
    const newerVoice = {
      id: 'h-voice-new',
      ts: '2026-12-27T12:55:00.000Z',
      profile: 'chatgpt',
      prompt: 'Newer voice Q',
      answer: 'Newer voice A',
      pages: ['Newer voice A\n1/1'],
      sources: null,
    };

    const tr = applyStatusEvent(createInitialReplyState(), {
      phase: 'transcribing',
      message: 'Transcribing...',
      ts: 'uc1',
    });
    const done = applyStatusEvent(tr.state, {
      phase: 'done',
      message: 'Reply ready (1 page)',
      ts: 'uc2',
    });
    assert.equal(done.state.pendingSseDoneHistory, true);

    // User selects an older history item before history fetch finishes
    const selected = selectHistoryReply(done.state, sampleItem);
    assert.equal(selected.pendingSseDoneHistory, false);
    assert.equal(selected.historyId, 'h1');
    const afterManualSelected = applyHistoryResult(selected, [newerVoice, sampleItem], 'manual');
    assert.equal(afterManualSelected.historyId, 'h1');
    assert.equal(afterManualSelected.origin, 'history');

    // User starts New chat before history fetch finishes
    const cleared = clearReplyForNewChat(done.state, ['h1']);
    assert.equal(cleared.pendingSseDoneHistory, false);
    assert.equal(cleared.status, 'empty');
    assert.equal(cleared.statusLabel, 'New chat');
    const afterManualCleared = applyHistoryResult(cleared, [newerVoice, sampleItem], 'manual');
    assert.equal(afterManualCleared.status, 'empty');
    assert.equal(afterManualCleared.statusLabel, 'New chat');
  });
});

describe('Keep-alive settings normalization', () => {
  it('defaults cleanly when older bridge omits keep-alive fields and clamps invalid values', () => {
    assert.deepEqual(normalizeKeepAliveSettings(undefined), {
      keepAliveIntervalMin: 60,
      keepAliveReload: false,
      keepAliveReloadHours: 1,
    });
    assert.deepEqual(
      normalizeKeepAliveSettings({ keepAliveIntervalMin: 0, keepAliveReload: true, keepAliveReloadHours: 12 }),
      {
        keepAliveIntervalMin: 0,
        keepAliveReload: true,
        keepAliveReloadHours: 12,
      },
    );
    assert.deepEqual(
      normalizeKeepAliveSettings({ keepAliveIntervalMin: 999, keepAliveReload: 'true', keepAliveReloadHours: 0 }),
      {
        keepAliveIntervalMin: 720,
        keepAliveReload: true,
        keepAliveReloadHours: 1,
      },
    );
    assert.deepEqual(
      normalizeKeepAliveSettings({ keepAliveIntervalMin: 'bad', keepAliveReload: 'nope', keepAliveReloadHours: 'x' }),
      {
        keepAliveIntervalMin: 60,
        keepAliveReload: false,
        keepAliveReloadHours: 1,
      },
    );
  });
});

describe('Compact G2 HUD header and Q/A layout', () => {
  it('formats 3-part one-line headers for all states with Full mode and no mic source', () => {
    const idleReady = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise' });
    assert.equal(idleReady, 'Work Portal | Concise | Ready (Tap to talk)');
    assert.ok(!idleReady.includes('\n'));
    assert.ok(!/mic|glasses|phone/i.test(idleReady));

    const idleOffline = formatHudHeader({ site: 'Work Portal', connected: false, mode: 'concise' });
    assert.equal(idleOffline, 'Work Portal | Concise | Not paired');
    assert.ok(!idleOffline.includes('\n'));

    const idleFull = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'detailed' });
    assert.equal(idleFull, 'Work Portal | Full | Ready (Tap to talk)');

    const offlineFull = formatHudHeader({ site: 'Bridge', connected: false, mode: 'detailed' });
    assert.equal(offlineFull, 'Bridge | Full | Not paired');

    const recording = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise', state: 'recording' });
    assert.equal(recording, 'Work Portal | Concise | Listening (Tap to end)');
    assert.ok(!recording.includes('\n'));

    const transcribing = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise', state: 'transcribing' });
    assert.equal(transcribing, 'Work Portal | Concise | Transcribing...');
    assert.ok(!transcribing.includes('음성번역중'));

    const thinking = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise', state: 'thinking' });
    assert.equal(thinking, 'Work Portal | Concise | Thinking...');
  });

  it('truncates long ASCII and CJK site names by display width so header stays on one line', () => {
    const longAscii = formatHudHeader({
      site: 'Very Long Enterprise Assistant Workspace Name',
      connected: true,
      mode: 'concise',
      state: 'recording',
      maxCols: 48,
    });
    assert.ok(!longAscii.includes('\n'));
    assert.ok(longAscii.includes(' | Concise | Listening (Tap to end)'));
    assert.ok(longAscii.includes('...'));
    assert.ok(!longAscii.includes(' ...'));
    assert.ok(stringDisplayWidth(longAscii) <= 48);

    const longCjk = formatHudHeader({
      site: '엔터프라이즈사내어시스턴트워크스페이스',
      connected: true,
      mode: 'concise',
      state: 'idle',
      maxCols: 48,
    });
    assert.ok(!longCjk.includes('\n'));
    assert.ok(longCjk.includes(' | Concise | Ready (Tap to talk)'));
    assert.ok(longCjk.includes('...'));
    assert.ok(stringDisplayWidth(longCjk) <= 48);
  });

  it('prepends the one-line header above Q/A and keeps pagination indicators working', () => {
    const header = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise' });
    const pages = buildHudAnswerPages({
      header,
      question: 'What changed today?',
      answer: 'Sentence about release updates. '.repeat(20),
      sources: 2,
    });
    assert.ok(pages.length >= 2);
    assert.ok(pages[0]!.startsWith(`${header}\nQ: What changed today?\nA: `));
    assert.ok(pages[0]!.endsWith(`1/${pages.length}  Sources: 2`));
    assert.ok(pages[pages.length - 1]!.startsWith(`${header}\n`));
    assert.ok(pages[pages.length - 1]!.endsWith(`${pages.length}/${pages.length}  Sources: 2`));

    const fallback = buildHudAnswerPages({ header, pages: ['Body line\n1/1'] });
    assert.deepEqual(fallback, [`${header}\nBody line\n1/1`]);
  });

  it('appends optional STT timing to HUD header only when showSttTime is on and duration is available', () => {
    assert.equal(formatSttDuration(820), '0.8s');
    assert.equal(formatSttDuration(0), '0.0s');
    assert.equal(formatSttProviderLabel('gemini'), 'Gemini');
    assert.equal(formatSttProviderLabel('openai'), 'OpenAI');
    assert.equal(formatSttProviderLabel('clova'), 'CLOVA');
    assert.equal(formatSttProviderLabel('local'), 'Whisper');

    assert.equal(formatHudSttTiming(false, 800), '');
    assert.equal(formatHudSttTiming(true, null), '');
    assert.equal(formatHudSttTiming(true, 1800), 'STT: 1.8s');

    assert.equal(formatWebViewSttTiming(false, 800, 'gemini'), '');
    assert.equal(formatWebViewSttTiming(true, null, 'gemini'), '');
    assert.equal(formatWebViewSttTiming(true, 800, 'gemini'), 'STT: 0.8s · Gemini');
    assert.equal(formatWebViewSttTiming(true, 1250, 'openai'), 'STT: 1.3s · OpenAI');
    assert.equal(formatWebViewSttTiming(true, 450, 'local'), 'STT: 0.5s · Whisper');

    // Off -> exact existing 3-part header unchanged
    assert.equal(
      formatHudHeader({
        site: 'Work Portal',
        connected: true,
        mode: 'concise',
        state: 'thinking',
        showSttTime: false,
        lastSttDurationMs: 800,
      }),
      'Work Portal | Concise | Thinking...',
    );
    assert.equal(
      formatHudHeader({
        site: 'Work Portal',
        connected: true,
        mode: 'concise',
        state: 'idle',
        showSttTime: false,
        lastSttDurationMs: 800,
      }),
      'Work Portal | Concise | Ready (Tap to talk)',
    );

    // On with null duration -> unchanged
    assert.equal(
      formatHudHeader({
        site: 'Work Portal',
        connected: true,
        mode: 'concise',
        state: 'thinking',
        showSttTime: true,
        lastSttDurationMs: null,
      }),
      'Work Portal | Concise | Thinking...',
    );

    // On with duration -> compact timing appended for thinking and connected idle
    const thinkingTimed = formatHudHeader({
      site: 'Work Portal',
      connected: true,
      mode: 'concise',
      state: 'thinking',
      showSttTime: true,
      lastSttDurationMs: 800,
    });
    assert.equal(thinkingTimed, 'Work Portal | Concise | Thinking... (STT: 0.8s)');
    assert.ok(!thinkingTimed.includes('\n'));

    const idleTimed = formatHudHeader({
      site: 'Work Portal',
      connected: true,
      mode: 'concise',
      state: 'idle',
      showSttTime: true,
      lastSttDurationMs: 800,
    });
    assert.equal(idleTimed, 'Work Portal | Concise | Ready · STT: 0.8s');
    assert.ok(!idleTimed.includes('\n'));

    // Recording, transcribing, and offline remain unchanged
    assert.equal(
      formatHudHeader({
        site: 'Work Portal',
        connected: true,
        mode: 'concise',
        state: 'recording',
        showSttTime: true,
        lastSttDurationMs: 800,
      }),
      'Work Portal | Concise | Listening (Tap to end)',
    );
    assert.equal(
      formatHudHeader({
        site: 'Work Portal',
        connected: true,
        mode: 'concise',
        state: 'transcribing',
        showSttTime: true,
        lastSttDurationMs: 800,
      }),
      'Work Portal | Concise | Transcribing...',
    );
    assert.equal(
      formatHudHeader({
        site: 'Work Portal',
        connected: false,
        mode: 'concise',
        state: 'idle',
        showSttTime: true,
        lastSttDurationMs: 800,
      }),
      'Work Portal | Concise | Not paired',
    );

    // Long ASCII & CJK site names still fit within maxCols on one line
    const longAsciiTimed = formatHudHeader({
      site: 'Very Long Enterprise Assistant Workspace Name',
      connected: true,
      mode: 'concise',
      state: 'idle',
      showSttTime: true,
      lastSttDurationMs: 800,
      maxCols: 48,
    });
    assert.ok(!longAsciiTimed.includes('\n'));
    assert.ok(longAsciiTimed.includes('Ready · STT: 0.8s'));
    assert.ok(stringDisplayWidth(longAsciiTimed) <= 48);

    const longCjkTimed = formatHudHeader({
      site: '엔터프라이즈사내어시스턴트워크스페이스',
      connected: true,
      mode: 'concise',
      state: 'thinking',
      showSttTime: true,
      lastSttDurationMs: 1200,
      maxCols: 48,
    });
    assert.ok(!longCjkTimed.includes('\n'));
    assert.ok(longCjkTimed.includes('Thinking... (STT: 1.2s)'));
    assert.ok(stringDisplayWidth(longCjkTimed) <= 48);
  });
});

describe('HUD gesture event extraction (textEvent, listEvent, sysEvent)', () => {
  it('handles sysEvent tap (explicit and protobuf-omitted), scroll, and double click', () => {
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: 0 } }), 0);
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: undefined } }), 0);
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: 1 } }), 1);
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: 2 } }), 2);
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: 3 } }), 3);
  });

  it('guards non-click sysEvent payloads such as IMU data and exit reasons', () => {
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: 8, imuData: { x: 0, y: 0, z: 0 } } }), 8);
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: undefined, imuData: { x: 1 } } }), null);
    assert.equal(extractHudGestureEventType({ sysEvent: { eventType: undefined, systemExitReasonCode: 2 } }), null);
  });

  it('handles textEvent and listEvent, picks one source when multiple exist, and returns null when empty', () => {
    assert.equal(extractHudGestureEventType({ textEvent: { eventType: undefined } }), 0);
    assert.equal(extractHudGestureEventType({ textEvent: { eventType: 2 } }), 2);
    assert.equal(extractHudGestureEventType({ listEvent: { eventType: undefined } }), 0);
    assert.equal(extractHudGestureEventType({ listEvent: { eventType: 3 } }), 3);
    assert.equal(
      extractHudGestureEventType({
        textEvent: { eventType: 2 },
        sysEvent: { eventType: 3 },
      }),
      2,
    );
    assert.equal(extractHudGestureEventType({}), null);
  });
});

interface FakeIntervalEntry {
  id: number;
  fn: () => void;
  ms: number;
  cleared: boolean;
}

function createFakeIntervals() {
  let nextId = 1;
  const entries: FakeIntervalEntry[] = [];
  return {
    entries,
    timers: {
      setInterval(fn: () => void, ms: number) {
        const entry: FakeIntervalEntry = { id: nextId++, fn, ms, cleared: false };
        entries.push(entry);
        return entry.id;
      },
      clearInterval(handle: unknown) {
        const entry = entries.find((e) => e.id === handle);
        if (entry) entry.cleared = true;
      },
    },
    active(): FakeIntervalEntry[] {
      return entries.filter((e) => !e.cleared);
    },
    fireActive(): void {
      for (const e of [...entries]) {
        if (!e.cleared) e.fn();
      }
    },
  };
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

describe('PreviewSyncController', () => {
  it('polls every 700ms only when active, pauses when hidden, and refreshes immediately on resume', async () => {
    assert.equal(DEFAULT_PREVIEW_SYNC_INTERVAL_MS, 700);
    const fake = createFakeIntervals();
    let connected = false;
    let visible = true;
    const fetchCalls: Array<string | null> = [];
    const applied: string[] = [];

    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => connected,
      isVisible: () => visible,
      fetchScreenshot: async (etag) => {
        fetchCalls.push(etag);
        return { changed: true, etag: `"e${fetchCalls.length}"`, image: `img${fetchCalls.length}` };
      },
      applyImage: (img) => {
        applied.push(img);
        return true;
      },
    });

    ctrl.sync(true);
    await flushMicrotasks();
    assert.equal(fake.active().length, 0);
    assert.equal(fetchCalls.length, 0);

    connected = true;
    ctrl.sync(true);
    await flushMicrotasks();
    assert.equal(fake.active().length, 0);
    assert.equal(fetchCalls.length, 1);
    assert.deepEqual(applied, ['img1']);

    ctrl.beginPromptPolling();
    assert.equal(fake.active().length, 1);
    assert.equal(fake.active()[0]!.ms, 700);

    fake.fireActive();
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[1], '"e1"');

    // Pause when hidden
    visible = false;
    ctrl.handleVisibilityChange();
    assert.equal(fake.active().length, 0);
    fake.fireActive();
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 2);

    // Resume and refresh immediately when visible again (polling resumes because prompt is active)
    visible = true;
    ctrl.handleVisibilityChange();
    await flushMicrotasks();
    assert.equal(fake.active().length, 1);
    assert.equal(fetchCalls.length, 3);
    assert.equal(fetchCalls[2], '"e2"');
    ctrl.cancelPromptPolling();
    ctrl.stop();
  });

  it('sends If-None-Match and skips applyImage on 304 or duplicate 200 ETag', async () => {
    const fake = createFakeIntervals();
    const sentEtags: Array<string | null> = [];
    const applied: string[] = [];
    const discarded: string[] = [];
    const responses = [
      { changed: true as const, etag: '"hash-1"', image: 'frame-1' },
      { changed: false as const, etag: '"hash-1"' },
      { changed: true as const, etag: '"hash-1"', image: 'dup-frame-1' },
      { changed: true as const, etag: '"hash-2"', image: 'frame-2' },
    ];
    let idx = 0;

    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => true,
      fetchScreenshot: async (etag) => {
        sentEtags.push(etag);
        return responses[idx++]!;
      },
      applyImage: (img) => {
        applied.push(img);
        return true;
      },
      discardImage: (img) => {
        discarded.push(img);
      },
    });

    ctrl.sync(true);
    ctrl.beginPromptPolling();
    await flushMicrotasks();
    fake.fireActive();
    await flushMicrotasks();
    fake.fireActive();
    await flushMicrotasks();
    fake.fireActive();
    await flushMicrotasks();

    assert.deepEqual(sentEtags, [null, '"hash-1"', '"hash-1"', '"hash-1"']);
    assert.deepEqual(applied, ['frame-1', 'frame-2']);
    assert.deepEqual(discarded, ['dup-frame-1']);
    assert.equal(ctrl.getLastEtag(), '"hash-2"');
    ctrl.cancelPromptPolling();
    ctrl.stop();
  });

  it('avoids overlapping requests and coalesces mid-flight refreshAfterAction calls', async () => {
    const fake = createFakeIntervals();
    const pending: Array<(v: { changed: true; etag: string; image: string }) => void> = [];
    const applied: string[] = [];

    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => true,
      fetchScreenshot: () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
      applyImage: (img) => {
        applied.push(img);
        return true;
      },
    });

    ctrl.sync(true);
    ctrl.beginPromptPolling();
    assert.equal(pending.length, 1);
    assert.equal(ctrl.isInFlight(), true);

    // Periodic tick while in flight must be skipped
    fake.fireActive();
    assert.equal(pending.length, 1);

    // Multiple action refreshes mid-flight coalesce into one follow-up fetch
    void ctrl.refreshAfterAction();
    void ctrl.refreshAfterAction();
    assert.equal(pending.length, 1);

    pending[0]!({ changed: true, etag: '"a"', image: 'img-a' });
    await flushMicrotasks();
    assert.equal(pending.length, 2);
    assert.deepEqual(applied, ['img-a']);

    pending[1]!({ changed: true, etag: '"b"', image: 'img-b' });
    await flushMicrotasks();
    assert.equal(pending.length, 2);
    assert.equal(ctrl.isInFlight(), false);
    assert.deepEqual(applied, ['img-a', 'img-b']);
    ctrl.cancelPromptPolling();
    ctrl.stop();
  });

  it('defers auto-updates while interacting with auth form but allows manual refresh', async () => {
    const fake = createFakeIntervals();
    let defer = true;
    let fetches = 0;
    const applied: string[] = [];

    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => true,
      shouldDeferAutoUpdate: () => defer,
      fetchScreenshot: async () => {
        fetches += 1;
        return { changed: true, etag: `"m${fetches}"`, image: `img-${fetches}` };
      },
      applyImage: (img) => {
        applied.push(img);
        return true;
      },
    });

    ctrl.sync(true);
    ctrl.beginPromptPolling();
    await flushMicrotasks();
    fake.fireActive();
    await flushMicrotasks();
    await ctrl.refreshAfterAction();
    assert.equal(fetches, 0);

    await ctrl.refreshManual();
    assert.equal(fetches, 1);
    assert.deepEqual(applied, ['img-1']);

    defer = false;
    fake.fireActive();
    await flushMicrotasks();
    assert.equal(fetches, 2);
    assert.deepEqual(applied, ['img-1', 'img-2']);
    ctrl.cancelPromptPolling();
    ctrl.stop();
  });

  it('stops on disconnect, resumes on reconnect, and discards stale responses after reset', async () => {
    const fake = createFakeIntervals();
    let connected = true;
    const resolvers: Array<(v: { changed: true; etag: string; image: string }) => void> = [];
    const applied: string[] = [];
    const discarded: string[] = [];

    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => connected,
      isVisible: () => true,
      fetchScreenshot: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
      applyImage: (img) => {
        applied.push(img);
        return true;
      },
      discardImage: (img) => {
        discarded.push(img);
      },
    });

    ctrl.sync(true);
    ctrl.beginPromptPolling();
    assert.equal(resolvers.length, 1);
    ctrl.reset();
    resolvers[0]!({ changed: true, etag: '"old"', image: 'stale-img' });
    await flushMicrotasks();
    assert.deepEqual(applied, []);
    assert.deepEqual(discarded, ['stale-img']);
    assert.equal(ctrl.getLastEtag(), null);

    connected = false;
    ctrl.sync(false);
    assert.equal(fake.active().length, 0);

    connected = true;
    ctrl.sync(true);
    assert.equal(fake.active().length, 1);
    assert.equal(resolvers.length, 2);
    resolvers[1]!({ changed: true, etag: '"new"', image: 'fresh-img' });
    await flushMicrotasks();
    assert.deepEqual(applied, ['fresh-img']);
    assert.equal(ctrl.getLastEtag(), '"new"');
    ctrl.cancelPromptPolling();
    ctrl.stop();
  });
});

describe('Keep site connected helpers', () => {
  it('defaults to true and normalizes boolean-like values', () => {
    assert.equal(DEFAULT_KEEP_SITE_CONNECTED, true);
    assert.equal(normalizeKeepSiteConnected(undefined), true);
    assert.equal(normalizeKeepSiteConnected(true), true);
    assert.equal(normalizeKeepSiteConnected(false), false);
    assert.equal(normalizeKeepSiteConnected('false'), false);
    assert.equal(normalizeKeepSiteConnected('0'), false);
    assert.equal(normalizeKeepSiteConnected('true'), true);
    assert.equal(normalizeKeepSiteConnected('1'), true);
    assert.equal(normalizeKeepSiteConnected('invalid'), true);
  });

  it('detects blank or internal browser URLs', () => {
    assert.equal(isBlankBrowserUrl(''), true);
    assert.equal(isBlankBrowserUrl(null), true);
    assert.equal(isBlankBrowserUrl(undefined), true);
    assert.equal(isBlankBrowserUrl('about:blank'), true);
    assert.equal(isBlankBrowserUrl('ABOUT:BLANK'), true);
    assert.equal(isBlankBrowserUrl('https://example.com/chat'), false);
  });

  it('resolves auto-restore URL only when blank, enabled, not navigating, and lastUrl is valid', () => {
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: 'about:blank',
        phase: 'idle',
        navigatingUrl: null,
        keepSiteConnected: true,
        lastUrl: 'https://example.com/chat',
      }),
      'https://example.com/chat',
    );
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: '',
        keepSiteConnected: true,
        lastUrl: 'https://example.com/chat',
      }),
      'https://example.com/chat',
    );
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: 'https://already-open.example',
        keepSiteConnected: true,
        lastUrl: 'https://example.com/chat',
      }),
      null,
    );
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: 'about:blank',
        keepSiteConnected: false,
        lastUrl: 'https://example.com/chat',
      }),
      null,
    );
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: 'about:blank',
        keepSiteConnected: true,
        lastUrl: 'about:blank',
      }),
      null,
    );
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: 'about:blank',
        phase: 'navigating',
        keepSiteConnected: true,
        lastUrl: 'https://example.com/chat',
      }),
      null,
    );
    assert.equal(
      resolveAutoRestoreUrl({
        currentUrl: 'about:blank',
        phase: 'idle',
        navigatingUrl: 'https://example.com/chat',
        keepSiteConnected: true,
        lastUrl: 'https://example.com/chat',
      }),
      null,
    );
  });
});

describe('G2 HUD menu (Exit removed)', () => {
  it('exposes New Chat, Recent History (All), Switch Site, and Whisper toggle (Toggle Concise intentionally removed) with no Exit item', () => {
    assert.equal(HUD_MENU_ITEMS.length, 4);
    assert.deepEqual(
      HUD_MENU_ITEMS.map((item) => item.itemName),
      ['New Chat', 'Recent History (All)', 'Switch Site', 'Whisper: Off'],
    );
    assert.deepEqual(
      HUD_MENU_ITEMS.map((item) => item.itemID),
      [HUD_MENU_IDS.NEW_CHAT, HUD_MENU_IDS.RECENT_HISTORY, HUD_MENU_IDS.SWITCH_SITE, HUD_MENU_IDS.TOGGLE_WHISPER],
    );
    assert.deepEqual(
      getHudMenuItems('en', { quietVoiceBoost: true }).map((item) => item.itemName),
      ['New Chat', 'Recent History (All)', 'Switch Site', 'Whisper: On'],
    );
    assert.equal('TOGGLE_CONCISE' in HUD_MENU_IDS, false);
    assert.equal('EXIT' in HUD_MENU_IDS, false);
    assert.equal(
      HUD_MENU_ITEMS.some((item) => /exit/i.test(item.itemName)),
      false,
    );

    const renderedOff = renderHudMenu(createHudMenuState(3), { locale: 'en', quietVoiceBoost: false });
    assert.equal(renderedOff.split('\n').length, 6);
    assert.ok(renderedOff.includes('> 4. Whisper: Off'), renderedOff);

    const renderedOn = renderHudMenu(createHudMenuState(3), { locale: 'en', quietVoiceBoost: true });
    assert.equal(renderedOn.split('\n').length, 6);
    assert.ok(renderedOn.includes('> 4. Whisper: On'), renderedOn);
  });
});

describe('History limit and WebView collapsible helpers', () => {
  const sampleItems = Array.from({ length: 60 }, (_, idx) => ({
    id: `h-${idx + 1}`,
    ts: `2026-12-28T05:00:${String(idx % 60).padStart(2, '0')}.000Z`,
    profile: 'chatgpt',
    prompt: `Question ${idx + 1}`,
    answer: `Secret answer body ${idx + 1}. `.repeat(10),
    pages: [],
    sources: null,
  }));

  it('defaults to 20, provides 10/20/50 options, clamps bounds, and slices visible items', () => {
    assert.equal(DEFAULT_HISTORY_LIMIT, 20);
    assert.deepEqual([...HISTORY_LIMIT_OPTIONS], [10, 20, 50]);
    assert.equal(normalizeHistoryLimit(undefined), 20);
    assert.equal(normalizeHistoryLimit('10'), 10);
    assert.equal(normalizeHistoryLimit('20'), 20);
    assert.equal(normalizeHistoryLimit('50'), 50);
    assert.equal(normalizeHistoryLimit(0), 1);
    assert.equal(normalizeHistoryLimit(100), 50);
    assert.equal(normalizeHistoryLimit('invalid'), 20);

    assert.equal(getVisibleHistoryItems(sampleItems).length, 20);
    assert.equal(getVisibleHistoryItems(sampleItems, 10).length, 10);
    assert.equal(getVisibleHistoryItems(sampleItems, 20).length, 20);
    assert.equal(getVisibleHistoryItems(sampleItems, 50).length, 50);
  });

  it('toggles individual items collapsed/expanded independently and prunes stale IDs', () => {
    const empty = new Set<string>();
    const opened1 = toggleExpandedHistoryId(empty, 'h-1');
    assert.equal(opened1.has('h-1'), true);
    assert.equal(empty.has('h-1'), false);

    const opened2 = toggleExpandedHistoryId(opened1, 'h-2');
    assert.equal(opened2.has('h-1'), true);
    assert.equal(opened2.has('h-2'), true);

    const closed1 = toggleExpandedHistoryId(opened2, 'h-1');
    assert.equal(closed1.has('h-1'), false);
    assert.equal(closed1.has('h-2'), true);

    const pruned = pruneExpandedHistoryIds(opened2, ['h-2', 'h-3']);
    assert.equal(pruned.has('h-1'), false);
    assert.equal(pruned.has('h-2'), true);
  });
});

describe('G2 HUD collapsible question-only Recent History state machine', () => {
  const historyItems = Array.from({ length: 60 }, (_, idx) => ({
    id: `item-${idx + 1}`,
    ts: '2026-12-28T05:00:00.000Z',
    profile: 'chatgpt',
    prompt: `User question number ${idx + 1}`,
    answer: `HiddenAnswerToken${idx + 1} detailed explanation. `.repeat(15),
    pages: [],
    sources: idx === 2 ? 2 : null,
  }));

  it('starts collapsed in list view, respects limit 10/20/50, and never leaks answers in list view', () => {
    const defState = createHudHistoryState(historyItems);
    assert.equal(defState.view, 'list');
    assert.equal(defState.items.length, 20);
    assert.equal(defState.selectedIndex, 0);
    assert.equal(defState.windowStart, 0);

    assert.equal(createHudHistoryState(historyItems, 10).items.length, 10);
    assert.equal(createHudHistoryState(historyItems, 50).items.length, 50);

    const listScreen = renderHudHistoryList(defState);
    assert.ok(listScreen.includes('History 1/20'));
    assert.ok(listScreen.includes('> [+] 1. User question number 1'));
    assert.ok(listScreen.includes('  [+] 2. User question number 2'));
    assert.ok(!listScreen.includes('HiddenAnswerToken'));
  });

  it('scrolls through 50 items, expands selected question into paginated detail view, and collapses back keeping position', () => {
    let st = createHudHistoryState(historyItems, 50);
    // Scroll down past first page window
    for (let i = 0; i < 12; i += 1) {
      st = moveHudHistorySelection(st, 1);
    }
    assert.equal(st.selectedIndex, 12);
    assert.equal(st.windowStart, 9);
    const midList = getCurrentHudHistoryScreen(st);
    assert.ok(midList.includes('History 13/50'));
    assert.ok(midList.includes('> [+] 13. User question number 13'));
    assert.ok(!midList.includes('HiddenAnswerToken'));

    // Expand selected question
    st = expandHudHistorySelection(st);
    assert.equal(st.view, 'detail');
    assert.ok(st.detailPages.length >= 2);
    const page1 = getCurrentHudHistoryScreen(st);
    assert.ok(page1.includes('History 13/50 [-]'));
    assert.ok(page1.includes('Q: User question number 13'));
    assert.ok(page1.includes('HiddenAnswerToken13'));

    // Step forward/backward in detail pages
    st = stepHudHistoryDetailPage(st, 1);
    assert.equal(st.detailPageIndex, 1);
    assert.ok(getCurrentHudHistoryScreen(st).includes(`2/${st.detailPages.length}`));
    st = stepHudHistoryDetailPage(st, -1);
    assert.equal(st.detailPageIndex, 0);

    // Collapse back to list preserving selectedIndex and windowStart
    st = collapseHudHistoryToList(st);
    assert.equal(st.view, 'list');
    assert.equal(st.selectedIndex, 12);
    assert.equal(st.windowStart, 9);
    assert.ok(!getCurrentHudHistoryScreen(st).includes('HiddenAnswerToken'));

    // Scroll to bottom and verify clamping at index 49
    for (let i = 0; i < 60; i += 1) {
      st = moveHudHistorySelection(st, 1);
    }
    assert.equal(st.selectedIndex, 49);
    assert.equal(st.windowStart, 46);
    assert.ok(renderHudHistoryList(st).includes('> [+] 50. User question number 50'));
    assert.ok(renderHudHistoryList(st).includes('47-50 of 50'));
  });
});

describe('G2 HUD 288px list windows (Switch Site + Recent History)', () => {
  const G2_MAX_LINES = 6;
  const defaultBookmarks = [
    { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com' },
    { id: 'claude', name: 'Claude', url: 'https://claude.ai' },
    { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com' },
    { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai' },
    { id: 'work-portal', name: 'Work Portal', url: 'https://portal.example.com/assistant' },
  ];

  it('limits both lists to 4 visible rows so header + rows + footer fit 6 HUD lines', () => {
    assert.equal(HUD_SITE_VISIBLE_ROWS, 4);
    assert.equal(HUD_HISTORY_VISIBLE_ROWS, 4);
    const sites = renderHudSiteList(createHudSiteState(buildHudSiteItems([], defaultBookmarks)), { locale: 'en' });
    assert.equal(sites.split('\n').length, G2_MAX_LINES);
    const history = renderHudHistoryList(
      createHudHistoryState(
        Array.from({ length: 5 }, (_, i) => ({
          id: `h-${i}`,
          ts: '2026-12-28T05:00:00.000Z',
          profile: 'chatgpt',
          prompt: `Q${i + 1}`,
          answer: 'A',
          pages: [],
          sources: null,
        })),
      ),
    );
    assert.equal(history.split('\n').length, G2_MAX_LINES);
  });

  it('scrolls the Switch Site window to reveal the 5th item (Work Portal) and back', () => {
    const items = buildHudSiteItems([], defaultBookmarks);
    assert.equal(items.length, 5);
    let st = createHudSiteState(items);
    let screen = renderHudSiteList(st, { locale: 'en' });
    assert.ok(screen.includes('> [-] ChatGPT'));
    assert.ok(screen.includes('[-] Perplexity'));
    assert.ok(!screen.includes('Work Portal'), `5th item must be off-window initially:\n${screen}`);
    assert.ok(screen.includes('1-4 of 5'));

    for (let i = 0; i < 3; i += 1) st = moveHudSiteSelection(st, 1);
    assert.equal(st.selectedIndex, 3);
    assert.equal(st.windowStart, 0);

    st = moveHudSiteSelection(st, 1);
    assert.equal(st.selectedIndex, 4);
    assert.equal(st.windowStart, 1);
    screen = renderHudSiteList(st, { locale: 'en' });
    assert.ok(screen.includes('> [-] Work Portal'), `expected Work Portal selected:\n${screen}`);
    assert.ok(!screen.includes('ChatGPT'));
    assert.ok(screen.includes('Sites 5/5'));
    assert.ok(screen.includes('2-5 of 5'));
    assert.equal(screen.split('\n').length, G2_MAX_LINES);

    // Clamped at the bottom
    assert.equal(moveHudSiteSelection(st, 1), st);

    // Scrolling back up past the window top shifts it back
    for (let i = 0; i < 4; i += 1) st = moveHudSiteSelection(st, -1);
    assert.equal(st.selectedIndex, 0);
    assert.equal(st.windowStart, 0);
    assert.ok(renderHudSiteList(st, { locale: 'en' }).includes('1-4 of 5'));
  });

  it('opens the Switch Site window with an active 5th+ live tab already visible', () => {
    const items = buildHudSiteItems(
      [
        { sessionId: 's-1', url: 'https://chatgpt.com/c/1', profile: 'chatgpt', profileDisplay: 'ChatGPT', active: false },
        { sessionId: 's-2', url: 'https://claude.ai/chat/1', profile: 'claude', profileDisplay: 'Claude', active: false },
        { sessionId: 's-3', url: 'https://gemini.google.com/app', profile: 'gemini', profileDisplay: 'Gemini', active: false },
        {
          sessionId: 's-4',
          url: 'https://portal.example.com/assistant',
          profile: 'generic',
          profileDisplay: 'Work Portal',
          active: true,
        },
      ],
      [...defaultBookmarks, { id: 'extra', name: 'Extra Site', url: 'https://example.org' }],
    );
    // 4 live tabs + Perplexity + Extra Site bookmarks
    assert.equal(items.length, 6);
    const st = createHudSiteState(items);
    assert.equal(st.selectedIndex, 3);
    assert.equal(st.windowStart, 2);
    const screen = renderHudSiteList(st, { locale: 'en' });
    assert.ok(screen.includes('> [*] Work Portal'));
    assert.ok(screen.includes('3-6 of 6'));
    assert.equal(screen.split('\n').length, G2_MAX_LINES);
  });

  it('scrolls the Recent History window past row 4 to reveal items 5..N', () => {
    const items = Array.from({ length: 7 }, (_, i) => ({
      id: `h-${i + 1}`,
      ts: '2026-12-28T05:00:00.000Z',
      profile: 'generic',
      prompt: `Portal question ${i + 1}`,
      answer: 'A',
      pages: [],
      sources: null,
    }));
    let st = createHudHistoryState(items);
    let screen = renderHudHistoryList(st);
    assert.ok(screen.includes('> [+] 1. Portal question 1'));
    assert.ok(screen.includes('[+] 4. Portal question 4'));
    assert.ok(!screen.includes('Portal question 5'));
    assert.ok(screen.includes('1-4 of 7'));

    for (let i = 0; i < 4; i += 1) st = moveHudHistorySelection(st, 1);
    assert.equal(st.selectedIndex, 4);
    assert.equal(st.windowStart, 1);
    screen = renderHudHistoryList(st);
    assert.ok(screen.includes('> [+] 5. Portal question 5'));
    assert.ok(!screen.includes('Portal question 1'));
    assert.ok(screen.includes('2-5 of 7'));
    assert.equal(screen.split('\n').length, G2_MAX_LINES);

    for (let i = 0; i < 10; i += 1) st = moveHudHistorySelection(st, 1);
    assert.equal(st.selectedIndex, 6);
    assert.equal(st.windowStart, 3);
    assert.ok(renderHudHistoryList(st).includes('4-7 of 7'));

    for (let i = 0; i < 4; i += 1) st = moveHudHistorySelection(st, -1);
    assert.equal(st.selectedIndex, 2);
    assert.equal(st.windowStart, 2);
  });
});

describe('PCM normalization, odd-byte WAV alignment, thinking screen, and manual preview refresh', () => {
  it('normalizes Uint8Array, ArrayBuffer, number[], and base64 audio chunks and aligns odd-byte WAV', () => {
    const sample = new Uint8Array([0x12, 0x34, 0x80, 0xff]);
    assert.deepEqual(normalizePcmChunk(sample), sample);
    assert.deepEqual(normalizePcmChunk(sample.buffer.slice(0)), sample);
    assert.deepEqual(normalizePcmChunk([0x12, 0x34, 0x80, 0xff]), sample);
    assert.deepEqual(normalizePcmChunk(Buffer.from(sample).toString('base64')), sample);
    assert.equal(normalizePcmChunk(null), null);
    assert.equal(normalizePcmChunk([]), null);
    assert.equal(normalizePcmChunk('not-base64!!!'), null);

    // Mutating original buffer must not mutate normalized copy
    const mutable = new Uint8Array([1, 2, 3, 4]);
    const copy = normalizePcmChunk(mutable)!;
    mutable[0] = 99;
    assert.equal(copy[0], 1);

    const oddWav = new DataView(encodePcm16ToWav(new Uint8Array([1, 2, 3, 4, 5]), 16000, 1));
    assert.equal(oddWav.byteLength, 48);
    assert.equal(oddWav.getUint32(4, true), 40);
    assert.equal(oddWav.getUint32(40, true), 4);
  });

  it('builds HUD thinking screen with immediate question line and updates ReplyViewState prompt from SSE transcript', () => {
    const withQ = buildHudThinkingScreen('Work Portal | Concise | Thinking...', '오늘 일정 알려줘');
    assert.equal(withQ, 'Work Portal | Concise | Thinking...\nQ: 오늘 일정 알려줘');
    const withoutQ = buildHudThinkingScreen('Work Portal | Concise | Thinking...', '');
    assert.equal(withoutQ, 'Work Portal | Concise | Thinking...');

    const init = createInitialReplyState();
    const sending = applyStatusEvent(init, {
      phase: 'sending',
      message: 'Sending prompt...',
      ts: '2026-12-28T06:00:00.000Z',
      transcript: '오늘 일정 알려줘',
    });
    assert.equal(sending.state.prompt, '오늘 일정 알려줘');
    assert.equal(sending.state.status, 'sending');

    const waiting = applyStatusEvent(sending.state, {
      phase: 'waiting',
      message: 'Waiting for reply...',
      ts: '2026-12-28T06:00:01.000Z',
      transcript: '오늘 일정 알려줘',
    });
    assert.equal(waiting.state.prompt, '오늘 일정 알려줘');
    assert.equal(waiting.state.status, 'progress');
  });

  it('bypasses stale ETag on manual refresh while keeping If-None-Match on automatic ticks', async () => {
    const fake = createFakeIntervals();
    const sentEtags: Array<string | null> = [];
    let counter = 0;

    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => true,
      fetchScreenshot: async (etag) => {
        sentEtags.push(etag);
        counter += 1;
        return { changed: true, etag: `"e${counter}"`, image: `img-${counter}` };
      },
      applyImage: () => true,
    });

    ctrl.sync(true);
    ctrl.beginPromptPolling();
    await flushMicrotasks();
    fake.fireActive();
    await flushMicrotasks();
    await ctrl.refreshManual();
    fake.fireActive();
    await flushMicrotasks();

    assert.deepEqual(sentEtags, [null, '"e1"', null, '"e3"']);
    ctrl.cancelPromptPolling();
    ctrl.stop();
  });
});

describe('WebView concise suffix default display and save behavior', () => {
  it('shows language-matched default suffix for empty or legacy default values', () => {
    assert.equal(isDefaultConciseSuffix(''), true);
    assert.equal(isDefaultConciseSuffix('   '), true);
    assert.equal(isDefaultConciseSuffix(LEGACY_DEFAULT_CONCISE_SUFFIX), true);
    assert.equal(isDefaultConciseSuffix('Custom concise rule.'), false);

    assert.equal(getDefaultConciseSuffix('ko', 'en'), DEFAULT_CONCISE_SUFFIX_KO);
    assert.equal(getDefaultConciseSuffix('ko-KR', 'en'), DEFAULT_CONCISE_SUFFIX_KO);
    assert.equal(getDefaultConciseSuffix('en', 'ko'), DEFAULT_CONCISE_SUFFIX_EN);
    assert.equal(getDefaultConciseSuffix('ja', 'ko'), DEFAULT_CONCISE_SUFFIX_EN);
    assert.equal(getDefaultConciseSuffix('de', 'ko'), DEFAULT_CONCISE_SUFFIX_EN);
    assert.equal(getDefaultConciseSuffix('auto', 'ko'), DEFAULT_CONCISE_SUFFIX_KO);
    assert.equal(getDefaultConciseSuffix('auto', 'en'), DEFAULT_CONCISE_SUFFIX_EN);

    assert.deepEqual(resolveConciseSuffixUiState('', 'ko', 'en'), {
      usingDefault: true,
      value: DEFAULT_CONCISE_SUFFIX_KO,
    });
    assert.deepEqual(resolveConciseSuffixUiState(LEGACY_DEFAULT_CONCISE_SUFFIX, 'en', 'ko'), {
      usingDefault: true,
      value: DEFAULT_CONCISE_SUFFIX_EN,
    });
    assert.deepEqual(resolveConciseSuffixUiState('', 'auto', 'ko'), {
      usingDefault: true,
      value: DEFAULT_CONCISE_SUFFIX_KO,
    });
    assert.deepEqual(resolveConciseSuffixUiState('', 'auto', 'en'), {
      usingDefault: true,
      value: DEFAULT_CONCISE_SUFFIX_EN,
    });
  });

  it('updates displayed default when language changes, preserves default-following on save, and preserves custom text', () => {
    const koDefault = resolveConciseSuffixUiState('', 'ko', 'en');
    const enDefault = updateConciseSuffixForLanguage(koDefault, 'en', 'en');
    assert.deepEqual(enDefault, {
      usingDefault: true,
      value: DEFAULT_CONCISE_SUFFIX_EN,
    });

    // Saving without editing preserves default-following behavior (saves '')
    assert.equal(resolveConciseSuffixForSave(koDefault, koDefault.value, 'ko', 'en'), '');
    assert.equal(resolveConciseSuffixForSave(enDefault, enDefault.value, 'en', 'en'), '');

    // Typing the exact default text while usingDefault keeps usingDefault true
    const unchanged = updateConciseSuffixFromInput(koDefault, DEFAULT_CONCISE_SUFFIX_KO, 'ko', 'en');
    assert.equal(unchanged.usingDefault, true);

    // Editing marks custom, keeps text across language switches, and saves custom value
    const customState = updateConciseSuffixFromInput(koDefault, '한 줄로만 답해줘.', 'ko', 'en');
    assert.deepEqual(customState, { usingDefault: false, value: '한 줄로만 답해줘.' });
    assert.deepEqual(updateConciseSuffixForLanguage(customState, 'en', 'en'), customState);
    assert.equal(resolveConciseSuffixForSave(customState, customState.value, 'en', 'en'), '한 줄로만 답해줘.');

    // Clearing a custom suffix and saving returns '' -> re-resolves to visible default
    assert.equal(resolveConciseSuffixForSave(customState, '   ', 'en', 'en'), '');
    assert.deepEqual(resolveConciseSuffixUiState('', 'en', 'en'), {
      usingDefault: true,
      value: DEFAULT_CONCISE_SUFFIX_EN,
    });

    // Pre-existing custom suffixes from bridge are preserved verbatim
    const savedCustom = resolveConciseSuffixUiState('Keep it bulleted.', 'ko', 'ko');
    assert.deepEqual(savedCustom, { usingDefault: false, value: 'Keep it bulleted.' });
    assert.deepEqual(updateConciseSuffixForLanguage(savedCustom, 'en', 'en'), savedCustom);
  });
});

describe('Settings sync protection for language and mode', () => {
  it('prevents sync from reverting dirty or focused choices while still syncing fresh defaults', () => {
    // Clean unfocused startup: sync bridge saved 'ko' over default 'auto'
    assert.equal(
      shouldSyncBridgeSetting({ dirty: false, focused: false, incoming: 'ko', current: 'auto' }),
      true,
    );
    // Dirty (unsaved or pending save): do not revert user choice
    assert.equal(
      shouldSyncBridgeSetting({ dirty: true, focused: false, incoming: 'ko', current: 'auto' }),
      false,
    );
    // Focused control: do not overwrite active selection
    assert.equal(
      shouldSyncBridgeSetting({ dirty: false, focused: true, incoming: 'ko', current: 'en' }),
      false,
    );
    // Unchanged or blank incoming: no-op
    assert.equal(
      shouldSyncBridgeSetting({ dirty: false, focused: false, incoming: 'ko', current: 'ko' }),
      false,
    );
    assert.equal(
      shouldSyncBridgeSetting({ dirty: false, focused: false, incoming: '   ', current: 'auto' }),
      false,
    );
    assert.equal(
      shouldSyncBridgeSetting({ dirty: false, focused: false, incoming: undefined, current: 'auto' }),
      false,
    );
  });
});

describe('UX overhaul pure helpers', () => {
  it('maps fullscreen tap coordinates accurately including pillarboxing and letterboxing', () => {
    assert.deepEqual(
      mapTapToViewportCoords({
        clientX: 330,
        clientY: 220,
        rectLeft: 10,
        rectTop: 20,
        rectWidth: 640,
        rectHeight: 400,
        naturalWidth: 1280,
        naturalHeight: 800,
      }),
      { x: 640, y: 400, markerX: 320, markerY: 200 },
    );

    assert.equal(
      mapTapToViewportCoords({
        clientX: 200,
        clientY: 30,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 400,
        rectHeight: 400,
        naturalWidth: 1280,
        naturalHeight: 800,
      }),
      null,
    );
    assert.deepEqual(
      mapTapToViewportCoords({
        clientX: 200,
        clientY: 200,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 400,
        rectHeight: 400,
        naturalWidth: 1280,
        naturalHeight: 800,
      }),
      { x: 640, y: 400, markerX: 200, markerY: 200 },
    );

    assert.equal(
      mapTapToViewportCoords({
        clientX: 100,
        clientY: 250,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 1600,
        rectHeight: 500,
        naturalWidth: 1280,
        naturalHeight: 800,
      }),
      null,
    );
    assert.deepEqual(
      mapTapToViewportCoords({
        clientX: 400,
        clientY: 0,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 1600,
        rectHeight: 500,
        naturalWidth: 1280,
        naturalHeight: 800,
      }),
      { x: 0, y: 0, markerX: 400, markerY: 0 },
    );
  });

  it('copies via Clipboard API and falls back to execCommand when Clipboard API fails', async () => {
    const okClip = await copyTextWithFallback('hello', {
      clipboardWriteText: async () => {},
      execCommandCopy: () => false,
    });
    assert.deepEqual(okClip, { ok: true, method: 'clipboard' });

    const fallback = await copyTextWithFallback('hello', {
      clipboardWriteText: async () => {
        throw new Error('blocked');
      },
      execCommandCopy: (t) => t === 'hello',
    });
    assert.deepEqual(fallback, { ok: true, method: 'execCommand' });

    const none = await copyTextWithFallback('', {
      clipboardWriteText: async () => {},
      execCommandCopy: () => true,
    });
    assert.deepEqual(none, { ok: false, method: 'none' });
  });

  it('normalizes site keys, filters history per site, formats Groq label, and builds menu/site screens', () => {
    assert.equal(formatSttProviderLabel('groq'), 'Groq');
    assert.equal(formatSttProviderLabel('elevenlabs'), 'ElevenLabs');
    assert.equal(formatSttProviderLabel('clova'), 'CLOVA');
    assert.equal(normalizeSiteKey('https://ChatGPT.com/c/123'), 'https://chatgpt.com');

    const filtered = filterHistoryBySite(
      [
        { id: '1', url: 'https://chatgpt.com/c/1' },
        { id: '2', url: 'https://claude.ai/chat/2' },
        { id: '3', url: '' },
      ],
      'https://chatgpt.com/c/99',
    );
    assert.deepEqual(
      filtered.map((x) => x.id),
      ['1', '3'],
    );

    const menuState = moveHudMenuSelection(createHudMenuState(), 2);
    const renderedMenu = renderHudMenu(menuState, { locale: 'en' });
    assert.ok(renderedMenu.includes('> 3. Switch Site'));

    const siteItems = buildHudSiteItems(
      [{ sessionId: 's-1', url: 'https://chatgpt.com/c/1', profile: 'chatgpt', profileDisplay: 'ChatGPT', active: true }],
      [
        { id: 'bm1', name: 'ChatGPT', url: 'https://chatgpt.com' },
        { id: 'bm2', name: 'Gemini', url: 'https://gemini.google.com' },
      ],
    );
    assert.equal(siteItems.length, 2);
    assert.equal(siteItems[0]!.isLive, true);
    assert.equal(siteItems[1]!.isLive, false);
    const renderedSites = renderHudSiteList(createHudSiteState(siteItems), { locale: 'en' });
    assert.ok(renderedSites.includes('[*] ChatGPT'));
    assert.ok(renderedSites.includes('[-] Gemini'));
  });
});

describe('SiteSwitchCoordinator (WebView bookmarks / tab picker / HUD site switching)', () => {
  interface FakeList {
    activeSessionId: string | null;
  }
  interface FakeResult extends FakeList {
    label: string;
  }

  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createCoordinator(overrides: {
    openSession?: (url: string) => Promise<FakeResult>;
    activateSession?: (id: string) => Promise<FakeResult>;
    fetchSessions?: () => Promise<FakeList>;
  }) {
    const log = { applied: [] as string[], resynced: [] as Array<string | null>, failures: [] as string[] };
    const coordinator = new SiteSwitchCoordinator<FakeResult, FakeList>({
      openSession: overrides.openSession ?? (async (url) => ({ activeSessionId: 's-new', label: url })),
      activateSession: overrides.activateSession ?? (async (id) => ({ activeSessionId: id, label: id })),
      fetchSessions: overrides.fetchSessions ?? (async () => ({ activeSessionId: 's-claude' })),
      applyResult: (res) => {
        log.applied.push(res.label);
      },
      applyResync: (list) => {
        log.resynced.push(list.activeSessionId);
      },
      onFailure: (err) => log.failures.push(err instanceof Error ? err.message : String(err)),
    });
    return { coordinator, log };
  }

  it('WebView bookmark open failure is reported, resynced from the bridge, and does not reject', async () => {
    const { coordinator, log } = createCoordinator({
      openSession: async () => {
        throw new Error('page.goto: net::ERR_ABORTED');
      },
    });
    assert.equal(await coordinator.open('https://portal.example/'), false);
    assert.deepEqual(log.failures, ['page.goto: net::ERR_ABORTED']);
    assert.deepEqual(log.resynced, ['s-claude']);
    assert.deepEqual(log.applied, []);
    assert.equal(coordinator.isSwitching(), false);
  });

  it('HUD switch (throwOnError) rejects with the bridge error after resyncing', async () => {
    const { coordinator, log } = createCoordinator({
      openSession: async () => {
        throw new Error('Timeout 45000ms exceeded.');
      },
      fetchSessions: async () => ({ activeSessionId: 's-portal' }),
    });
    await assert.rejects(coordinator.open('https://portal.example/', { throwOnError: true }), /Timeout 45000ms/);
    assert.deepEqual(log.resynced, ['s-portal']);
  });

  it('still reports the original failure when the resync request itself fails', async () => {
    const { coordinator, log } = createCoordinator({
      openSession: async () => {
        throw new Error('boom');
      },
      fetchSessions: async () => {
        throw new Error('offline');
      },
    });
    await assert.rejects(coordinator.open('https://x.example/', { throwOnError: true }), /boom/);
    assert.deepEqual(log.failures, ['boom']);
    assert.deepEqual(log.resynced, []);
  });

  it('drops a late response from a superseded switch (tab picker: Claude then Portal)', async () => {
    const claude = deferred<FakeResult>();
    const portal = deferred<FakeResult>();
    const { coordinator, log } = createCoordinator({
      openSession: (url) => (url.includes('claude') ? claude.promise : portal.promise),
    });
    const first = coordinator.open('https://claude.ai/');
    const second = coordinator.open('https://portal.example/');
    portal.resolve({ activeSessionId: 's-portal', label: 'Work Portal' });
    assert.equal(await second, true);
    claude.resolve({ activeSessionId: 's-claude', label: 'Claude' });
    assert.equal(await first, false);
    assert.deepEqual(log.applied, ['Work Portal']);
  });

  it('ignores the failure of a superseded switch instead of overwriting the newer state', async () => {
    const slow = deferred<FakeResult>();
    const { coordinator, log } = createCoordinator({
      openSession: (url) => (url.includes('slow') ? slow.promise : Promise.resolve({ activeSessionId: 's-2', label: 'fast' })),
    });
    const first = coordinator.open('https://slow.example/', { throwOnError: true });
    assert.equal(await coordinator.activate('s-2'), true);
    slow.reject(new Error('late failure'));
    assert.equal(await first, false);
    assert.deepEqual(log.failures, []);
    assert.deepEqual(log.resynced, []);
    assert.deepEqual(log.applied, ['s-2']);
  });

  it('marks status snapshots taken before or during a switch as stale', async () => {
    const pending = deferred<FakeResult>();
    const { coordinator } = createCoordinator({ openSession: () => pending.promise });
    const before = coordinator.stateToken();
    assert.equal(coordinator.isStale(before), false);
    const run = coordinator.open('https://portal.example/');
    assert.equal(coordinator.isSwitching(), true);
    const during = coordinator.stateToken();
    assert.equal(coordinator.isStale(before), true);
    assert.equal(coordinator.isStale(during), true);
    pending.resolve({ activeSessionId: 's-portal', label: 'Work Portal' });
    await run;
    assert.equal(coordinator.isStale(before), true, 'pre-switch status must not overwrite the new tab');
    assert.equal(coordinator.isStale(during), true, 'status started mid-switch may predate the bridge change');
    assert.equal(coordinator.isStale(coordinator.stateToken()), false);
  });
});

describe('PromptModeSyncController (instant promptMode sync & save-settings)', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createHarness(opts: {
    initialMode?: 'concise' | 'detailed';
    connected?: boolean;
    saveImpl?: (mode: 'concise' | 'detailed') => Promise<{ settings?: { promptMode?: unknown } }>;
  } = {}) {
    let mode: 'concise' | 'detailed' = opts.initialMode ?? 'concise';
    let connected = opts.connected ?? true;
    const events: string[] = [];
    const savedLocal: Array<'concise' | 'detailed'> = [];
    const bridgeCalls: Array<'concise' | 'detailed'> = [];
    const errors: string[] = [];
    let hudRefreshes = 0;

    const ctrl = new PromptModeSyncController({
      getMode: () => mode,
      setMode: (next) => {
        mode = next;
        events.push(`set:${next}`);
      },
      isConnected: () => connected,
      saveLocalConfig: () => {
        savedLocal.push(mode);
        events.push(`local:${mode}`);
      },
      refreshHudHeader: () => {
        hudRefreshes += 1;
        events.push(`hud:${mode}`);
      },
      saveBridgePromptMode: (next) => {
        bridgeCalls.push(next);
        events.push(`bridge:${next}`);
        return opts.saveImpl ? opts.saveImpl(next) : Promise.resolve({ settings: { promptMode: next } });
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
        events.push(`error:${msg}`);
      },
    });

    return {
      ctrl,
      getMode: () => mode,
      setConnected: (v: boolean) => {
        connected = v;
      },
      events,
      savedLocal,
      bridgeCalls,
      errors,
      getHudRefreshes: () => hudRefreshes,
    };
  }

  it('normalizes promptMode values safely', () => {
    assert.equal(normalizePromptMode('detailed'), 'detailed');
    assert.equal(normalizePromptMode('concise'), 'concise');
    assert.equal(normalizePromptMode(''), 'concise');
    assert.equal(normalizePromptMode('other'), 'concise');
    assert.equal(normalizePromptMode(undefined), 'concise');
  });

  it('persists locally, refreshes HUD immediately, calls bridge, and clears dirty on success', async () => {
    const req = deferred<{ settings?: { promptMode?: unknown } }>();
    const h = createHarness({ initialMode: 'concise', saveImpl: () => req.promise });

    const p = h.ctrl.selectMode('detailed');
    assert.equal(h.getMode(), 'detailed');
    assert.equal(h.ctrl.isDirty(), true);
    assert.deepEqual(h.savedLocal, ['detailed']);
    assert.equal(h.getHudRefreshes(), 1);
    assert.deepEqual(h.bridgeCalls, ['detailed']);
    // While in-flight, bridge polling must not revert the fresh pick
    assert.equal(
      shouldSyncBridgeSetting({
        dirty: h.ctrl.isDirty(),
        focused: false,
        incoming: 'concise',
        current: h.getMode(),
      }),
      false,
    );

    req.resolve({ settings: { promptMode: 'detailed' } });
    const finalMode = await p;
    assert.equal(finalMode, 'detailed');
    assert.equal(h.ctrl.isDirty(), false);
  });

  it('ignores stale resolved and rejected responses from earlier picks', async () => {
    const firstReq = deferred<{ settings?: { promptMode?: unknown } }>();
    const secondReq = deferred<{ settings?: { promptMode?: unknown } }>();
    let n = 0;
    const h = createHarness({
      initialMode: 'concise',
      saveImpl: () => (++n === 1 ? firstReq.promise : secondReq.promise),
    });

    const p1 = h.ctrl.selectMode('detailed');
    const p2 = h.ctrl.selectMode('concise');

    // Second request finishes first
    secondReq.resolve({ settings: { promptMode: 'concise' } });
    assert.equal(await p2, 'concise');
    assert.equal(h.ctrl.isDirty(), false);

    // Late stale resolve from first request must NOT overwrite concise
    firstReq.resolve({ settings: { promptMode: 'detailed' } });
    assert.equal(await p1, 'concise');
    assert.equal(h.getMode(), 'concise');
    assert.equal(h.ctrl.isDirty(), false);
    assert.deepEqual(h.errors, []);

    // Also test stale rejection cannot flip dirty or call onError
    const staleFail = deferred<{ settings?: { promptMode?: unknown } }>();
    const freshOk = deferred<{ settings?: { promptMode?: unknown } }>();
    let m = 0;
    const h2 = createHarness({
      initialMode: 'concise',
      saveImpl: () => (++m === 1 ? staleFail.promise : freshOk.promise),
    });
    const q1 = h2.ctrl.selectMode('detailed');
    const q2 = h2.ctrl.selectMode('concise');
    freshOk.resolve({ settings: { promptMode: 'concise' } });
    await q2;
    staleFail.reject(new Error('network timeout'));
    await q1;
    assert.equal(h2.getMode(), 'concise');
    assert.equal(h2.ctrl.isDirty(), false);
    assert.deepEqual(h2.errors, []);
  });

  it('keeps local choice and dirty=true on latest request failure and reports error', async () => {
    const h = createHarness({
      initialMode: 'concise',
      saveImpl: async () => {
        throw new Error('bridge offline');
      },
    });
    const res = await h.ctrl.selectMode('detailed');
    assert.equal(res, 'detailed');
    assert.equal(h.getMode(), 'detailed');
    assert.equal(h.ctrl.isDirty(), true);
    assert.deepEqual(h.errors, ['bridge offline']);
    assert.equal(
      shouldSyncBridgeSetting({
        dirty: h.ctrl.isDirty(),
        focused: false,
        incoming: 'concise',
        current: h.getMode(),
      }),
      false,
    );
  });

  it('updates locally and refreshes HUD immediately while offline without calling bridge', async () => {
    const h = createHarness({ initialMode: 'concise', connected: false });
    const res = await h.ctrl.selectMode('detailed');
    assert.equal(res, 'detailed');
    assert.equal(h.getMode(), 'detailed');
    assert.deepEqual(h.savedLocal, ['detailed']);
    assert.equal(h.getHudRefreshes(), 1);
    assert.deepEqual(h.bridgeCalls, []);
    assert.equal(h.ctrl.isDirty(), true);
  });

  it('supports immediate HUD refresh on external save (Save settings) online and offline with seq guard', async () => {
    // Offline external save
    const offline = createHarness({ initialMode: 'concise', connected: false });
    const offSeq = offline.ctrl.beginExternalSave('detailed');
    assert.equal(offline.getMode(), 'detailed');
    assert.equal(offline.getHudRefreshes(), 1);
    assert.equal(offline.ctrl.isDirty(), true);
    assert.equal(offSeq, offline.ctrl.getSaveSeq());

    // Online external save superseded by a newer selectMode
    const online = createHarness({
      initialMode: 'concise',
      connected: true,
      saveImpl: async (mode) => ({ settings: { promptMode: mode } }),
    });
    const extSeq = online.ctrl.beginExternalSave('detailed');
    assert.equal(online.getHudRefreshes(), 1);
    assert.equal(online.ctrl.isDirty(), true);

    await online.ctrl.selectMode('concise');
    assert.equal(online.getMode(), 'concise');
    assert.equal(online.ctrl.isDirty(), false);

    // Late completion of external save must be ignored
    assert.equal(online.ctrl.completeExternalSave(extSeq, 'detailed'), false);
    assert.equal(online.getMode(), 'concise');

    // Non-superseded external save failure keeps dirty=true
    const failSeq = online.ctrl.beginExternalSave('detailed');
    online.ctrl.failExternalSave(failSeq);
    assert.equal(online.ctrl.isDirty(), true);

    // Non-superseded external save adopts valid returned mode
    const adoptSeq = online.ctrl.beginExternalSave('concise');
    assert.equal(online.ctrl.completeExternalSave(adoptSeq, 'detailed'), true);
    assert.equal(online.getMode(), 'detailed');
    assert.equal(online.ctrl.isDirty(), false);
  });
});

describe('Site display label resolution in app shared helpers', () => {
  const bookmarks = [
    { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai' },
    { id: 'portal-empty', name: 'Work Portal (set URL)', url: '' },
    { id: 'claude', name: 'My Claude', url: 'https://claude.ai' },
  ];

  it('detects raw generic profile display strings and resolves bookmark/hostname labels', () => {
    assert.equal(isRawGenericProfileDisplay('Generic (Auto-Hook)'), true);
    assert.equal(isRawGenericProfileDisplay('generic'), true);
    assert.equal(isRawGenericProfileDisplay('Perplexity'), false);

    assert.equal(findMatchingBookmarkName('https://perplexity.ai/search?q=1', bookmarks), 'Perplexity');
    assert.equal(findMatchingBookmarkName('https://example.org/', bookmarks), null);

    // Bridge-resolved label for generic profile is preserved
    assert.equal(
      resolveSessionDisplayLabel(
        { url: 'https://www.perplexity.ai/search', profile: 'generic', profileDisplay: 'Perplexity' },
        [],
      ),
      'Perplexity',
    );
    // Raw "Generic (Auto-Hook)" falls back to bookmark name, then stripped hostname
    assert.equal(
      resolveSessionDisplayLabel(
        { url: 'https://perplexity.ai/search', profile: 'generic', profileDisplay: 'Generic (Auto-Hook)' },
        bookmarks,
      ),
      'Perplexity',
    );
    assert.equal(
      resolveSessionDisplayLabel(
        { url: 'https://www.grok.com/chat', profile: 'generic', profileDisplay: 'Generic (Auto-Hook)' },
        bookmarks,
      ),
      'grok.com',
    );
    // Dedicated profile prefers matching bookmark name, else keeps displayName
    assert.equal(
      resolveDisplaySiteLabel({ siteLabel: 'Claude', url: 'https://claude.ai/chat/1', bookmarks }),
      'My Claude',
    );
    assert.equal(
      resolveDisplaySiteLabel({ siteLabel: 'Work Portal', url: 'https://portal.example.com', bookmarks }),
      'Work Portal',
    );
  });

  it('uses resolved labels in buildHudSiteItems and deduplicates www vs non-www hosts', () => {
    const items = buildHudSiteItems(
      [
        {
          sessionId: 's-1',
          url: 'https://perplexity.ai/search?q=test',
          profile: 'generic',
          profileDisplay: 'Perplexity',
          active: true,
        },
        {
          sessionId: 's-2',
          url: 'https://www.grok.com/chat',
          profile: 'generic',
          profileDisplay: 'Generic (Auto-Hook)',
          active: false,
        },
      ],
      bookmarks,
    );
    assert.equal(items.length, 3);
    assert.equal(items[0]?.label, 'Perplexity');
    assert.equal(items[0]?.isLive, true);
    assert.equal(items[1]?.label, 'grok.com');
    assert.equal(items[1]?.isLive, true);
    assert.equal(items[2]?.label, 'My Claude');
    assert.equal(items[2]?.isLive, false);
  });

  it('prefers siteLabel over raw profile in formatReplyMeta', () => {
    assert.equal(
      formatReplyMeta({
        origin: 'history',
        profile: 'generic',
        siteLabel: 'Perplexity',
        ts: '2026-12-28T09:15:00.000Z',
        sources: 2,
      }),
      'History · Perplexity · 09:15:00 · Sources: 2',
    );
    assert.equal(
      formatReplyMeta({
        origin: 'typed',
        profile: 'claude',
        siteLabel: '',
        ts: '2026-12-28T09:15:00.000Z',
        sources: null,
      }),
      'claude · 09:15:00',
    );
  });
});

describe('v0.1.9 G2 HUD waiting indicator formatting', () => {
  it('cycles waiting dots 1,2,3 with whole elapsed seconds and respects localized answer prefix', () => {
    assert.equal(formatHudWaitingLine(0, 'en'), 'A: waiting. 0s');
    assert.equal(formatHudWaitingLine(1, 'en'), 'A: waiting. 1s');
    assert.equal(formatHudWaitingLine(2, 'en'), 'A: waiting.. 2s');
    assert.equal(formatHudWaitingLine(3, 'en'), 'A: waiting... 3s');
    assert.equal(formatHudWaitingLine(4, 'en'), 'A: waiting. 4s');
    assert.equal(formatHudWaitingLine(5, 'en'), 'A: waiting.. 5s');
    assert.equal(formatHudWaitingLine(6, 'en'), 'A: waiting... 6s');

    // Clamp negative / fractional / non-finite elapsed seconds
    assert.equal(formatHudWaitingLine(-3, 'en'), 'A: waiting. 0s');
    assert.equal(formatHudWaitingLine(2.9, 'en'), 'A: waiting.. 2s');
    assert.equal(formatHudWaitingLine(Number.NaN, 'en'), 'A: waiting. 0s');

    // Respect localized hud.qa.answerLine prefix across all 8 locales
    assert.equal(formatHudWaitingLine(1, 'ko'), 'A: waiting. 1s');
    assert.equal(formatHudWaitingLine(2, 'ja'), 'A: waiting.. 2s');
    assert.equal(formatHudWaitingLine(3, 'zh'), 'A: waiting... 3s');
    assert.equal(formatHudWaitingLine(1, 'de'), 'A: waiting. 1s');
    assert.equal(formatHudWaitingLine(2, 'fr'), 'R: waiting.. 2s');
    assert.equal(formatHudWaitingLine(3, 'es'), 'R: waiting... 3s');
    assert.equal(formatHudWaitingLine(4, 'pt'), 'R: waiting. 4s');
  });

  it('builds waiting screen with waiting line under header both with and without question text', () => {
    assert.equal(
      buildHudWaitingScreen('Claude | Concise | Thinking...', '오늘 일정 알려줘', 0, 42, 'en'),
      'Claude | Concise | Thinking...\nQ: 오늘 일정 알려줘\nA: waiting. 0s',
    );
    assert.equal(
      buildHudWaitingScreen('Claude | Concise | Thinking...', '', 2, 42, 'en'),
      'Claude | Concise | Thinking...\nA: waiting.. 2s',
    );
    assert.equal(
      buildHudWaitingScreen('Claude | Concise | Thinking...', '   ', 3, 42, 'fr'),
      'Claude | Concise | Thinking...\nR: waiting... 3s',
    );
  });
});

describe('v0.1.9 Recent History bookmark name resolution (HUD + WebView)', () => {
  const bookmarks = [
    { id: 'bm-claude', name: 'Claude', url: 'https://claude.ai' },
    { id: 'bm-portal', name: 'My Work Portal', url: 'https://tenant.example.com/webclient/standalone/assistant' },
    { id: 'bm-long', name: 'Super Very Long Bookmark Name', url: 'https://long.example.org/app' },
  ];

  it('resolves siteLabel, bookmark lookup, clean hostname fallback, and clean omission', () => {
    // Explicit siteLabel when no matching bookmark
    assert.equal(
      resolveHistoryBookmarkName({ siteLabel: 'Perplexity', url: 'https://www.perplexity.ai/search' }, bookmarks),
      'Perplexity',
    );
    // Current bookmark name preferred over raw host / generic siteLabel
    assert.equal(
      resolveHistoryBookmarkName({ siteLabel: 'claude.ai', url: 'https://claude.ai/chat/123' }, bookmarks),
      'Claude',
    );
    assert.equal(
      resolveHistoryBookmarkName({ siteLabel: 'Generic (Auto-Hook)', url: 'https://claude.ai/chat/123' }, bookmarks),
      'Claude',
    );
    assert.equal(
      resolveHistoryBookmarkName({ siteLabel: 'generic', url: 'https://tenant.example.com/webclient/standalone/assistant/1' }, bookmarks),
      'My Work Portal',
    );
    // Missing siteLabel falls back to bookmark match by url
    assert.equal(
      resolveHistoryBookmarkName({ url: 'https://claude.ai/chat/99' }, bookmarks),
      'Claude',
    );
    // No bookmark and no usable siteLabel falls back to clean hostname
    assert.equal(
      resolveHistoryBookmarkName({ siteLabel: 'generic', url: 'https://www.example.net/some/path/' }, bookmarks),
      'example.net',
    );
    // Raw URL inside siteLabel is normalized to clean hostname
    assert.equal(
      resolveHistoryBookmarkName({ siteLabel: 'https://www.foo.example/bar/', url: '' }, bookmarks),
      'foo.example',
    );
    // Missing or invalid URL with no siteLabel returns empty string
    assert.equal(resolveHistoryBookmarkName({ siteLabel: '', url: '' }, bookmarks), '');
    assert.equal(resolveHistoryBookmarkName({ siteLabel: 'generic', url: 'about:blank' }, bookmarks), '');
    assert.equal(resolveHistoryBookmarkName({ siteLabel: '', url: 'not a valid url' }, bookmarks), '');
    assert.equal(resolveHistoryBookmarkName({ siteLabel: '', url: ':::' }, bookmarks), '');
  });

  it('renders HUD history rows with bookmark name after item number and truncates long names safely', () => {
    const items = [
      {
        id: 'h1',
        ts: '2026-12-28T09:00:00.000Z',
        profile: 'claude',
        siteLabel: 'Claude',
        url: 'https://claude.ai/chat/1',
        prompt: '아밥을 얼마나 학습했어?',
        answer: 'A1',
      },
      {
        id: 'h2',
        ts: '2026-12-28T09:01:00.000Z',
        profile: 'generic',
        url: 'https://claude.ai/chat/2',
        prompt: 'Fallback lookup',
        answer: 'A2',
      },
      {
        id: 'h3',
        ts: '2026-12-28T09:02:00.000Z',
        profile: 'generic',
        url: 'https://www.unknown.example/chat/',
        prompt: 'Host fallback',
        answer: 'A3',
      },
      {
        id: 'h4',
        ts: '2026-12-28T09:03:00.000Z',
        profile: 'generic',
        url: 'invalid url',
        prompt: 'No name here',
        answer: 'A4',
      },
    ];

    const state = createHudHistoryState(items, 10, bookmarks);
    const screen = renderHudHistoryList(state, { maxCols: 42 });
    const lines = screen.split('\n');
    assert.equal(lines.length, 6);
    assert.equal(lines[1], '> [+] 1. Claude · 아밥을 얼마나 학습했어?');
    assert.equal(lines[2], '  [+] 2. Claude · Fallback lookup');
    assert.equal(lines[3], '  [+] 3. unknown.exa... · Host fallback');
    assert.equal(lines[4], '  [+] 4. No name here');
    for (const line of lines.slice(1, 5)) {
      assert.ok(stringDisplayWidth(line) <= 42, `line exceeds 42 cols (${stringDisplayWidth(line)}): ${line}`);
    }

    // Long bookmark name must be truncated (<= 14 display cols) and still leave room for prompt preview
    const longState = createHudHistoryState(
      [
        {
          id: 'h-long',
          ts: '2026-12-28T09:04:00.000Z',
          profile: 'generic',
          url: 'https://long.example.org/app',
          prompt: 'Important question preview',
          answer: 'A',
        },
      ],
      10,
      bookmarks,
    );
    const longLine = renderHudHistoryList(longState, { maxCols: 42 }).split('\n')[1]!;
    assert.ok(longLine.startsWith('> [+] 1. Super Very... · Important'), `got: ${longLine}`);
    assert.ok(stringDisplayWidth(longLine) <= 42, `long line exceeds 42 cols: ${longLine}`);
  });

  it('formats WebView history rows with 1-based number and resolved bookmark name', () => {
    const r1 = formatWebViewHistoryRow(
      { siteLabel: 'Claude', url: 'https://claude.ai/chat/1', prompt: '아밥을 얼마나 학습했어?' },
      1,
      bookmarks,
    );
    assert.equal(r1.indexLabel, '1.');
    assert.equal(r1.siteName, 'Claude');
    assert.equal(r1.rowText, '1. Claude  아밥을 얼마나 학습했어?');

    const r2 = formatWebViewHistoryRow(
      { siteLabel: undefined, url: 'https://claude.ai/chat/2', prompt: 'Older entry' },
      2,
      bookmarks,
    );
    assert.equal(r2.rowText, '2. Claude  Older entry');

    const r3 = formatWebViewHistoryRow(
      { siteLabel: 'generic', url: 'https://www.host.example/x/', prompt: 'Host only' },
      3,
      bookmarks,
    );
    assert.equal(r3.rowText, '3. host.example  Host only');

    const r4 = formatWebViewHistoryRow(
      { siteLabel: '', url: 'not-a-url', prompt: '' },
      4,
      bookmarks,
      'Empty question',
    );
    assert.equal(r4.siteName, '');
    assert.equal(r4.rowText, '4. Empty question');
  });
});

describe('v0.2.0 historyScope persistence, labels, filtering, and streaming state', () => {
  const bookmarks = [
    { id: 'bm-claude', name: 'Claude', url: 'https://claude.ai' },
    { id: 'bm-custom', name: 'My Work AI', url: 'https://work.example.com/assistant' },
  ];

  it('defaults historyScope to all, normalizes invalid values, and persists via AppStorage', async () => {
    assert.equal(DEFAULT_HISTORY_SCOPE, 'all');
    assert.equal(normalizeHistoryScope(undefined), 'all');
    assert.equal(normalizeHistoryScope('bogus'), 'all');
    assert.equal(normalizeHistoryScope('site'), 'site');
    assert.equal(normalizeHistoryScope('all'), 'all');

    const map = new Map<string, string>();
    const fakeBridge = {
      getLocalStorage: async (k: string) => map.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        map.set(k, v);
      },
    };
    const storage = new AppStorage();
    storage.attachBridge(fakeBridge as never);

    // Default when unset
    const initial = await storage.loadConfig();
    assert.equal(initial.historyScope, 'all');

    // Save 'site' and reload
    await storage.saveConfig({ ...initial, historyScope: 'site' });
    const reloaded = await storage.loadConfig();
    assert.equal(reloaded.historyScope, 'site');

    // Invalid stored value falls back to 'all'
    map.set('evwt_history_scope', 'invalid-value');
    const fallback = await storage.loadConfig();
    assert.equal(fallback.historyScope, 'all');
  });

  it('formats scope titles in en/ko, prefers bookmark over domain, avoids raw URLs, and truncates safely within 64 chars', () => {
    assert.equal(formatHistoryScopeTitle({ scope: 'all', locale: 'ko' }), '최근 기록 (전체)');
    assert.equal(formatHistoryScopeTitle({ scope: 'all', locale: 'en' }), 'Recent History (All)');
    assert.equal(
      formatHistoryScopeTitle({
        scope: 'site',
        siteLabel: 'claude.ai',
        url: 'https://claude.ai/chat/1',
        bookmarks,
        locale: 'ko',
      }),
      '최근 기록 (Claude 필터)',
    );
    assert.equal(
      formatHistoryScopeTitle({
        scope: 'site',
        siteLabel: 'https://www.unknown.example/chat?id=1',
        url: 'https://www.unknown.example/chat?id=1',
        bookmarks: [],
        locale: 'en',
      }),
      'Recent History (unknown.example filter)',
    );

    const longName = `${'A'.repeat(40)}\u{1F600}${'B'.repeat(40)}`;
    const menuItems = getHudMenuItems('en', {
      historyScope: 'site',
      siteLabel: longName,
      siteUrl: 'https://long.example.com',
      bookmarks: [],
    });
    const histLabel = menuItems[1]!.itemName;
    assert.ok(histLabel.length <= HUD_MENU_ITEM_MAX_CHARS, `len=${histLabel.length}`);
    assert.ok(histLabel.startsWith('Recent History ('));
    assert.ok(histLabel.endsWith(' filter)'));
    // Ensure no lone surrogate exists in truncated output
    for (let i = 0; i < histLabel.length; i += 1) {
      const code = histLabel.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = histLabel.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'unpaired high surrogate');
        i += 1;
      } else {
        assert.equal(code >= 0xdc00 && code <= 0xdfff, false, 'unpaired low surrogate');
      }
    }

    const cut = truncateCodePointsSafe(`12345\u{1F600}67890`, 10);
    assert.ok(cut.length <= 10);

    const koMenu = renderHudMenu(createHudMenuState(1), {
      locale: 'ko',
      historyScope: 'site',
      siteLabel: 'Claude',
      siteUrl: 'https://claude.ai/chat/1',
      bookmarks,
    });
    assert.ok(koMenu.includes('> 2. 최근 기록 (Claude 필터)'), koMenu);

    const scopedList = renderHudHistoryList(
      createHudHistoryState(
        [
          {
            id: 'h1',
            ts: '2026-12-28T09:00:00.000Z',
            profile: 'claude',
            siteLabel: 'Claude',
            url: 'https://claude.ai/chat/1',
            prompt: 'Hello',
            answer: 'World',
          },
        ],
        10,
        bookmarks,
        { scope: 'all', siteLabel: 'Claude', siteUrl: 'https://claude.ai/chat/1' },
      ),
      { locale: 'ko' },
    );
    assert.ok(scopedList.split('\n')[0]!.startsWith('최근 기록 (전체)'), scopedList);
  });

  it('omits site/sessionId in all mode and preserves them in site mode for fetch, filter, and clear confirm', () => {
    const items = [
      { id: '1', url: 'https://claude.ai/chat/1' },
      { id: '2', url: 'https://chatgpt.com/c/2' },
    ];
    assert.equal(resolveHistoryRequestOpts('all', 'https://claude.ai/chat/1', 's-1'), undefined);
    assert.deepEqual(resolveHistoryRequestOpts('site', 'https://claude.ai/chat/1', 's-1'), {
      site: 'https://claude.ai/chat/1',
      sessionId: 's-1',
    });
    assert.deepEqual(
      applyHistoryScopeFilter(items, 'all', 'https://claude.ai/chat/1').map((x) => x.id),
      ['1', '2'],
    );
    assert.deepEqual(
      applyHistoryScopeFilter(items, 'site', 'https://claude.ai/chat/1').map((x) => x.id),
      ['1'],
    );
    assert.equal(
      resolveClearHistoryConfirmMessage({
        scope: 'all',
        siteLabel: 'Claude',
        url: 'https://claude.ai/chat/1',
        bookmarks,
        locale: 'en',
      }),
      'Clear all history?',
    );
    assert.equal(
      resolveClearHistoryConfirmMessage({
        scope: 'site',
        siteLabel: 'claude.ai',
        url: 'https://claude.ai/chat/1',
        bookmarks,
        locale: 'en',
      }),
      'Clear history for Claude?',
    );
  });

  it('updates ReplyViewState during streaming on page 1, preserves manual paging, and resets on new prompt', () => {
    let s = beginTypedPrompt(createInitialReplyState(), 'Stream Q', 1, []);
    const part1 = Array.from({ length: 10 }, (_, i) => `Line ${i + 1} streaming text`).join('\n');
    s = applyStreamingProgress(s, part1);
    assert.equal(s.status, 'progress');
    assert.equal(s.answer, part1);
    assert.ok(s.pages.length >= 2);
    assert.equal(s.pageIndex, 0, 'streaming must start on page 1');

    // Growing to more pages keeps user on page 1
    const part2 = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} streaming text`).join('\n');
    s = applyStreamingProgress(s, part2);
    assert.ok(s.pages.length >= 3);
    assert.equal(s.pageIndex, 0, 'streaming must stay on page 1 as pages grow');

    // Empty / unchanged partial is a no-op
    assert.equal(applyStreamingProgress(s, '   '), s);
    assert.equal(applyStreamingProgress(s, part2), s);

    // Manual paging to page 2 is preserved across further streaming growth
    s = stepReplyPage(s, 1);
    assert.equal(s.pageIndex, 1);
    const part3 = Array.from({ length: 28 }, (_, i) => `Line ${i + 1} streaming text`).join('\n');
    s = applyStreamingProgress(s, part3);
    assert.ok(s.pages.length >= 4);
    assert.equal(s.pageIndex, 1, 'manual page must be preserved during streaming');

    // Stepping to the last page must NOT re-enable tail following when more pages arrive
    const lastBeforeGrowth = s.pages.length - 1;
    s = stepReplyPage(s, lastBeforeGrowth);
    assert.equal(s.pageIndex, lastBeforeGrowth);
    const part4 = Array.from({ length: 36 }, (_, i) => `Line ${i + 1} streaming text`).join('\n');
    s = applyStreamingProgress(s, part4);
    assert.ok(s.pages.length > lastBeforeGrowth + 1);
    assert.equal(s.pageIndex, lastBeforeGrowth, 'reaching last page manually must not auto-follow tail');

    // Returning to page 1 stays on page 1 when more pages arrive
    s = stepReplyPage(s, -s.pageIndex);
    assert.equal(s.pageIndex, 0);
    const part5 = Array.from({ length: 44 }, (_, i) => `Line ${i + 1} streaming text`).join('\n');
    s = applyStreamingProgress(s, part5);
    assert.equal(s.pageIndex, 0);

    // Complete typed prompt from page 2 preserves page 2
    const onPage2 = stepReplyPage(s, 1);
    const done = completeTypedPrompt(
      onPage2,
      1,
      {
        authRequired: false,
        transcript: 'Stream Q',
        answer: part5,
        pages: [],
        sources: null,
        profile: 'claude',
      },
      1000,
    );
    assert.equal(done.status, 'done');
    assert.equal(done.pageIndex, 1, 'final answer must preserve manual streaming page');

    // Late streaming partial must not overwrite finished answer
    assert.equal(applyStreamingProgress(done, 'late chunk'), done);

    // SSE reply event and sse_done history result preserve manual streaming page and clamp if shorter
    const fromSse = applySseReplyEvent(onPage2, {
      id: 'h-sse',
      prompt: 'Stream Q',
      answer: part5,
      pages: [],
      profile: 'claude',
      ts: 't-sse',
    });
    assert.equal(fromSse.status, 'done');
    assert.equal(fromSse.pageIndex, 1);

    const fromSseClamped = applySseReplyEvent(onPage2, {
      id: 'h-sse-short',
      prompt: 'Stream Q',
      answer: 'Short answer',
      pages: [],
      profile: 'claude',
      ts: 't-short',
    });
    assert.equal(fromSseClamped.pageIndex, 0);

    const fromHistory = applyHistoryResult(
      onPage2,
      [{ id: 'h-hist', ts: 't-h', profile: 'claude', prompt: 'Stream Q', answer: part5, pages: [] }],
      'sse_done',
    );
    assert.equal(fromHistory.status, 'done');
    assert.equal(fromHistory.pageIndex, 1);

    // Starting a new prompt resets back to page 1 (index 0)
    const nextTyped = beginTypedPrompt(done, 'Next Q', 2, []);
    assert.equal(nextTyped.pageIndex, 0);
    const nextSse = applyStatusEvent(done, { phase: 'sending', message: 'Sending...', ts: 't-next' });
    assert.equal(nextSse.state.pageIndex, 0);
  });

  it('truncates OS menu items safely within 32 UTF-8 bytes without splitting surrogates', () => {
    const assertNoLoneSurrogate = (s: string) => {
      for (let i = 0; i < s.length; i += 1) {
        const code = s.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          assert.ok(next >= 0xdc00 && next <= 0xdfff, `unpaired high surrogate in ${s}`);
          i += 1;
        } else {
          assert.equal(code >= 0xdc00 && code <= 0xdfff, false, `unpaired low surrogate in ${s}`);
        }
      }
    };

    assert.equal(truncateUtf8BytesSafe('abc', 32), 'abc');
    const emojiCut = truncateUtf8BytesSafe(`가나다라\u{1F600}마바사`, 16);
    assert.ok(Buffer.byteLength(emojiCut, 'utf8') <= 16);
    assert.ok(emojiCut.endsWith('...'));
    assertNoLoneSurrogate(emojiCut);
    assert.equal(truncateUtf8BytesSafe('abcdef', 2), '..');
    assert.equal(truncateUtf8BytesSafe('abcdef', 0), '');

    for (const locale of ['ko', 'en', 'ja'] as const) {
      for (const siteLabel of ['Claude', 'Perplexity', '가나다라마바사아자차카타파하', `${'A'.repeat(30)}\u{1F600}Z`]) {
        for (const quietVoiceBoost of [false, true]) {
          const items = getHudOsMenuItems(locale, {
            historyScope: 'site',
            siteLabel,
            siteUrl: 'https://example.com',
            bookmarks: [],
            quietVoiceBoost,
          });
          assert.equal(items.length, 4);
          for (const item of items) {
            const bytes = Buffer.byteLength(item.itemName, 'utf8');
            assert.ok(
              bytes <= HUD_OS_MENU_ITEM_MAX_UTF8_BYTES,
              `${locale} OS menu item "${item.itemName}" exceeded 32 UTF-8 bytes (${bytes})`,
            );
            assertNoLoneSurrogate(item.itemName);
          }
        }
      }
    }
  });
});

describe('CLOVA Speech UI helpers', () => {
  it('normalizes default and trailing-slash invoke URLs for the input placeholder behavior', () => {
    assert.equal(DEFAULT_CLOVA_SPEECH_INVOKE_URL, 'https://clovaspeech-gw.ncloud.com');
    assert.equal(normalizeClovaInvokeUrlForInput(undefined), '');
    assert.equal(normalizeClovaInvokeUrlForInput(''), '');
    assert.equal(normalizeClovaInvokeUrlForInput('https://clovaspeech-gw.ncloud.com'), '');
    assert.equal(normalizeClovaInvokeUrlForInput('https://clovaspeech-gw.ncloud.com/'), '');
    assert.equal(
      normalizeClovaInvokeUrlForInput('https://clovaspeech-gw.ncloud.com/ext/v1/123/'),
      'https://clovaspeech-gw.ncloud.com/ext/v1/123',
    );
  });

  it('builds CLOVA settings patches covering save, clear, dirty omission, and legacy CSR fields', () => {
    // Unchanged empty inputs omit invoke URL, boostings, and secrets
    assert.deepEqual(
      buildClovaSettingsPatch({
        speechSecretKeyInput: '   ',
        invokeUrlInput: '',
        invokeUrlLoaded: '',
        invokeUrlDirty: false,
        boostingsInput: '',
        boostingsLoaded: '',
        boostingsDirty: false,
        csrClientIdInput: '',
        csrClientSecretInput: '',
      }),
      {},
    );

    // Entering new secret, invoke URL, boostings, and CSR values includes them trimmed
    assert.deepEqual(
      buildClovaSettingsPatch({
        speechSecretKeyInput: '  TEST_SPEECH_KEY  ',
        invokeUrlInput: '  https://clovaspeech-gw.ncloud.com/ext/v1  ',
        invokeUrlLoaded: '',
        invokeUrlDirty: true,
        boostingsInput: '  네이버, 클로바  ',
        boostingsLoaded: '',
        boostingsDirty: true,
        csrClientIdInput: '  TEST_ID  ',
        csrClientSecretInput: '  TEST_SECRET  ',
      }),
      {
        clovaSpeechSecretKey: 'TEST_SPEECH_KEY',
        clovaSpeechInvokeUrl: 'https://clovaspeech-gw.ncloud.com/ext/v1',
        clovaBoostings: '네이버, 클로바',
        clovaCsrClientId: 'TEST_ID',
        clovaCsrClientSecret: 'TEST_SECRET',
      },
    );

    // Clearing previously saved invoke URL or boostings sends empty string to reset/clear them
    assert.deepEqual(
      buildClovaSettingsPatch({
        speechSecretKeyInput: '',
        invokeUrlInput: '',
        invokeUrlLoaded: 'https://clovaspeech-gw.ncloud.com/ext/v1',
        invokeUrlDirty: true,
        boostingsInput: '   ',
        boostingsLoaded: '네이버, 클로바',
        boostingsDirty: true,
        csrClientIdInput: '',
        csrClientSecretInput: '',
      }),
      {
        clovaSpeechInvokeUrl: '',
        clovaBoostings: '',
      },
    );
  });
});

describe('quietVoiceBoost config, storage, and API query param', () => {
  it('defaults quietVoiceBoost to false, normalizes values, and persists via AppStorage', async () => {
    assert.equal(DEFAULT_QUIET_VOICE_BOOST, false);
    assert.equal(normalizeQuietVoiceBoost(undefined), false);
    assert.equal(normalizeQuietVoiceBoost('invalid'), false);
    assert.equal(normalizeQuietVoiceBoost('0'), false);
    assert.equal(normalizeQuietVoiceBoost('false'), false);
    assert.equal(normalizeQuietVoiceBoost(false), false);
    assert.equal(normalizeQuietVoiceBoost('1'), true);
    assert.equal(normalizeQuietVoiceBoost('true'), true);
    assert.equal(normalizeQuietVoiceBoost(true), true);

    assert.equal(parseStoredConfig({}).quietVoiceBoost, false);
    assert.equal(parseStoredConfig({ quietVoiceBoost: '1' }).quietVoiceBoost, true);
    assert.equal(parseStoredConfig({ quietVoiceBoost: '0' }).quietVoiceBoost, false);

    const map = new Map<string, string>();
    const fakeBridge = {
      getLocalStorage: async (k: string) => map.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        map.set(k, v);
      },
    };
    const storage = new AppStorage();
    storage.attachBridge(fakeBridge as never);

    const initial = await storage.loadConfig();
    assert.equal(initial.quietVoiceBoost, false);

    await storage.saveConfig({ ...initial, quietVoiceBoost: true });
    assert.equal(map.get('evwt_quiet_voice_boost'), '1');
    assert.equal((await storage.loadConfig()).quietVoiceBoost, true);

    await storage.saveConfig({ ...initial, quietVoiceBoost: false });
    assert.equal(map.get('evwt_quiet_voice_boost'), '0');
    assert.equal((await storage.loadConfig()).quietVoiceBoost, false);
  });

  it('always sends boost=1 or boost=0 on voicePrompt alongside lang', async () => {
    const requestedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          authRequired: false,
          transcript: 'hi',
          answer: 'hello',
          pages: ['hello\n1/1'],
          sources: null,
          profile: 'generic',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const client = new BridgeApiClient();
      client.configure('http://127.0.0.1:8788', 'TEST_TOKEN');
      const wav = new ArrayBuffer(44);

      await client.voicePrompt(wav, { lang: 'ko', quietVoiceBoost: true });
      await client.voicePrompt(wav, { lang: 'ko', quietVoiceBoost: false });
      await client.voicePrompt(wav, { lang: 'en' });

      assert.equal(requestedUrls.length, 3);
      assert.equal(requestedUrls[0], 'http://127.0.0.1:8788/api/voice-prompt?lang=ko&boost=1');
      assert.equal(requestedUrls[1], 'http://127.0.0.1:8788/api/voice-prompt?lang=ko&boost=0');
      assert.equal(requestedUrls[2], 'http://127.0.0.1:8788/api/voice-prompt?lang=en&boost=0');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps Whisper: on / Whisper: off on a single line within maxCols without ugly fragments', () => {
    const assertCleanWhisperHeader = (header: string, expectedLabel: string, maxCols = 48) => {
      assert.ok(!header.includes('\n'), `header has newline: "${header}"`);
      assert.ok(
        stringDisplayWidth(header) <= maxCols,
        `header > ${maxCols} cols (${stringDisplayWidth(header)}): "${header}"`,
      );
      assert.ok(header.includes(expectedLabel), `header missing "${expectedLabel}": "${header}"`);
      assert.ok(!header.startsWith('|') && !header.startsWith(' |'), `leading separator: "${header}"`);
      assert.ok(!header.includes('| |') && !header.includes(' |  | '), `duplicate separator: "${header}"`);
      assert.ok(!header.startsWith('... | '), `ugly ellipsis site fragment: "${header}"`);
    };

    const wpOff = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise', quietVoiceBoost: false });
    assert.equal(wpOff, 'Work Portal | Concise | Ready | Whisper: off');
    assertCleanWhisperHeader(wpOff, 'Whisper: off');

    const wpOn = formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise', quietVoiceBoost: true });
    assert.equal(wpOn, 'Work Portal | Concise | Ready | Whisper: on');
    assertCleanWhisperHeader(wpOn, 'Whisper: on');

    const recOn = formatHudHeader({ site: 'Claude', connected: true, mode: 'detailed', state: 'recording', quietVoiceBoost: true });
    assert.equal(recOn, 'Claude | Full | Listening | Whisper: on');
    assertCleanWhisperHeader(recOn, 'Whisper: on');

    const transOff = formatHudHeader({ site: 'Claude', connected: true, mode: 'concise', state: 'transcribing', quietVoiceBoost: false });
    assert.equal(transOff, 'Claude | Concise | Transcribing | Whisper: off');
    assertCleanWhisperHeader(transOff, 'Whisper: off');

    const thinkTimedOn = formatHudHeader({
      site: 'Claude',
      connected: true,
      mode: 'concise',
      state: 'thinking',
      showSttTime: true,
      lastSttDurationMs: 800,
      quietVoiceBoost: true,
    });
    assert.equal(thinkTimedOn, 'Claude | Concise | Thinking | Whisper: on');
    assertCleanWhisperHeader(thinkTimedOn, 'Whisper: on');

    const offlineOff = formatHudHeader({ site: 'Bridge', connected: false, mode: 'concise', quietVoiceBoost: false });
    assert.equal(offlineOff, 'Bridge | Concise | Not paired | Whisper: off');
    assertCleanWhisperHeader(offlineOff, 'Whisper: off');

    // Full text stays unchanged when maxCols permits it.
    assert.equal(
      formatHudHeader({ site: 'Work Portal', connected: true, mode: 'concise', maxCols: 64, quietVoiceBoost: false }),
      'Work Portal | Concise | Ready (Tap to talk) | Whisper: off',
    );

    const longAscii = formatHudHeader({
      site: 'Very Long Enterprise Assistant Workspace Name',
      connected: true,
      mode: 'concise',
      state: 'idle',
      maxCols: 48,
      quietVoiceBoost: true,
    });
    assertCleanWhisperHeader(longAscii, 'Whisper: on');
    assert.ok(longAscii.includes('...'));
    assert.ok(longAscii.endsWith(' | Whisper: on'));

    const longCjk = formatHudHeader({
      site: '엔터프라이즈사내어시스턴트워크스페이스',
      connected: true,
      mode: 'concise',
      state: 'idle',
      maxCols: 48,
      quietVoiceBoost: false,
      locale: 'ko',
    });
    assertCleanWhisperHeader(longCjk, '속삭임: 꺼짐');
    assert.ok(longCjk.includes('...'));
    assert.ok(longCjk.endsWith(' | 속삭임: 꺼짐'));

    // Small maxCols edge cases drop site/mode cleanly while preserving Whisper label.
    const cols24 = formatHudHeader({ site: 'Bridge', connected: true, mode: 'concise', maxCols: 24, quietVoiceBoost: false });
    assert.equal(cols24, 'Ready | Whisper: off');
    assertCleanWhisperHeader(cols24, 'Whisper: off', 24);

    const cols16 = formatHudHeader({ site: 'Bridge', connected: true, mode: 'concise', maxCols: 16, quietVoiceBoost: false });
    assert.equal(cols16, 'Whisper: off');
    assertCleanWhisperHeader(cols16, 'Whisper: off', 16);

    const cols12 = formatHudHeader({ site: 'Bridge', connected: true, mode: 'concise', maxCols: 12, quietVoiceBoost: false });
    assert.equal(cols12, 'Whisper: off');
    assertCleanWhisperHeader(cols12, 'Whisper: off', 12);
  });

  it('coordinates two-way Whisper mode updates via QuietVoiceBoostSync without duplicate HUD refresh', async () => {
    let enabled = false;
    let checkbox = false;
    const saved: boolean[] = [];
    let hudRefreshes = 0;

    const sync = new QuietVoiceBoostSync({
      getEnabled: () => enabled,
      setEnabled: (next) => {
        enabled = next;
      },
      syncWebViewToggle: (next) => {
        checkbox = next;
      },
      saveLocalConfig: () => {
        saved.push(enabled);
      },
      refreshHud: () => {
        hudRefreshes += 1;
      },
    });

    // Unchanged value from WebView still persists but skips redundant HUD refresh
    assert.equal(await sync.setFromWebView(false), false);
    assert.equal(hudRefreshes, 0);
    assert.deepEqual(saved, [false]);

    // Changing from WebView updates state, checkbox, storage, and triggers 1 HUD refresh
    assert.equal(await sync.setFromWebView(true), true);
    assert.equal(enabled, true);
    assert.equal(checkbox, true);
    assert.equal(hudRefreshes, 1);
    assert.deepEqual(saved, [false, true]);

    // Toggling from HUD flips state, updates checkbox & storage, and does NOT call refreshHud (HUD handles its own single update)
    assert.equal(await sync.toggleFromHud(), false);
    assert.equal(enabled, false);
    assert.equal(checkbox, false);
    assert.equal(hudRefreshes, 1);
    assert.deepEqual(saved, [false, true, false]);
  });
});

describe('quietVoiceStt selector config, storage, and request params', () => {
  it('defaults to elevenlabs, normalizes values, and persists immediately via AppStorage', async () => {
    assert.equal(DEFAULT_QUIET_VOICE_STT, 'elevenlabs');
    assert.equal(normalizeQuietVoiceStt(undefined), 'elevenlabs');
    assert.equal(normalizeQuietVoiceStt(''), 'elevenlabs');
    assert.equal(normalizeQuietVoiceStt('bogus'), 'elevenlabs');
    for (const v of ['elevenlabs', 'clova', 'gemini', 'openai', 'groq', 'local', 'default']) {
      assert.equal(normalizeQuietVoiceStt(v), v);
    }
    assert.equal(quietVoiceSttParam('default'), null);
    assert.equal(quietVoiceSttParam('clova'), 'clova');
    assert.equal(quietVoiceSttParam(undefined), 'elevenlabs');
    assert.equal(parseStoredConfig({}).quietVoiceStt, 'elevenlabs');
    assert.equal(parseStoredConfig({ quietVoiceStt: 'groq' }).quietVoiceStt, 'groq');

    const map = new Map<string, string>();
    const storage = new AppStorage();
    storage.attachBridge({
      getLocalStorage: async (k: string) => map.get(k) ?? '',
      setLocalStorage: async (k: string, v: string) => {
        map.set(k, v);
      },
    } as never);
    const initial = await storage.loadConfig();
    assert.equal(initial.quietVoiceStt, 'elevenlabs');
    await storage.saveConfig({ ...initial, quietVoiceStt: 'default' });
    assert.equal(map.get('evwt_quiet_voice_stt'), 'default');
    assert.equal((await storage.loadConfig()).quietVoiceStt, 'default');
    await storage.saveConfig({ ...initial, quietVoiceStt: 'openai' });
    assert.equal((await storage.loadConfig()).quietVoiceStt, 'openai');
  });

  it('sends boostStt only when whisper mode is on and a dedicated engine is chosen', async () => {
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
      await client.voicePrompt(wav, { lang: 'ko', quietVoiceBoost: true, quietVoiceStt: 'elevenlabs' });
      await client.voicePrompt(wav, { lang: 'ko', quietVoiceBoost: true, quietVoiceStt: 'default' });
      await client.voicePrompt(wav, { lang: 'ko', quietVoiceBoost: false, quietVoiceStt: 'elevenlabs' });
      await client.voicePrompt(wav, { lang: 'ko', quietVoiceBoost: true, quietVoiceStt: 'local' });
      assert.equal(urls[0], 'http://127.0.0.1:8788/api/voice-prompt?lang=ko&boost=1&boostStt=elevenlabs');
      assert.equal(urls[1], 'http://127.0.0.1:8788/api/voice-prompt?lang=ko&boost=1');
      assert.equal(urls[2], 'http://127.0.0.1:8788/api/voice-prompt?lang=ko&boost=0');
      assert.equal(urls[3], 'http://127.0.0.1:8788/api/voice-prompt?lang=ko&boost=1&boostStt=local');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders the selector in the settings UI with all engines and default elevenlabs', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'ui.ts'), 'utf8');
    assert.ok(src.includes('id="set-quiet-voice-stt"'));
    for (const v of ['elevenlabs', 'clova', 'gemini', 'openai', 'groq', 'local', 'default']) {
      assert.ok(src.includes('<option value="' + v + '"'), 'missing option ' + v);
    }
    assert.ok(src.includes("t('settings.quietVoiceStt.label')"));
  });
});