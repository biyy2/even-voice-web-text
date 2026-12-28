import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildPairingUri, loadOrCreatePairingToken, verifyBearerToken } from '../src/auth-token.js';
import {
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_KEEP_ALIVE_INTERVAL_MIN,
  DEFAULT_KEEP_ALIVE_RELOAD,
  DEFAULT_KEEP_ALIVE_RELOAD_HOURS,
  loadConfig,
  parseHistoryLimit,
  parseKeepAliveBool,
  parseKeepAliveIntervalMin,
  parseKeepAliveReloadHours,
  REPO_ROOT,
  validateCdpUrl,
} from '../src/config.js';
import {
  isCloudflareChallengePage,
  isCloudflareChallengeTitle,
  isCloudflareChallengeUrl,
  isPageOnCloudflareChallenge,
  scanPageAuth,
  type AuthState,
} from '../src/browser.js';
import type { AuthScannableFrame, AuthScannablePage } from '../src/cloudflare.js';
import {
  buildChromeLaunchArgs,
  buildChromeSpawnOptions,
  cdpJsonVersionUrl,
  ensureNormalChromeCdp,
  parseCdpPort,
  probeCdpVersion,
  resolveChromeExecutable,
  spawnChromeDetached,
  waitForCdpReady,
} from '../src/chrome-cdp.js';
import { HistoryStore, normalizeSiteKey } from '../src/history.js';
import { KeepAliveScheduler, type KeepAliveClock } from '../src/keepalive.js';
import { createLogger, redactValue } from '../src/logger.js';
import {
  extractDisplayHostname,
  findMatchingBookmark,
  loadBuiltInProfiles,
  loadProfiles,
  resolveSiteDisplayLabel,
  selectProfile,
} from '../src/profiles.js';
import { DEFAULT_BOOKMARKS } from '../src/bookmarks.js';
import { isProgressStatusText } from '../src/progress.js';
import {
  capPartialTail,
  MAX_STREAMING_PARTIAL_CHARS,
  PromptProgressTracker,
} from '../src/prompt-progress.js';
import {
  computeScreenshotEtag,
  DEFAULT_CONCISE_SUFFIX_EN,
  DEFAULT_CONCISE_SUFFIX_KO,
  etagMatchesIfNoneMatch,
  formatPromptText,
  LEGACY_DEFAULT_CONCISE_SUFFIX,
  resolveConciseSuffix,
} from '../src/server.js';
import { SettingsStore, SettingsValidationError } from '../src/settings.js';
import {
  createSttAdapter,
  FallbackSttAdapter,
  HttpSttAdapter,
  isEmptyTranscriptError,
  isHttpUnreachableError,
  normalizeWhisperUrl,
  parseWhisperHttpResponse,
  resolveVoiceLang,
  sanitizeSttTranscript,
  type SttAdapter,
} from '../src/stt.js';
import {
  cleanAnswerText,
  isBlankOrInternalUrl,
  normalizeRestorableUrl,
  normalizeUrl,
  paginateForHud,
  tryNormalizeRestorableUrl,
} from '../src/text.js';
import { analyzeWavPcm, ensureWavBuffer, isWavBuffer, pcm16ToWav } from '../src/wav.js';

describe('WAV header creation', () => {
  it('wraps 16 kHz mono s16le PCM into valid RIFF/WAVE', () => {
    const pcm = Buffer.alloc(3200, 1); // 0.1s
    const wav = pcm16ToWav(pcm, 16000, 1);
    assert.equal(wav.byteLength, 44 + 3200);
    assert.equal(isWavBuffer(wav), true);
    assert.equal(wav.readUInt32LE(4), 36 + 3200);
    assert.equal(wav.readUInt16LE(20), 1); // PCM
    assert.equal(wav.readUInt16LE(22), 1); // mono
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.readUInt32LE(40), 3200);
  });

  it('passes existing WAV through and rejects fake audio/wav', () => {
    const wav = pcm16ToWav(Buffer.alloc(320));
    assert.deepEqual(ensureWavBuffer(wav, 'audio/wav'), wav);
    assert.throws(() => ensureWavBuffer(Buffer.from('not-a-wav'), 'audio/wav'));
    const wrapped = ensureWavBuffer(Buffer.alloc(320), 'application/octet-stream');
    assert.equal(isWavBuffer(wrapped), true);
  });

  it('aligns odd-byte PCM down to blockAlign and computes RMS/peak stats', () => {
    const oddPcm = Buffer.alloc(5);
    oddPcm.writeInt16LE(16384, 0);
    oddPcm.writeInt16LE(-16384, 2);
    oddPcm[4] = 0x7f;
    const wav = pcm16ToWav(oddPcm, 16000, 1);
    assert.equal(wav.byteLength, 44 + 4);
    assert.equal(wav.readUInt32LE(40), 4);
    const stats = analyzeWavPcm(wav);
    assert.ok(stats !== null);
    assert.equal(stats.pcmBytes, 4);
    assert.equal(stats.sampleRate, 16000);
    assert.equal(stats.channels, 1);
    assert.equal(stats.bitsPerSample, 16);
    assert.equal(stats.rms, 0.5);
    assert.equal(stats.peak, 0.5);
    assert.equal(analyzeWavPcm(Buffer.from('not-a-wav')), null);
  });
});

describe('STT non-speech guard and voice language resolution', () => {
  it('blocks empty, Whisper non-speech tags, bracketed hallucinations, and punctuation-only transcripts', () => {
    for (const raw of ['', '   \n\t  ']) {
      const res = sanitizeSttTranscript(raw);
      assert.equal(res.blocked, true, `expected blocked for ${JSON.stringify(raw)}`);
      assert.equal(res.reason, 'empty');
      assert.equal(res.text, '');
    }
    for (const raw of [
      '[BLANK_AUDIO]',
      ' [BLANK_AUDIO] \n',
      '(blank audio)',
      '[SILENCE]',
      '(silence)',
      '[NO_SPEECH]',
      '[두 번째 영상은?]',
      '(crickets chirping)',
      '[MUSIC] (applause)',
      '♪ music ♪',
    ]) {
      const res = sanitizeSttTranscript(raw);
      assert.equal(res.blocked, true, `expected blocked for ${JSON.stringify(raw)}`);
      assert.equal(res.reason, 'non_speech_tag');
      assert.equal(res.text, '');
    }
    for (const raw of ['...', '?!?', '---', '♪', ' . , ! ']) {
      const res = sanitizeSttTranscript(raw);
      assert.equal(res.blocked, true, `expected blocked for ${JSON.stringify(raw)}`);
      assert.equal(res.reason, 'punctuation_only');
      assert.equal(res.text, '');
    }
  });

  it('strips known non-speech markers around speech and preserves legitimate speech including parentheticals', () => {
    assert.deepEqual(sanitizeSttTranscript('[BLANK_AUDIO] 안녕하세요'), {
      text: '안녕하세요',
      blocked: false,
    });
    assert.deepEqual(sanitizeSttTranscript('오늘 일정 알려줘'), {
      text: '오늘 일정 알려줘',
      blocked: false,
    });
    assert.deepEqual(sanitizeSttTranscript('Explain REST (API view)'), {
      text: 'Explain REST (API view)',
      blocked: false,
    });
    assert.deepEqual(sanitizeSttTranscript('Check [Q4] report please'), {
      text: 'Check [Q4] report please',
      blocked: false,
    });
  });

  it('detects empty transcript errors without matching other HTTP failures', () => {
    assert.equal(isEmptyTranscriptError(new Error('Whisper HTTP STT returned an empty transcript')), true);
    assert.equal(isEmptyTranscriptError(new Error('STT completed but produced empty transcript')), true);
    assert.equal(isEmptyTranscriptError(new Error('Whisper HTTP STT failed (500 Internal Server Error)')), false);
  });

  it('resolves voice language so request auto does not clobber saved language', () => {
    assert.equal(resolveVoiceLang('auto', 'ko'), 'ko');
    assert.equal(resolveVoiceLang('', 'ko'), 'ko');
    assert.equal(resolveVoiceLang(null, 'ko'), 'ko');
    assert.equal(resolveVoiceLang('en', 'ko'), 'en');
    assert.equal(resolveVoiceLang('auto', 'auto'), 'auto');
    assert.equal(resolveVoiceLang(null, null), 'auto');
  });
});

describe('Markdown / citation cleaning and pagination', () => {
  it('strips markdown, citations, UI noise and detects sources', () => {
    const raw = [
      '## Overview',
      'This is **important** `code` and __clean__ [1] 【2, 3】.',
      '* Item one',
      '• Item two',
      '```ts',
      'const x = 1;',
      '```',
      'Copy',
      'Internal Sources 4',
    ].join('\n');
    const cleaned = cleanAnswerText(raw);
    assert.equal(cleaned.sources, 4);
    assert.ok(!cleaned.text.includes('##'));
    assert.ok(!cleaned.text.includes('**'));
    assert.ok(!cleaned.text.includes('`'));
    assert.ok(!cleaned.text.includes('[1]'));
    assert.ok(!cleaned.text.includes('【2, 3】'));
    assert.ok(!cleaned.text.includes('Copy'));
    assert.ok(!cleaned.text.includes('Internal Sources'));
    assert.ok(cleaned.text.includes('- Item one'));
    assert.ok(cleaned.text.includes('- Item two'));
    assert.ok(cleaned.text.includes('const x = 1;'));
  });

  it('paginates ASCII and Korean text with p/n and optional source footer', () => {
    const lines = Array.from({ length: 18 }, (_, i) => `Sentence number ${i + 1} with text`).join('\n');
    const pages = paginateForHud(lines, { maxCols: 42, linesPerPage: 9, sources: 3 });
    assert.ok(pages.length >= 3);
    assert.ok(pages[0].endsWith(`1/${pages.length}  Sources: 3`));
    assert.ok(pages[pages.length - 1].endsWith(`${pages.length}/${pages.length}  Sources: 3`));

    const ko = '안녕하세요 테스트 문장입니다. '.repeat(25);
    const koPages = paginateForHud(ko, { maxCols: 40, linesPerPage: 8 });
    assert.ok(koPages.length >= 2);
    assert.ok(koPages[0].endsWith(`1/${koPages.length}`));
  });

  it('preserves pipe-separated table rows through cleanAnswerText and paginateForHud', () => {
    const raw = [
      '## Regional Summary',
      'Region | Owner | Status',
      'APAC North | Alice Kim | OK',
      'EMEA | Pending',
      'Copy code',
    ].join('\n');
    const cleaned = cleanAnswerText(raw);
    assert.equal(
      cleaned.text,
      'Regional Summary\nRegion | Owner | Status\nAPAC North | Alice Kim | OK\nEMEA | Pending',
    );
    const pages = paginateForHud(cleaned.text, { maxCols: 42, linesPerPage: 9 });
    assert.equal(pages.length, 1);
    assert.ok(pages[0].includes('Region | Owner | Status'));
    assert.ok(pages[0].includes('APAC North | Alice Kim | OK'));
    assert.ok(pages[0].includes('EMEA | Pending'));
  });

  it('normalizes URLs safely', () => {
    assert.equal(normalizeUrl('example.com/chat'), 'https://example.com/chat');
    assert.equal(normalizeUrl('http://127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a');
    assert.throws(() => normalizeUrl('javascript:alert(1)'));
    assert.throws(() => normalizeUrl('javascript:123'));
    assert.throws(() => normalizeUrl('about:blank'));
    assert.throws(() => normalizeUrl('ABOUT:BLANK'));
    assert.throws(() => normalizeUrl('file:///etc/passwd'));
    assert.throws(() => normalizeUrl('chrome://settings'));
    assert.throws(() => normalizeUrl('data:text/html,hi'));

    assert.equal(isBlankOrInternalUrl(''), true);
    assert.equal(isBlankOrInternalUrl('about:blank'), true);
    assert.equal(isBlankOrInternalUrl('ABOUT:blank'), true);
    assert.equal(isBlankOrInternalUrl('https://example.com'), false);

    assert.equal(normalizeRestorableUrl(''), '');
    assert.equal(normalizeRestorableUrl('   '), '');
    assert.equal(normalizeRestorableUrl('example.com/app'), 'https://example.com/app');
    assert.throws(() => normalizeRestorableUrl('about:blank'));
    assert.throws(() => normalizeRestorableUrl('javascript:alert(1)'));
    assert.equal(tryNormalizeRestorableUrl('about:blank'), '');
    assert.equal(tryNormalizeRestorableUrl('javascript:alert(1)'), '');
    assert.equal(tryNormalizeRestorableUrl('https://example.com/ok'), 'https://example.com/ok');
  });
});

describe('Profiles loading and matching', () => {
  it('loads built-in profiles and matches URLs with generic fallback', () => {
    const profiles = loadBuiltInProfiles(path.join(REPO_ROOT, 'profiles'));
    const names = profiles.map((p) => p.name);
    for (const expected of ['generic', 'chatgpt', 'claude', 'gemini', 'perplexity']) {
      assert.ok(names.includes(expected), `missing profile ${expected}`);
    }
    assert.equal(selectProfile(profiles, 'https://chatgpt.com/c/123', 'auto').name, 'chatgpt');
    assert.equal(selectProfile(profiles, 'https://claude.ai/chat/abc', 'auto').name, 'claude');
    assert.equal(selectProfile(profiles, 'https://gemini.google.com/app', 'auto').name, 'gemini');
    assert.equal(selectProfile(profiles, 'https://www.perplexity.ai/search?q=hi', 'auto').name, 'perplexity');
    assert.equal(selectProfile(profiles, 'https://example.org/unknown', 'auto').name, 'generic');
    assert.equal(selectProfile(profiles, 'https://chatgpt.com/', 'claude').name, 'claude');
  });

  it('supports custom profile overrides', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-prof-'));
    try {
      fs.mkdirSync(path.join(tmp, 'custom'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'generic.json'),
        JSON.stringify({ name: 'generic', input: ['#base'] }),
      );
      fs.writeFileSync(
        path.join(tmp, 'custom', 'demo.json'),
        JSON.stringify({ name: 'demo', urlPatterns: ['*://demo.example/*'], input: ['#demo-in'] }),
      );
      const profiles = loadProfiles(tmp);
      const matched = selectProfile(profiles, 'https://demo.example/app', 'auto');
      assert.equal(matched.name, 'demo');
      assert.deepEqual(matched.input, ['#demo-in']);
      assert.deepEqual(matched.progressPatterns, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves custom progressPatterns, completionSelectors, waitingSelectors, and fallbackQuietMs in loadProfiles', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-prof-prog-'));
    try {
      fs.mkdirSync(path.join(tmp, 'custom'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'custom', 'custom-bot.json'),
        JSON.stringify({
          name: 'custom-bot',
          urlPatterns: ['*://bot.example/*'],
          progressPatterns: ['^warming up(?:\\.\\.\\.)?$'],
          completionSelectors: ['.reply-done-btn'],
          waitingSelectors: ['.reply-spinner'],
          fallbackQuietMs: 9500,
        }),
      );
      const profiles = loadProfiles(tmp);
      const matched = selectProfile(profiles, 'https://bot.example/chat', 'auto');
      assert.deepEqual(matched.progressPatterns, ['^warming up(?:\\.\\.\\.)?$']);
      assert.deepEqual(matched.completionSelectors, ['.reply-done-btn']);
      assert.deepEqual(matched.waitingSelectors, ['.reply-spinner']);
      assert.equal(matched.fallbackQuietMs, 9500);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('configures submitWaitMs safely for chatgpt while leaving other profiles at 0', () => {
    const profiles = loadProfiles(path.join(REPO_ROOT, 'profiles'));
    const chatgpt = profiles.find((p) => p.name === 'chatgpt');
    assert.ok(chatgpt);
    assert.equal(chatgpt.submitWaitMs, 1500);
    assert.ok(chatgpt.submit.includes('button[data-composer-submit]:not([data-stop-generating])'));

    for (const name of ['claude', 'gemini', 'perplexity', 'generic']) {
      const p = profiles.find((item) => item.name === name);
      assert.ok(p, `missing profile ${name}`);
      assert.equal(p.submitWaitMs, 0, `expected submitWaitMs 0 for ${name}`);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-prof-submitwait-'));
    try {
      fs.mkdirSync(path.join(tmp, 'custom'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'custom', 'valid.json'),
        JSON.stringify({ name: 'valid', submitWaitMs: 750 }),
      );
      fs.writeFileSync(
        path.join(tmp, 'custom', 'high.json'),
        JSON.stringify({ name: 'high', submitWaitMs: 9999 }),
      );
      fs.writeFileSync(
        path.join(tmp, 'custom', 'neg.json'),
        JSON.stringify({ name: 'neg', submitWaitMs: -100 }),
      );
      fs.writeFileSync(
        path.join(tmp, 'custom', 'bad.json'),
        JSON.stringify({ name: 'bad', submitWaitMs: 'fast' }),
      );
      const custom = loadProfiles(tmp);
      assert.equal(custom.find((p) => p.name === 'valid')?.submitWaitMs, 750);
      assert.equal(custom.find((p) => p.name === 'high')?.submitWaitMs, 5000);
      assert.equal(custom.find((p) => p.name === 'neg')?.submitWaitMs, 0);
      assert.equal(custom.find((p) => p.name === 'bad')?.submitWaitMs, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('loads dedicated perplexity profile with .prose response selectors and matches www/non-www path and bare-origin URLs', () => {
    const profiles = loadProfiles(path.join(REPO_ROOT, 'profiles'));
    const perplexity = profiles.find((p) => p.name === 'perplexity');
    assert.ok(perplexity);
    assert.equal(perplexity.displayName, 'Perplexity');
    assert.equal(perplexity.isCustom, false);
    assert.deepEqual(perplexity.response, ['.prose', '[class*="prose"]']);
    assert.ok(perplexity.input.includes('[contenteditable="true"]'));
    assert.ok(perplexity.input.includes('textarea:not([disabled]):not([readonly])'));
    assert.equal(perplexity.submitKey, 'Enter');
    assert.equal(perplexity.quietMs, 1500);
    assert.equal(perplexity.timeoutMs, 120000);

    for (const url of [
      'https://www.perplexity.ai/session/test-123',
      'https://perplexity.ai/session/test-123',
      'https://www.perplexity.ai/search?q=hello',
      'https://www.perplexity.ai',
      'https://www.perplexity.ai/',
      'https://perplexity.ai',
      'https://perplexity.ai/',
    ]) {
      assert.equal(selectProfile(profiles, url, 'auto').name, 'perplexity', url);
    }

    for (const lookalike of [
      'https://notperplexity.ai/session/1',
      'https://www.perplexity.ai.example.com/',
    ]) {
      assert.equal(selectProfile(profiles, lookalike, 'auto').name, 'generic', lookalike);
    }
  });
});

describe('Progress status detection', () => {
  it('does not rely on hardcoded progress phrases by default', () => {
    const samples = [
      '',
      '   ',
      'Analyzing request...',
      'Thinking...',
      '•••Retrieving information on "quarterly sales"',
      '요청을 분석하고 있습니다...',
      '답변을 생성 중입니다',
    ];
    for (const sample of samples) {
      assert.equal(isProgressStatusText(sample), false, `expected no default phrase match for: ${sample}`);
    }
  });

  it('supports optional custom progressPatterns and safely ignores invalid regexes', () => {
    assert.equal(isProgressStatusText('Warming up engine...', ['[invalid', '^warming up engine\\.{0,3}$']), true);
    assert.equal(isProgressStatusText('Warming up engine...', ['[invalid']), false);
  });
});

describe('Language-aware concise suffix formatting', () => {
  it('selects Korean or English suffix when conciseSuffix is empty or legacy default', () => {
    assert.equal(resolveConciseSuffix('매출 요약 알려줘', ''), DEFAULT_CONCISE_SUFFIX_KO);
    assert.equal(resolveConciseSuffix('매출 요약 알려줘', LEGACY_DEFAULT_CONCISE_SUFFIX), DEFAULT_CONCISE_SUFFIX_KO);
    assert.equal(resolveConciseSuffix('Summarize sales', ''), DEFAULT_CONCISE_SUFFIX_EN);
    assert.equal(resolveConciseSuffix('Summarize sales', LEGACY_DEFAULT_CONCISE_SUFFIX), DEFAULT_CONCISE_SUFFIX_EN);
    assert.equal(
      formatPromptText('오늘 일정 알려줘', { promptMode: 'concise', concisePrefix: '', conciseSuffix: '' }),
      `오늘 일정 알려줘\n\n${DEFAULT_CONCISE_SUFFIX_KO}`,
    );
    assert.equal(
      formatPromptText('Summarize Q1', { promptMode: 'concise', concisePrefix: 'Ctx', conciseSuffix: LEGACY_DEFAULT_CONCISE_SUFFIX }),
      `Ctx\n\nSummarize Q1\n\n${DEFAULT_CONCISE_SUFFIX_EN}`,
    );
  });

  it('preserves custom conciseSuffix and leaves detailed mode unchanged', () => {
    assert.equal(resolveConciseSuffix('매출 요약', 'Keep it ultra brief.'), 'Keep it ultra brief.');
    assert.equal(resolveConciseSuffix('Summarize sales', '한 줄로 답해줘.'), '한 줄로 답해줘.');
    assert.equal(
      formatPromptText('Summarize sales', { promptMode: 'concise', concisePrefix: '', conciseSuffix: 'Custom rule.' }),
      'Summarize sales\n\nCustom rule.',
    );
    assert.equal(
      formatPromptText('매출 요약', { promptMode: 'detailed', concisePrefix: 'Ctx', conciseSuffix: '' }),
      '매출 요약',
    );
    assert.equal(
      formatPromptText('Summarize sales', { promptMode: 'concise', concisePrefix: 'Ctx', conciseSuffix: '' }, 'detailed'),
      'Summarize sales',
    );
  });
});

describe('Token auth and CDP guard', () => {
  it('generates persistent pairing token and verifies with constant-time compare', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-tok-'));
    try {
      const tokenFile = path.join(tmp, '.pairing-token');
      const first = loadOrCreatePairingToken({ pairingToken: '', pairingTokenFile: tokenFile });
      assert.equal(first.source, 'generated');
      assert.ok(first.token.length >= 24);
      const second = loadOrCreatePairingToken({ pairingToken: '', pairingTokenFile: tokenFile });
      assert.equal(second.source, 'file');
      assert.equal(second.token, first.token);
      assert.equal(verifyBearerToken(first.token, first.token), true);
      assert.equal(verifyBearerToken(first.token, 'wrong-token'), false);
      assert.equal(verifyBearerToken(first.token, ''), false);
      const uri = buildPairingUri('http://127.0.0.1:8788/', 'dummy-test-token');
      assert.ok(uri.startsWith('evwt://pair?url=http%3A%2F%2F127.0.0.1%3A8788&token=dummy-test-token'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('allows only loopback CDP URLs', () => {
    assert.ok(validateCdpUrl('http://127.0.0.1:9222').startsWith('http://127.0.0.1:9222'));
    assert.ok(validateCdpUrl('http://localhost:9222').startsWith('http://localhost:9222'));
    assert.ok(validateCdpUrl('http://[::1]:9222').includes('::1'));
    assert.throws(() => validateCdpUrl('http://0.0.0.0:9222'));
    assert.throws(() => validateCdpUrl('http://192.168.1.5:9222'));
    assert.throws(() => validateCdpUrl('https://remote.example:9222'));
  });

  it('parses chrome-cdp browser mode and validates CDP URL', () => {
    const cfg = loadConfig({ browserMode: 'chrome-cdp', suppressPairingBanner: true });
    assert.equal(cfg.browserMode, 'chrome-cdp');
    assert.ok(cfg.cdpUrl.includes('127.0.0.1'));
  });
});

describe('Normal Chrome CDP launcher', () => {
  it('parses CDP port from CDP_URL', () => {
    assert.equal(parseCdpPort('http://127.0.0.1:9222'), 9222);
    assert.equal(parseCdpPort('http://127.0.0.1:9333'), 9333);
    assert.equal(parseCdpPort('http://127.0.0.1'), 80);
  });

  it('builds minimal Chrome launch args without automation flags', () => {
    const args = buildChromeLaunchArgs({
      debuggingPort: 9333,
      userDataDir: 'C:\\tmp\\profile',
      headless: false,
    });
    const joined = args.join(' ');
    assert.ok(args.some((a) => a.startsWith('--remote-debugging-port=9333')));
    assert.ok(args.some((a) => a.startsWith('--user-data-dir=')));
    assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
    assert.ok(!joined.includes('--enable-automation'));
    assert.ok(!joined.includes('remote-debugging-pipe'));
    assert.ok(!joined.includes('--no-sandbox'));
  });

  it('adds headless=new only when HEADLESS is true', () => {
    const headlessArgs = buildChromeLaunchArgs({
      debuggingPort: 9222,
      userDataDir: '/tmp/p',
      headless: true,
    });
    assert.ok(headlessArgs.includes('--headless=new'));
    const visibleArgs = buildChromeLaunchArgs({
      debuggingPort: 9222,
      userDataDir: '/tmp/p',
      headless: false,
    });
    assert.ok(!visibleArgs.includes('--headless=new'));
  });

  it('resolves Chrome executable from CHROME_PATH override', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-chrome-'));
    try {
      const fakeExe = path.join(tmp, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
      fs.writeFileSync(fakeExe, '');
      assert.equal(resolveChromeExecutable(fakeExe), fakeExe);
      assert.equal(resolveChromeExecutable(path.join(tmp, 'missing.exe')), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reuses existing CDP endpoint without spawning Chrome', async () => {
    let spawnCalls = 0;
    const versionUrl = cdpJsonVersionUrl('http://127.0.0.1:19991');
    const result = await ensureNormalChromeCdp(
      {
        cdpUrl: 'http://127.0.0.1:19991',
        userDataDir: path.join(os.tmpdir(), 'unused-profile'),
        headless: false,
      },
      {
        fetch: async (url) => {
          assert.equal(String(url), versionUrl);
          return new Response('{}', { status: 200 });
        },
        spawn: () => {
          spawnCalls += 1;
          return { unref: () => {} } as never;
        },
      },
    );
    assert.equal(spawnCalls, 0);
    assert.equal(result.reusedExisting, true);
    assert.equal(result.spawned, false);
  });

  it('spawns Chrome and waits for /json/version when CDP is down', async () => {
    let spawnCalls = 0;
    let spawnedArgs: string[] = [];
    const versionUrl = cdpJsonVersionUrl('http://127.0.0.1:19992');
    let polls = 0;
    const result = await ensureNormalChromeCdp(
      {
        cdpUrl: 'http://127.0.0.1:19992',
        userDataDir: 'D:\\smoke-profile',
        headless: false,
        readyTimeoutMs: 2000,
      },
      {
        fetch: async (url) => {
          polls += 1;
          if (polls < 3) {
            throw new Error('connection refused');
          }
          assert.equal(String(url), versionUrl);
          return new Response('{}', { status: 200 });
        },
        spawn: (_exe, args) => {
          spawnCalls += 1;
          spawnedArgs = [...args];
          return { unref: () => {} } as never;
        },
      },
    );
    assert.equal(spawnCalls, 1);
    assert.equal(result.spawned, true);
    assert.ok(spawnedArgs.some((a) => a.includes('--remote-debugging-port=19992')));
    assert.ok(spawnedArgs.some((a) => a.includes('--user-data-dir=D:\\smoke-profile')));
  });

  it('times out with actionable error when CDP never opens', async () => {
    await assert.rejects(
      () =>
        waitForCdpReady(cdpJsonVersionUrl('http://127.0.0.1:19993'), {
          timeoutMs: 400,
          pollMs: 100,
          profileDir: 'C:\\locked-profile',
          fetch: async () => {
            throw new Error('down');
          },
        }),
      /did not respond/,
    );
  });

  it('probeCdpVersion returns false on network failure', async () => {
    const ok = await probeCdpVersion('http://127.0.0.1:1/nope', async () => {
      throw new Error('fail');
    });
    assert.equal(ok, false);
  });

  it('uses windowsHide=false for GUI Chrome and windowsHide=true for headless Chrome', async () => {
    assert.equal(buildChromeSpawnOptions(false).windowsHide, false);
    assert.equal(buildChromeSpawnOptions(false).detached, true);
    assert.equal(buildChromeSpawnOptions(false).stdio, 'ignore');
    assert.equal(buildChromeSpawnOptions(true).windowsHide, true);

    const seenOpts: Array<{ windowsHide?: boolean; detached?: boolean; stdio?: unknown }> = [];
    const fakeSpawn = (_exe: string, _args: readonly string[], opts: unknown) => {
      seenOpts.push(opts as { windowsHide?: boolean; detached?: boolean; stdio?: unknown });
      return { unref: () => {} } as never;
    };

    spawnChromeDetached('chrome.exe', ['about:blank'], fakeSpawn, { headless: false });
    spawnChromeDetached('chrome.exe', ['about:blank'], fakeSpawn, { headless: true });
    spawnChromeDetached('chrome.exe', ['about:blank'], fakeSpawn);
    assert.equal(seenOpts[0]?.windowsHide, false);
    assert.equal(seenOpts[1]?.windowsHide, true);
    assert.equal(seenOpts[2]?.windowsHide, false);

    // Also verify ensureNormalChromeCdp forwards opts.headless to spawnChromeDetached
    for (const headless of [false, true]) {
      let polls = 0;
      let capturedWindowsHide: boolean | undefined;
      await ensureNormalChromeCdp(
        {
          cdpUrl: 'http://127.0.0.1:19994',
          userDataDir: 'D:\\smoke-profile',
          headless,
          readyTimeoutMs: 2000,
        },
        {
          fetch: async () => {
            polls += 1;
            if (polls < 2) throw new Error('starting');
            return new Response('{}', { status: 200 });
          },
          spawn: (_exe, _args, opts) => {
            capturedWindowsHide = (opts as { windowsHide?: boolean }).windowsHide;
            return { unref: () => {} } as never;
          },
        },
      );
      assert.equal(capturedWindowsHide, headless);
    }
  });
});

describe('Cloudflare challenge detection and auth-scan pause', () => {
  it('detects Cloudflare challenge titles and URLs/frame URLs accurately', () => {
    assert.equal(isCloudflareChallengeTitle('Just a moment'), true);
    assert.equal(isCloudflareChallengeTitle('Just a moment...'), true);
    assert.equal(isCloudflareChallengeTitle('  JUST A MOMENT…  '), true);
    assert.equal(isCloudflareChallengeTitle('잠시만 기다리십시오'), true);
    assert.equal(isCloudflareChallengeTitle('잠시만 기다리십시오...'), true);
    assert.equal(isCloudflareChallengeTitle('Claude'), false);
    assert.equal(isCloudflareChallengeTitle(''), false);

    assert.equal(isCloudflareChallengeUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b'), true);
    assert.equal(isCloudflareChallengeUrl('https://claude.ai/cdn-cgi/challenge-platform/scripts/jsd/main.js'), true);
    assert.equal(isCloudflareChallengeUrl('https://claude.ai/login'), false);

    assert.equal(
      isCloudflareChallengePage({ title: 'Just a moment...', pageUrl: 'https://claude.ai', frameUrls: [] }),
      true,
    );
    assert.equal(
      isCloudflareChallengePage({
        title: 'Claude',
        pageUrl: 'https://claude.ai/login',
        frameUrls: ['https://challenges.cloudflare.com/turnstile/v0/api.js'],
      }),
      true,
    );
    assert.equal(
      isCloudflareChallengePage({
        title: 'Claude',
        pageUrl: 'https://claude.ai/chat/123',
        frameUrls: ['https://claude.ai/chat/123'],
      }),
      false,
    );
  });

  it('pauses frame.evaluate on Cloudflare challenge pages and resumes automatically once cleared', async () => {
    let pageUrl = 'https://claude.ai/login';
    let title = 'Just a moment...';
    let frameUrls = ['https://claude.ai/login'];
    let evaluateCalls = 0;
    let titleCalls = 0;

    const makeFrame = (url: string): AuthScannableFrame => ({
      url: () => url,
      evaluate: async () => {
        evaluateCalls += 1;
        return { required: false, kind: null, fields: [] } as never;
      },
    });

    const fakePage: AuthScannablePage = {
      isClosed: () => false,
      url: () => pageUrl,
      title: async () => {
        titleCalls += 1;
        return title;
      },
      frames: () => frameUrls.map(makeFrame),
    };

    const prevAuth: AuthState = {
      required: true,
      kind: 'captcha',
      fields: [],
      frameUrl: 'https://claude.ai/login',
    };

    // 1. Challenge detected by title -> 0 frame.evaluate calls, previous auth preserved
    const pausedByTitle = await scanPageAuth(fakePage, { auth: [], shadow: true }, {
      pauseOnCloudflareChallenge: true,
      previousAuthState: prevAuth,
    });
    assert.equal(pausedByTitle.pausedForCloudflareChallenge, true);
    assert.equal(evaluateCalls, 0);
    assert.deepEqual(pausedByTitle.authState, prevAuth);

    // 2. Challenge detected by frame URL -> 0 frame.evaluate calls AND 0 page.title() calls (URL-first)
    title = 'Claude';
    titleCalls = 0;
    frameUrls = ['https://claude.ai/login', 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x'];
    assert.equal(await isPageOnCloudflareChallenge(fakePage), true);
    assert.equal(titleCalls, 0);
    const pausedByFrame = await scanPageAuth(fakePage, { auth: [], shadow: true });
    assert.equal(pausedByFrame.pausedForCloudflareChallenge, true);
    assert.equal(evaluateCalls, 0);
    assert.equal(pausedByFrame.authState.required, false);

    // 3. Explicit unpaused scan (force=1 / user submit) still evaluates frames
    const forced = await scanPageAuth(fakePage, { auth: [], shadow: true }, {
      pauseOnCloudflareChallenge: false,
    });
    assert.equal(forced.pausedForCloudflareChallenge, false);
    assert.equal(evaluateCalls, 2);

    // 4. Once challenge clears, periodic scanning resumes automatically
    evaluateCalls = 0;
    title = 'Claude';
    pageUrl = 'https://claude.ai/new';
    frameUrls = ['https://claude.ai/new'];
    const resumed = await scanPageAuth(fakePage, { auth: [], shadow: true });
    assert.equal(resumed.pausedForCloudflareChallenge, false);
    assert.equal(evaluateCalls, 1);
  });
});

describe('Log redaction', () => {
  it('redacts sensitive keys and Bearer headers', () => {
    const redacted = redactValue({
      user: 'alice',
      password: 'dummy-password',
      otp: '999999',
      totpCode: '888888',
      token: 'dummy-token',
      secretKey: 'dummy-secret',
      pin: '1234',
      header: 'Bearer dummy-bearer-value',
      nested: { pwd: 'hidden' },
    }) as Record<string, unknown>;
    assert.equal(redacted.user, 'alice');
    assert.equal(redacted.password, '[REDACTED]');
    assert.equal(redacted.otp, '[REDACTED]');
    assert.equal(redacted.totpCode, '[REDACTED]');
    assert.equal(redacted.token, '[REDACTED]');
    assert.equal(redacted.secretKey, '[REDACTED]');
    assert.equal(redacted.pin, '[REDACTED]');
    assert.equal(redacted.header, 'Bearer [REDACTED]');
    assert.deepEqual(redacted.nested, { pwd: '[REDACTED]' });

    const lines: string[] = [];
    const logger = createLogger((l) => lines.push(l));
    logger.info('Auth attempt Bearer supersecret123', { password: 'abc', safe: true });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes('supersecret123'));
    assert.ok(!lines[0].includes('"abc"'));
    assert.ok(lines[0].includes('"safe":true'));
  });
});

describe('Whisper HTTP STT adapter', () => {
  it('normalizes loopback Whisper URLs and rejects non-loopback or non-HTTP URLs', () => {
    assert.equal(normalizeWhisperUrl('http://127.0.0.1:8178'), 'http://127.0.0.1:8178/inference');
    assert.equal(normalizeWhisperUrl('http://127.0.0.1:8178/'), 'http://127.0.0.1:8178/inference');
    assert.equal(
      normalizeWhisperUrl('http://localhost:8178/custom/endpoint'),
      'http://localhost:8178/custom/endpoint',
    );
    assert.equal(normalizeWhisperUrl('http://[::1]:8178'), 'http://[::1]:8178/inference');
    assert.equal(normalizeWhisperUrl('https://localhost:8178/inference'), 'https://localhost:8178/inference');
    assert.throws(() => normalizeWhisperUrl(''));
    assert.throws(() => normalizeWhisperUrl('   '));
    assert.throws(() => normalizeWhisperUrl('not-a-url'));
    assert.throws(() => normalizeWhisperUrl('ws://127.0.0.1:8178/inference'));
    assert.throws(() => normalizeWhisperUrl('http://0.0.0.0:8178'));
    assert.throws(() => normalizeWhisperUrl('http://192.168.1.5:8178'));
    assert.throws(() => normalizeWhisperUrl('https://remote.example:8178'));
  });

  it('parses JSON and plain-text Whisper HTTP responses', () => {
    assert.equal(parseWhisperHttpResponse('{"text":" Hello \\n"}'), 'Hello');
    assert.equal(parseWhisperHttpResponse('  Plain output \n'), 'Plain output');
    assert.equal(parseWhisperHttpResponse('"  Quoted text  "'), 'Quoted text');
    assert.throws(() => parseWhisperHttpResponse(''));
    assert.throws(() => parseWhisperHttpResponse('   \n  '));
    assert.throws(() => parseWhisperHttpResponse('{"text":"   "}'));
    assert.throws(() => parseWhisperHttpResponse('{}'));
    assert.throws(() => parseWhisperHttpResponse('123'));
  });

  it('detects unreachable HTTP errors without matching HTTP status or transcript errors', () => {
    assert.equal(isHttpUnreachableError(new TypeError('fetch failed')), true);
    const connRefused = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    assert.equal(isHttpUnreachableError(new Error('request failed', { cause: connRefused })), true);
    const agg = new AggregateError([connRefused], 'multiple errors');
    assert.equal(isHttpUnreachableError(agg), true);
    assert.equal(isHttpUnreachableError(new Error('Whisper HTTP STT failed (500 Internal Server Error): boom')), false);
    assert.equal(isHttpUnreachableError(new Error('Whisper HTTP STT returned an empty transcript')), false);
  });

  it('posts multipart FormData and handles JSON responses and non-2xx errors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-http-stt-'));
    try {
      const wavPath = path.join(tmp, 'sample.wav');
      const wavBuf = pcm16ToWav(Buffer.alloc(320));
      fs.writeFileSync(wavPath, wavBuf);

      let capturedUrl = '';
      let capturedMethod = '';
      let capturedForm: FormData | null = null;
      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = init?.method ?? '';
        capturedForm = init?.body as FormData;
        return new Response(JSON.stringify({ text: ' Transcribed answer \n' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const adapter = new HttpSttAdapter('http://127.0.0.1:8178', 5000, mockFetch);
      assert.equal(adapter.name, 'http');
      assert.equal(adapter.available, true);
      assert.ok(adapter.detail.includes('http://127.0.0.1:8178/inference'));

      const text = await adapter.transcribe(wavPath, 'ko');
      assert.equal(text, 'Transcribed answer');
      assert.equal(capturedUrl, 'http://127.0.0.1:8178/inference');
      assert.equal(capturedMethod, 'POST');
      assert.ok(capturedForm !== null);
      const form = capturedForm as FormData;
      assert.equal(form.get('response_format'), 'json');
      assert.equal(form.get('language'), 'ko');
      const uploaded = form.get('file') as File;
      assert.equal(uploaded.name, 'sample.wav');
      assert.equal(uploaded.size, wavBuf.byteLength);

      const errorFetch: typeof fetch = async () =>
        new Response('server failure', { status: 500, statusText: 'Internal Server Error' });
      const errAdapter = new HttpSttAdapter('http://127.0.0.1:8178', 5000, errorFetch);
      await assert.rejects(() => errAdapter.transcribe(wavPath, ''), /Whisper HTTP STT failed \(500 Internal Server Error\)/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('selects STT adapters in precedence order and falls back only on unreachable errors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-stt-sel-'));
    try {
      const baseCfg = {
        dataDir: tmp,
        browserMode: 'persistent' as const,
        suppressPairingBanner: true,
      };

      // mock takes precedence over whisperUrl
      const mockAdapter = createSttAdapter(
        loadConfig({ ...baseCfg, sttAdapter: 'mock', whisperUrl: 'http://127.0.0.1:8178', whisperCmd: 'echo hi' }),
      );
      assert.equal(mockAdapter.name, 'mock');

      // auto + whisperUrl + whisperCmd selects http with fallback
      const autoHttp = createSttAdapter(
        loadConfig({ ...baseCfg, sttAdapter: 'auto', whisperUrl: 'http://127.0.0.1:8178', whisperCmd: 'echo hi' }),
      );
      assert.equal(autoHttp.name, 'http');
      assert.equal(autoHttp.available, true);
      assert.ok(autoHttp instanceof FallbackSttAdapter);
      assert.ok(autoHttp.detail.includes('http://127.0.0.1:8178/inference'));
      assert.ok(autoHttp.detail.includes('fallback:'));

      // http with empty whisperUrl returns unavailable
      const unavail = createSttAdapter(
        loadConfig({ ...baseCfg, sttAdapter: 'http', whisperUrl: '', whisperCmd: 'echo hi' }),
      );
      assert.equal(unavail.name, 'unavailable');
      assert.equal(unavail.available, false);

      // cmd ignores whisperUrl
      const cmdAdapter = createSttAdapter(
        loadConfig({ ...baseCfg, sttAdapter: 'cmd', whisperUrl: 'http://127.0.0.1:8178', whisperCmd: 'echo hi' }),
      );
      assert.equal(cmdAdapter.name, 'cmd');

      // FallbackSttAdapter falls back on unreachable error, not on HTTP 500
      let fallbackCalls = 0;
      const fallback: SttAdapter = {
        name: 'cmd',
        available: true,
        detail: 'fallback cmd',
        async transcribe() {
          fallbackCalls += 1;
          return 'from fallback';
        },
      };

      const unreachablePrimary: SttAdapter = {
        name: 'http',
        available: true,
        detail: 'http primary',
        async transcribe() {
          throw new TypeError('fetch failed');
        },
      };
      const withUnreachable = new FallbackSttAdapter(unreachablePrimary, fallback);
      assert.equal(withUnreachable.name, 'http');
      assert.equal(await withUnreachable.transcribe('a.wav', 'auto'), 'from fallback');
      assert.equal(fallbackCalls, 1);

      const status500Primary: SttAdapter = {
        name: 'http',
        available: true,
        detail: 'http primary',
        async transcribe() {
          throw new Error('Whisper HTTP STT failed (500 Internal Server Error): boom');
        },
      };
      const with500 = new FallbackSttAdapter(status500Primary, fallback);
      await assert.rejects(() => with500.transcribe('a.wav', 'auto'), /500 Internal Server Error/);
      assert.equal(fallbackCalls, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  cancelled: boolean;
}

function createFakeClock(startMs = 1_000_000): KeepAliveClock & {
  advance(ms: number): Promise<void>;
} {
  let nowMs = startMs;
  let nextId = 1;
  const timers: FakeTimer[] = [];

  const clock: KeepAliveClock & { advance(ms: number): Promise<void> } = {
    now: () => nowMs,
    setTimeout(fn, ms) {
      const entry: FakeTimer = { id: nextId++, at: nowMs + ms, fn, cancelled: false };
      timers.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(handle) {
      const id = handle as unknown as number;
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cancelled = true;
    },
    async advance(ms: number) {
      const target = nowMs + ms;
      while (true) {
        let next: FakeTimer | null = null;
        for (const t of timers) {
          if (t.cancelled || t.at > target) continue;
          if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) {
            next = t;
          }
        }
        if (!next) break;
        next.cancelled = true;
        nowMs = next.at;
        next.fn();
        // Flush microtasks so async runDue() finishes and reschedules before continuing
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      }
      nowMs = target;
    },
  };
  return clock;
}

describe('Keep-alive config, settings persistence, and two-stage idle scheduler', () => {
  it('uses defaults and safely clamps interval/reload settings from env and overrides', () => {
    const savedInterval = process.env.KEEP_ALIVE_INTERVAL_MIN;
    const savedReload = process.env.KEEP_ALIVE_RELOAD;
    const savedHours = process.env.KEEP_ALIVE_RELOAD_HOURS;
    delete process.env.KEEP_ALIVE_INTERVAL_MIN;
    delete process.env.KEEP_ALIVE_RELOAD;
    delete process.env.KEEP_ALIVE_RELOAD_HOURS;
    try {
      const defaults = loadConfig({ browserMode: 'persistent', suppressPairingBanner: true });
      assert.equal(defaults.keepAliveIntervalMin, DEFAULT_KEEP_ALIVE_INTERVAL_MIN);
      assert.equal(defaults.keepAliveIntervalMin, 60);
      assert.equal(defaults.keepAliveReload, DEFAULT_KEEP_ALIVE_RELOAD);
      assert.equal(defaults.keepAliveReload, false);
      assert.equal(defaults.keepAliveReloadHours, DEFAULT_KEEP_ALIVE_RELOAD_HOURS);
      assert.equal(defaults.keepAliveReloadHours, 1);

      assert.equal(parseKeepAliveIntervalMin(0, 60), 0);
      assert.equal(parseKeepAliveIntervalMin(1, 60), 1);
      assert.equal(parseKeepAliveIntervalMin(60, 10), 60);
      assert.equal(parseKeepAliveIntervalMin(720, 60), 720);
      assert.equal(parseKeepAliveIntervalMin(-5, 60), 0);
      assert.equal(parseKeepAliveIntervalMin(999, 60), 720);
      assert.equal(parseKeepAliveIntervalMin('abc', 60), 60);
      assert.equal(parseKeepAliveIntervalMin('', 60), 60);
      assert.equal(parseKeepAliveIntervalMin(true, 60), 60);

      assert.equal(parseKeepAliveReloadHours(1, 4), 1);
      assert.equal(parseKeepAliveReloadHours(24, 1), 24);
      assert.equal(parseKeepAliveReloadHours(0, 4), 1);
      assert.equal(parseKeepAliveReloadHours(99, 4), 24);
      assert.equal(parseKeepAliveReloadHours('bad', 4), 4);

      assert.equal(parseKeepAliveBool(true, false), true);
      assert.equal(parseKeepAliveBool(false, true), false);
      assert.equal(parseKeepAliveBool('true', false), true);
      assert.equal(parseKeepAliveBool('0', true), false);
      assert.equal(parseKeepAliveBool('invalid', true), true);

      process.env.KEEP_ALIVE_INTERVAL_MIN = '15';
      process.env.KEEP_ALIVE_RELOAD = 'true';
      process.env.KEEP_ALIVE_RELOAD_HOURS = '4';
      const fromEnv = loadConfig({ browserMode: 'persistent', suppressPairingBanner: true });
      assert.equal(fromEnv.keepAliveIntervalMin, 15);
      assert.equal(fromEnv.keepAliveReload, true);
      assert.equal(fromEnv.keepAliveReloadHours, 4);

      // Override with 0 and false must not fall back to env
      const overridden = loadConfig({
        browserMode: 'persistent',
        suppressPairingBanner: true,
        keepAliveIntervalMin: 0,
        keepAliveReload: false,
        keepAliveReloadHours: 24,
      });
      assert.equal(overridden.keepAliveIntervalMin, 0);
      assert.equal(overridden.keepAliveReload, false);
      assert.equal(overridden.keepAliveReloadHours, 24);
    } finally {
      if (savedInterval === undefined) delete process.env.KEEP_ALIVE_INTERVAL_MIN;
      else process.env.KEEP_ALIVE_INTERVAL_MIN = savedInterval;
      if (savedReload === undefined) delete process.env.KEEP_ALIVE_RELOAD;
      else process.env.KEEP_ALIVE_RELOAD = savedReload;
      if (savedHours === undefined) delete process.env.KEEP_ALIVE_RELOAD_HOURS;
      else process.env.KEEP_ALIVE_RELOAD_HOURS = savedHours;
    }
  });

  it('persists and clamps keep-alive options in SettingsStore', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-set-'));
    try {
      const cfg = loadConfig({
        dataDir: tmp,
        browserMode: 'persistent',
        suppressPairingBanner: true,
        keepAliveIntervalMin: 60,
        keepAliveReload: false,
        keepAliveReloadHours: 1,
      });
      const store = new SettingsStore(tmp, cfg);
      assert.equal(store.get().keepAliveIntervalMin, 60);
      assert.equal(store.get().keepAliveReload, false);
      assert.equal(store.get().keepAliveReloadHours, 1);

      store.update({
        keepAliveIntervalMin: 900,
        keepAliveReload: true,
        keepAliveReloadHours: 0,
      });
      assert.equal(store.get().keepAliveIntervalMin, 720);
      assert.equal(store.get().keepAliveReload, true);
      assert.equal(store.get().keepAliveReloadHours, 1);

      // Invalid values keep previous values
      store.update({
        keepAliveIntervalMin: 'nope' as unknown as number,
        keepAliveReload: 'maybe' as unknown as boolean,
        keepAliveReloadHours: 'NaN' as unknown as number,
      });
      assert.equal(store.get().keepAliveIntervalMin, 720);
      assert.equal(store.get().keepAliveReload, true);
      assert.equal(store.get().keepAliveReloadHours, 1);

      // Reload from disk preserves persisted values
      const reloaded = new SettingsStore(tmp, cfg);
      assert.equal(reloaded.get().keepAliveIntervalMin, 720);
      assert.equal(reloaded.get().keepAliveReload, true);
      assert.equal(reloaded.get().keepAliveReloadHours, 1);

      reloaded.update({ keepAliveIntervalMin: 0, keepAliveReloadHours: 24 });
      assert.equal(reloaded.get().keepAliveIntervalMin, 0);
      assert.equal(reloaded.get().keepAliveReloadHours, 24);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resets idle timers on activity and repeats only after another full idle interval', async () => {
    const clock = createFakeClock(0);
    let pings = 0;
    let reloads = 0;
    const scheduler = new KeepAliveScheduler(
      { intervalMin: 10, reload: false, reloadHours: 1 },
      {
        runPing: async () => {
          pings += 1;
          return 'ok';
        },
        runReload: async () => {
          reloads += 1;
          return 'ok';
        },
      },
      clock,
    );
    scheduler.start();

    await clock.advance(9 * 60_000);
    assert.equal(pings, 0);
    scheduler.recordActivity();
    await clock.advance(9 * 60_000);
    assert.equal(pings, 0);
    await clock.advance(60_000);
    assert.equal(pings, 1);
    assert.equal(reloads, 0);
    assert.equal(scheduler.getStatus().lastPingResult, 'ok');
    assert.equal(scheduler.getStatus().lastReloadAt, null);

    // Next ping waits another full 10-minute idle interval
    await clock.advance(9 * 60_000);
    assert.equal(pings, 1);
    await clock.advance(60_000);
    assert.equal(pings, 2);
    scheduler.stop();
  });

  it('runs independent stages and counts reload for both when due together', async () => {
    const clock = createFakeClock(0);
    const events: string[] = [];
    const scheduler = new KeepAliveScheduler(
      { intervalMin: 30, reload: true, reloadHours: 1 },
      {
        runPing: async () => {
          events.push(`ping@${clock.now() / 60_000}m`);
          return 'ok';
        },
        runReload: async () => {
          events.push(`reload@${clock.now() / 60_000}m`);
          return 'ok';
        },
      },
      clock,
    );
    scheduler.start();

    await clock.advance(30 * 60_000);
    assert.deepEqual(events, ['ping@30m']);

    // At 60m both ping (30m after 30m) and reload (1h after 0m) are due -> reload only, counted for both
    await clock.advance(30 * 60_000);
    assert.deepEqual(events, ['ping@30m', 'reload@60m']);
    assert.equal(scheduler.getStatus().lastReloadAt, 60 * 60_000);
    assert.equal(scheduler.getStatus().lastPingAt, 60 * 60_000);

    // Next ping is at 90m
    await clock.advance(30 * 60_000);
    assert.deepEqual(events, ['ping@30m', 'reload@60m', 'ping@90m']);
    scheduler.stop();
  });

  it('reschedules immediately on updateSettings and records skipped/error guard results', async () => {
    const clock = createFakeClock(0);
    let mode: 'busy' | 'auth' | 'error' | 'ok' = 'busy';
    let pings = 0;
    let reloads = 0;
    const scheduler = new KeepAliveScheduler(
      { intervalMin: 60, reload: false, reloadHours: 1 },
      {
        runPing: async () => {
          pings += 1;
          if (mode === 'busy') return 'skipped:busy';
          if (mode === 'auth') return 'skipped:auth-required';
          if (mode === 'error') throw new Error('timeout');
          return 'ok';
        },
        runReload: async () => {
          reloads += 1;
          return mode === 'auth' ? 'skipped:auth-required' : 'ok';
        },
      },
      clock,
    );
    scheduler.start();

    // Switch to 5-minute ping without restart
    scheduler.updateSettings({ intervalMin: 5, reload: false, reloadHours: 1 });
    await clock.advance(5 * 60_000);
    assert.equal(pings, 1);
    assert.equal(scheduler.getStatus().lastPingResult, 'skipped:busy');

    mode = 'error';
    await clock.advance(5 * 60_000);
    assert.equal(pings, 2);
    assert.equal(scheduler.getStatus().lastPingResult, 'error:timeout');

    // Disable ping, enable 1h reload on auth screen
    mode = 'auth';
    scheduler.updateSettings({ intervalMin: 0, reload: true, reloadHours: 1 });
    await clock.advance(60 * 60_000);
    assert.equal(pings, 2);
    assert.equal(reloads, 1);
    assert.equal(scheduler.getStatus().lastReloadResult, 'skipped:auth-required');

    // Disable both -> no further actions
    scheduler.updateSettings({ intervalMin: 0, reload: false, reloadHours: 1 });
    await clock.advance(24 * 60 * 60_000);
    assert.equal(pings, 2);
    assert.equal(reloads, 1);
    scheduler.stop();
  });
});

describe('Screenshot ETag helpers', () => {
  it('computes deterministic quoted SHA-1 ETags for screenshot bytes', () => {
    const a1 = computeScreenshotEtag(Buffer.from('png-bytes-a'));
    const a2 = computeScreenshotEtag(new Uint8Array(Buffer.from('png-bytes-a')));
    const b = computeScreenshotEtag(Buffer.from('png-bytes-b'));
    assert.match(a1, /^"[0-9a-f]{40}"$/);
    assert.equal(a1, a2);
    assert.notEqual(a1, b);
  });

  it('matches If-None-Match headers with exact, weak, list, and wildcard rules', () => {
    const etag = computeScreenshotEtag(Buffer.from('sample-image'));
    const other = computeScreenshotEtag(Buffer.from('different-image'));
    const unquoted = etag.slice(1, -1);

    assert.equal(etagMatchesIfNoneMatch(undefined, etag), false);
    assert.equal(etagMatchesIfNoneMatch('', etag), false);
    assert.equal(etagMatchesIfNoneMatch(etag, etag), true);
    assert.equal(etagMatchesIfNoneMatch(`W/${etag}`, etag), true);
    assert.equal(etagMatchesIfNoneMatch(`${other}, ${etag}`, etag), true);
    assert.equal(etagMatchesIfNoneMatch([other, ` W/${etag} `], etag), true);
    assert.equal(etagMatchesIfNoneMatch('*', etag), true);
    assert.equal(etagMatchesIfNoneMatch(other, etag), false);
    assert.equal(etagMatchesIfNoneMatch(unquoted, etag), false);
  });
});

describe('Keep site connected settings persistence', () => {
  it('defaults keepSiteConnected to true, preserves lastUrl on unrelated updates, validates atomically, and sanitizes disk state', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-keep-site-'));
    try {
      const cfg = loadConfig({
        dataDir: tmp,
        browserMode: 'persistent',
        browserProfileDir: path.join(tmp, 'profile'),
        pairingTokenFile: path.join(tmp, '.pairing-token'),
        keepSiteConnected: true,
      });
      const store = new SettingsStore(tmp, cfg);
      assert.equal(store.get().keepSiteConnected, true);
      assert.equal(store.get().lastUrl, '');

      store.update({ lastUrl: 'example.com/chat' });
      assert.equal(store.get().lastUrl, 'https://example.com/chat');

      // Unrelated update must preserve lastUrl
      store.update({ promptMode: 'detailed', keepSiteConnected: false });
      assert.equal(store.get().promptMode, 'detailed');
      assert.equal(store.get().keepSiteConnected, false);
      assert.equal(store.get().lastUrl, 'https://example.com/chat');

      // Invalid lastUrl rejects atomically without modifying other fields in the same patch
      for (const bad of ['about:blank', 'javascript:alert(1)', 'file:///tmp/x']) {
        assert.throws(
          () => store.update({ keepSiteConnected: true, lastUrl: bad }),
          SettingsValidationError,
        );
        assert.equal(store.get().keepSiteConnected, false);
        assert.equal(store.get().lastUrl, 'https://example.com/chat');
      }

      // Reload from disk preserves persisted values
      const reloaded = new SettingsStore(tmp, cfg);
      assert.equal(reloaded.get().keepSiteConnected, false);
      assert.equal(reloaded.get().lastUrl, 'https://example.com/chat');

      // Explicit empty string clears lastUrl
      reloaded.update({ lastUrl: '' });
      assert.equal(reloaded.get().lastUrl, '');

      // Corrupted about:blank on disk sanitizes to empty string on load
      const settingsPath = path.join(tmp, 'settings.json');
      const diskObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      diskObj.lastUrl = 'about:blank';
      diskObj.keepSiteConnected = true;
      fs.writeFileSync(settingsPath, `${JSON.stringify(diskObj, null, 2)}\n`, 'utf8');

      const sanitized = new SettingsStore(tmp, cfg);
      assert.equal(sanitized.get().keepSiteConnected, true);
      assert.equal(sanitized.get().lastUrl, '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('History limit store and settings', () => {
  it('stores up to 50 items and honors requested limits cleanly', () => {
    const store = new HistoryStore(50);
    for (let i = 1; i <= 60; i += 1) {
      store.add({
        url: 'https://example.com',
        profile: 'chatgpt',
        prompt: `Question ${i}`,
        answer: `Answer ${i}`,
        pages: [`Answer ${i}\n1/1`],
        sources: null,
      });
    }
    assert.equal(store.list(10).length, 10);
    assert.equal(store.list(20).length, 20);
    assert.equal(store.list(50).length, 50);
    assert.equal(store.list(999).length, 50);
    assert.equal(store.list(50)[0]!.prompt, 'Question 60');
    assert.equal(store.list(50)[49]!.prompt, 'Question 11');
  });

  it('defaults historyLimit to 20, persists updates, clamps bounds, and ignores invalid values', () => {
    assert.equal(DEFAULT_HISTORY_LIMIT, 20);
    assert.equal(parseHistoryLimit(undefined), 20);
    assert.equal(parseHistoryLimit(10), 10);
    assert.equal(parseHistoryLimit('50'), 50);
    assert.equal(parseHistoryLimit(0), 1);
    assert.equal(parseHistoryLimit(100), 50);
    assert.equal(parseHistoryLimit('bad', 20), 20);
    assert.equal(parseHistoryLimit(true, 20), 20);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-hist-limit-'));
    try {
      const cfg = loadConfig({
        dataDir: tmp,
        browserMode: 'persistent',
        suppressPairingBanner: true,
      });
      const store = new SettingsStore(tmp, cfg);
      assert.equal(store.get().historyLimit, 20);

      store.update({ historyLimit: 50 });
      assert.equal(store.get().historyLimit, 50);

      store.update({ historyLimit: 0 });
      assert.equal(store.get().historyLimit, 1);

      store.update({ historyLimit: 100 });
      assert.equal(store.get().historyLimit, 50);

      store.update({ historyLimit: 'invalid' as unknown as number });
      assert.equal(store.get().historyLimit, 50);

      const reloaded = new SettingsStore(tmp, cfg);
      assert.equal(reloaded.get().historyLimit, 50);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('filters history by site origin (preserving legacy empty-URL items) and persists deletions to disk', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-hist-persist-'));
    try {
      assert.equal(normalizeSiteKey('https://ChatGPT.com/c/123?foo=bar'), 'https://chatgpt.com');
      assert.equal(normalizeSiteKey('http://127.0.0.1:8080/chat'), 'http://127.0.0.1:8080');
      assert.equal(normalizeSiteKey(''), '');
      assert.equal(normalizeSiteKey('not-a-url'), '');

      const store = new HistoryStore(50, tmp);
      const a1 = store.add({
        url: 'https://alpha.example/chat/1',
        profile: 'generic',
        prompt: 'Alpha Q1',
        answer: 'Alpha A1',
        pages: ['Alpha A1\n1/1'],
        sources: null,
      });
      const b1 = store.add({
        url: 'https://beta.example/app',
        profile: 'generic',
        prompt: 'Beta Q1',
        answer: 'Beta A1',
        pages: ['Beta A1\n1/1'],
        sources: null,
      });
      const legacy = store.add({
        url: '',
        profile: 'generic',
        prompt: 'Legacy Q',
        answer: 'Legacy A',
        pages: ['Legacy A\n1/1'],
        sources: null,
      });
      const a2 = store.add({
        url: 'https://alpha.example/chat/2',
        profile: 'generic',
        prompt: 'Alpha Q2',
        answer: 'Alpha A2',
        pages: ['Alpha A2\n1/1'],
        sources: null,
      });

      const alphaOnly = store.list(20, 'https://alpha.example/other');
      assert.deepEqual(
        alphaOnly.map((it) => it.id),
        [a2.id, legacy.id, a1.id],
      );

      const betaOnly = store.list(20, 'https://beta.example');
      assert.deepEqual(
        betaOnly.map((it) => it.id),
        [legacy.id, b1.id],
      );

      assert.equal(store.deleteById(a1.id), true);
      assert.equal(store.deleteById('nonexistent'), false);

      // Reload from disk -> deleted item stays gone
      const reloaded = new HistoryStore(50, tmp);
      assert.deepEqual(
        reloaded.list(20, 'https://alpha.example').map((it) => it.id),
        [a2.id, legacy.id],
      );

      // Clear alpha only -> beta and legacy remain
      const cleared = reloaded.clear('https://alpha.example/x');
      assert.equal(cleared, 1);

      const afterClear = new HistoryStore(50, tmp);
      assert.deepEqual(
        afterClear.list(20).map((it) => it.id),
        [legacy.id, b1.id],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stores and reloads optional siteLabel on new entries without breaking legacy entries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evwt-hist-label-'));
    try {
      const histFile = path.join(tmp, 'history.json');
      fs.writeFileSync(
        histFile,
        JSON.stringify([
          {
            id: 'legacy-1',
            ts: '2026-12-01T00:00:00.000Z',
            url: 'https://www.perplexity.ai/search?q=old',
            profile: 'generic',
            prompt: 'old q',
            answer: 'old a',
            pages: ['old a\n1/1'],
            sources: null,
          },
        ]),
      );

      const store = new HistoryStore(50, tmp);
      const added = store.add({
        url: 'https://www.perplexity.ai/search?q=new',
        profile: 'generic',
        siteLabel: 'Perplexity',
        prompt: 'new q',
        answer: 'new a',
        pages: ['new a\n1/1'],
        sources: null,
      });
      assert.equal(added.siteLabel, 'Perplexity');

      const reloaded = new HistoryStore(50, tmp);
      const items = reloaded.list(10);
      assert.equal(items.length, 2);
      assert.equal(items[0]?.id, added.id);
      assert.equal(items[0]?.siteLabel, 'Perplexity');
      assert.equal(items[1]?.id, 'legacy-1');
      assert.equal(items[1]?.siteLabel, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Site display label resolution (bookmarks & hostname fallback)', () => {
  const genericProfile = { name: 'generic', displayName: 'Generic (Auto-Hook)' };
  const claudeProfile = { name: 'claude', displayName: 'Claude' };
  const customProfile = { name: 'work-portal', displayName: 'Work Portal' };

  it('matches default Perplexity bookmark with and without www, scheme, case, and trailing slash', () => {
    for (const url of [
      'https://www.perplexity.ai',
      'https://www.perplexity.ai/',
      'https://perplexity.ai/search?q=hello',
      'http://WWW.PERPLEXITY.AI/search/',
    ]) {
      assert.equal(findMatchingBookmark(url, DEFAULT_BOOKMARKS)?.name, 'Perplexity', url);
      assert.equal(
        resolveSiteDisplayLabel({
          profile: genericProfile,
          url,
          bookmarks: DEFAULT_BOOKMARKS,
        }),
        'Perplexity',
        url,
      );
    }
  });

  it('prefers longer boundary-safe path prefix matches and skips empty bookmark URLs', () => {
    const bookmarks = [
      { name: 'Work Portal (set URL)', url: '' },
      { name: 'Corp Root', url: 'https://portal.example.com/' },
      { name: 'Portal App', url: 'https://portal.example.com/assistant' },
      { name: 'Portal Admin', url: 'https://portal.example.com/assistant/admin/' },
      { name: 'Sub Only', url: 'https://onlypath.example.com/new' },
    ];

    assert.equal(findMatchingBookmark('https://portal.example.com/assistant/chat', bookmarks)?.name, 'Portal App');
    assert.equal(findMatchingBookmark('https://portal.example.com/assistant/admin/users', bookmarks)?.name, 'Portal Admin');
    // Boundary safety: /assistant-other must NOT match /assistant, so it falls back to Corp Root
    assert.equal(findMatchingBookmark('https://portal.example.com/assistant-other', bookmarks)?.name, 'Corp Root');
    // Same host/port fallback when only a non-root bookmark path exists
    assert.equal(findMatchingBookmark('https://onlypath.example.com/chat/1', bookmarks)?.name, 'Sub Only');
    // Empty URL bookmark never matches anything
    assert.equal(findMatchingBookmark('https://anything.example.com', [{ name: 'Work Portal (set URL)', url: '' }]), null);
  });

  it('falls back to requestedUrl after SSO redirects', () => {
    assert.equal(
      resolveSiteDisplayLabel({
        profile: genericProfile,
        url: 'https://accounts.google.com/o/oauth2/auth',
        requestedUrl: 'https://perplexity.ai/',
        bookmarks: DEFAULT_BOOKMARKS,
      }),
      'Perplexity',
    );
  });

  it('prefers bookmark name for dedicated profiles and falls back to dedicated displayName when unmatched', () => {
    assert.equal(
      resolveSiteDisplayLabel({
        profile: claudeProfile,
        url: 'https://claude.ai/chat/1',
        bookmarks: [{ name: 'Work Claude', url: 'https://claude.ai' }],
      }),
      'Work Claude',
    );
    assert.equal(
      resolveSiteDisplayLabel({
        profile: claudeProfile,
        url: 'https://claude.ai/chat/1',
        bookmarks: [],
      }),
      'Claude',
    );
    assert.equal(
      resolveSiteDisplayLabel({
        profile: customProfile,
        url: 'https://portal.example.com/app',
        bookmarks: DEFAULT_BOOKMARKS,
      }),
      'Work Portal',
    );
  });

  it('falls back to stripped hostname for unmatched generic sites and keeps fallback when there is no URL', () => {
    assert.equal(extractDisplayHostname('https://www.grok.com/chat'), 'grok.com');
    assert.equal(extractDisplayHostname('about:blank'), '');
    assert.equal(
      resolveSiteDisplayLabel({
        profile: genericProfile,
        url: 'https://www.grok.com/chat',
        bookmarks: DEFAULT_BOOKMARKS,
      }),
      'grok.com',
    );
    assert.equal(
      resolveSiteDisplayLabel({
        profile: genericProfile,
        url: 'https://example.org/app',
        bookmarks: [],
      }),
      'example.org',
    );
    // No URL at all -> keep existing behavior
    assert.equal(
      resolveSiteDisplayLabel({
        profile: genericProfile,
        url: '',
        bookmarks: DEFAULT_BOOKMARKS,
      }),
      'Generic (Auto-Hook)',
    );
    assert.equal(
      resolveSiteDisplayLabel({
        profile: genericProfile,
        url: 'about:blank',
        bookmarks: DEFAULT_BOOKMARKS,
      }),
      'Generic (Auto-Hook)',
    );
  });

  it('respects bookmark display names for dedicated perplexity profile and falls back to profile displayName', () => {
    const profiles = loadProfiles(path.join(REPO_ROOT, 'profiles'));
    const perplexity = profiles.find((p) => p.name === 'perplexity');
    assert.ok(perplexity);

    for (const url of [
      'https://www.perplexity.ai/session/test-123',
      'https://perplexity.ai/session/test-123',
      'https://www.perplexity.ai',
      'https://perplexity.ai',
    ]) {
      assert.equal(
        resolveSiteDisplayLabel({
          profile: perplexity,
          url,
          bookmarks: DEFAULT_BOOKMARKS,
        }),
        'Perplexity',
        url,
      );
    }

    const customBookmarks = [{ name: 'My Perplexity', url: 'https://www.perplexity.ai' }];
    assert.equal(
      resolveSiteDisplayLabel({
        profile: perplexity,
        url: 'https://www.perplexity.ai/session/abc',
        bookmarks: customBookmarks,
      }),
      'My Perplexity',
    );
    assert.equal(
      resolveSiteDisplayLabel({
        profile: perplexity,
        url: 'https://perplexity.ai',
        bookmarks: customBookmarks,
      }),
      'My Perplexity',
    );

    assert.equal(
      resolveSiteDisplayLabel({
        profile: perplexity,
        url: 'https://www.perplexity.ai/session/abc',
        bookmarks: [],
      }),
      'Perplexity',
    );
  });
});

describe('PromptProgressTracker (v0.2.0 streaming progress)', () => {
  it('exposes clean idle snapshot initially and isolates missing sessionIds', () => {
    const tracker = new PromptProgressTracker();
    assert.deepEqual(tracker.getSnapshot(), {
      active: false,
      requestId: 0,
      seq: 0,
      text: '',
      done: true,
      phase: 'idle',
      sessionId: null,
    });
    assert.deepEqual(tracker.getSnapshot('s-missing'), {
      active: false,
      requestId: 0,
      seq: 0,
      text: '',
      done: true,
      phase: 'idle',
      sessionId: 's-missing',
    });
  });

  it('tracks incremental partial updates, cleans markdown, skips empty/unchanged, resets per request, and finishes cleanly', () => {
    const tracker = new PromptProgressTracker();
    const id1 = tracker.begin('s-1', 'sending');
    assert.equal(id1, 1);
    assert.deepEqual(tracker.getSnapshot('s-1'), {
      active: true,
      requestId: 1,
      seq: 0,
      text: '',
      done: false,
      phase: 'sending',
      sessionId: 's-1',
    });

    // Empty / whitespace / noise-only updates are skipped
    assert.equal(tracker.updatePartial(id1, ''), false);
    assert.equal(tracker.updatePartial(id1, '   \nCopy\n  '), false);
    assert.equal(tracker.getSnapshot('s-1').seq, 0);

    // First real partial cleans markdown and increments seq
    assert.equal(tracker.updatePartial(id1, '**Hello** world'), true);
    const snap1 = tracker.getSnapshot('s-1');
    assert.equal(snap1.seq, 1);
    assert.equal(snap1.text, 'Hello world');
    assert.equal(snap1.phase, 'streaming');
    assert.equal(snap1.active, true);
    assert.equal(snap1.done, false);

    // Identical cleaned text does not bump seq
    assert.equal(tracker.updatePartial(id1, 'Hello world'), false);
    assert.equal(tracker.getSnapshot('s-1').seq, 1);

    // Growing text increments seq
    assert.equal(tracker.updatePartial(id1, '**Hello** world, more text!'), true);
    assert.equal(tracker.getSnapshot('s-1').seq, 2);
    assert.equal(tracker.getSnapshot('s-1').text, 'Hello world, more text!');

    // Other session never sees s-1 partial text
    assert.equal(tracker.getSnapshot('s-2').text, '');
    assert.equal(tracker.getSnapshot('s-2').requestId, 0);

    // Finish on success keeps final text and marks done
    tracker.finish(id1, { phase: 'done', finalText: 'Hello world, final.' });
    const done1 = tracker.getSnapshot('s-1');
    assert.equal(done1.active, false);
    assert.equal(done1.done, true);
    assert.equal(done1.phase, 'done');
    assert.equal(done1.text, 'Hello world, final.');

    // Stale partial update after finish is ignored
    assert.equal(tracker.updatePartial(id1, 'stale late chunk'), false);
    assert.equal(tracker.getSnapshot('s-1').text, 'Hello world, final.');

    // Second request resets seq/text with incremented requestId (no leakage!)
    const id2 = tracker.begin('s-1', 'sending');
    assert.equal(id2, 2);
    assert.deepEqual(tracker.getSnapshot('s-1'), {
      active: true,
      requestId: 2,
      seq: 0,
      text: '',
      done: false,
      phase: 'sending',
      sessionId: 's-1',
    });

    // Stale finish from id1 cannot disturb id2
    tracker.finish(id1, { phase: 'error', clearText: true });
    assert.equal(tracker.getSnapshot('s-1').active, true);
    assert.equal(tracker.getSnapshot('s-1').done, false);

    // Finish id2 on error clears partial text
    assert.equal(tracker.updatePartial(id2, 'partial before err'), true);
    tracker.finish(id2, { phase: 'error', clearText: true });
    const err2 = tracker.getSnapshot('s-1');
    assert.equal(err2.active, false);
    assert.equal(err2.done, true);
    assert.equal(err2.phase, 'error');
    assert.equal(err2.text, '');
  });

  it('caps partial text to the last MAX_STREAMING_PARTIAL_CHARS without splitting surrogate pairs', () => {
    const tracker = new PromptProgressTracker();
    const id = tracker.begin('s-long', 'sending');
    const huge = `prefix-${'a'.repeat(MAX_STREAMING_PARTIAL_CHARS + 500)}END`;
    assert.equal(tracker.updatePartial(id, huge), true);
    const snap = tracker.getSnapshot('s-long');
    assert.equal(snap.text.length, MAX_STREAMING_PARTIAL_CHARS);
    assert.ok(snap.text.endsWith('END'));

    // Surrogate pair directly on cut boundary must not leave a lone low surrogate
    const pairStr = `x${'b'.repeat(9)}\u{1F600}${'c'.repeat(5)}`;
    const capped = capPartialTail(pairStr, 7);
    assert.ok(capped.length <= 7);
    const first = capped.charCodeAt(0);
    assert.equal(first >= 0xdc00 && first <= 0xdfff, false, 'must not start with lone low surrogate');
  });
});
