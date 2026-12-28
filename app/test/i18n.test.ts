import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  applyI18nToDom,
  CATALOGS,
  getLocale,
  interpolate,
  localeToHtmlLang,
  normalizeLocale,
  resolveLocale,
  setLocale,
  SUPPORTED_LOCALES,
  t,
  type I18nElementLike,
  type I18nRootLike,
  type Locale,
  type TranslationKey,
} from '../src/i18n/index.js';
import {
  applyStatusEvent,
  buildHudAnswerPages,
  createHudHistoryState,
  createInitialReplyState,
  expandHudHistorySelection,
  formatHudHeader,
  getHudMenuItems,
  getHudOsMenuItems,
  HUD_MENU_IDS,
  HUD_OS_MENU_ITEM_MAX_UTF8_BYTES,
  renderHudHistoryList,
  stringDisplayWidth,
} from '../src/shared.js';

function extractPlaceholders(text: string): string[] {
  const matches = text.match(/\{([A-Za-z0-9_]+)\}/g) ?? [];
  return [...new Set(matches)].sort();
}

function containsEmoji(text: string): boolean {
  return /\p{Extended_Pictographic}/u.test(text);
}

afterEach(() => {
  setLocale('en');
});

describe('i18n catalogs integrity', () => {
  const enCatalog = CATALOGS.en;
  const enKeys = Object.keys(enCatalog).sort() as TranslationKey[];

  it('keeps all 8 locales aligned with en.json (265 keys, no empty values, matching placeholders)', () => {
    assert.equal(SUPPORTED_LOCALES.length, 8);
    assert.equal(enKeys.length, 265);
    assert.equal('settings.language.label' in enCatalog, false);
    assert.equal('settings.language.auto' in enCatalog, false);
    assert.equal('action.refreshPreview' in enCatalog, false);
    assert.equal('hud.menu.toggleConcise' in enCatalog, false);

    const pickerKeys: TranslationKey[] = [
      'picker.pickAnswer',
      'picker.pickInput',
      'picker.bannerAnswer',
      'picker.bannerInput',
      'picker.picking',
      'picker.previewLabel',
      'picker.selectorLabel',
      'picker.matchCount',
      'picker.save',
      'picker.saving',
      'picker.retry',
      'picker.savedToast',
      'picker.targetAnswer',
      'picker.targetInput',
      'picker.pickFailed',
      'picker.saveFailed',
      'picker.emptyPreview',
    ];
    for (const key of pickerKeys) {
      assert.equal(key in enCatalog, true, `Missing picker key in en.json: ${key}`);
    }

    const historyScopeKeys: TranslationKey[] = [
      'settings.historyScope.label',
      'settings.historyScope.all',
      'settings.historyScope.site',
      'history.scopeTitleAll',
      'history.scopeTitleSite',
    ];
    for (const key of historyScopeKeys) {
      assert.equal(key in enCatalog, true, `Missing historyScope key in en.json: ${key}`);
    }

    const multilineHudKeys: TranslationKey[] = [
      'hud.error.micOpenFailed',
      'hud.error.generic',
      'hud.error.newChatFailed',
      'hud.error.historyFailed',
      'hud.sites.switchFailed',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = CATALOGS[locale];
      const keys = Object.keys(catalog).sort();
      assert.deepEqual(keys, enKeys, `Key mismatch in locale ${locale}`);

      for (const key of enKeys) {
        const val = catalog[key];
        assert.equal(typeof val, 'string', `${locale}:${key} must be a string`);
        assert.ok(val.trim().length > 0, `${locale}:${key} must not be empty`);
        assert.deepEqual(
          extractPlaceholders(val),
          extractPlaceholders(enCatalog[key]),
          `Placeholder mismatch in ${locale}:${key}`,
        );
        if (key.startsWith('hud.')) {
          assert.equal(containsEmoji(val), false, `HUD key ${locale}:${key} must not contain emoji`);
        }
      }

      for (const key of multilineHudKeys) {
        assert.ok(catalog[key].includes('\n'), `Expected newline preserved in ${locale}:${key}`);
      }
    }
  });
});

describe('i18n locale resolution and helpers', () => {
  it('normalizes BCP-47 tags and resolves preference lists with English fallback', () => {
    assert.equal(normalizeLocale('ko-KR'), 'ko');
    assert.equal(normalizeLocale('ko_KR'), 'ko');
    assert.equal(normalizeLocale('ja-JP'), 'ja');
    assert.equal(normalizeLocale('zh-CN'), 'zh');
    assert.equal(normalizeLocale('zh-SG'), 'zh');
    assert.equal(normalizeLocale('zh-Hans'), 'zh');
    assert.equal(normalizeLocale('zh'), 'zh');
    assert.equal(normalizeLocale('es-ES'), 'es');
    assert.equal(normalizeLocale('es-MX'), 'es');
    assert.equal(normalizeLocale('fr-FR'), 'fr');
    assert.equal(normalizeLocale('de-DE'), 'de');
    assert.equal(normalizeLocale('pt-BR'), 'pt');
    assert.equal(normalizeLocale('pt-PT'), 'pt');
    assert.equal(normalizeLocale('en-US'), 'en');
    assert.equal(normalizeLocale('en-GB'), 'en');

    assert.equal(normalizeLocale('it'), null);
    assert.equal(normalizeLocale('vi-VN'), null);
    assert.equal(normalizeLocale('ar-SA'), null);
    assert.equal(normalizeLocale(''), null);
    assert.equal(normalizeLocale(undefined), null);
    assert.equal(normalizeLocale(null), null);

    assert.equal(resolveLocale(['it-IT', 'ja-JP', 'ko-KR'], 'en-US'), 'ja');
    assert.equal(resolveLocale(['vi', 'ar'], 'pt-BR'), 'pt');
    assert.equal(resolveLocale(['it-IT', 'vi-VN'], 'ar'), 'en');
    assert.equal(resolveLocale([], ''), 'en');
    assert.equal(resolveLocale(null, null), 'en');
  });

  it('maps html lang correctly for Chinese and other locales', () => {
    assert.equal(localeToHtmlLang('zh'), 'zh-Hans');
    assert.equal(localeToHtmlLang('ko'), 'ko');
    assert.equal(localeToHtmlLang('en'), 'en');
    assert.equal(localeToHtmlLang('ja'), 'ja');
  });

  it('interpolates in a single pass so literal braces and $ patterns are preserved', () => {
    assert.equal(
      interpolate('Q: {text} / {name}', { text: '{name} $& $1 $$', name: 'USER' }),
      'Q: {name} $& $1 $$ / USER',
    );
    assert.equal(interpolate('Hello {missing}', { other: 'x' }), 'Hello {missing}');
  });

  it('falls back to English if a locale entry is missing or empty', () => {
    const original = CATALOGS.ko['app.title'];
    try {
      CATALOGS.ko['app.title'] = '';
      assert.equal(t('app.title', undefined, 'ko'), CATALOGS.en['app.title']);
    } finally {
      CATALOGS.ko['app.title'] = original;
    }
  });

  it('updates DOM attributes via applyI18nToDom', () => {
    const createEl = (attrs: Record<string, string>): I18nElementLike & { attrs: Record<string, string> } => ({
      attrs: { ...attrs },
      textContent: '',
      getAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
      },
      setAttribute(name: string, value: string) {
        this.attrs[name] = value;
      },
    });

    const textEl = createEl({ 'data-i18n': 'action.refresh' });
    const placeholderEl = createEl({ 'data-i18n-placeholder': 'prompt.inputPlaceholder' });
    const ariaEl = createEl({ 'data-i18n-aria': 'action.copy' });
    const altEl = createEl({ 'data-i18n-alt': 'status.previewAlt' });
    const titleEl = createEl({ 'data-i18n-title': 'bookmarks.deleteTitle' });

    const bySelector: Record<string, I18nElementLike[]> = {
      '[data-i18n]': [textEl],
      '[data-i18n-placeholder]': [placeholderEl],
      '[data-i18n-aria]': [ariaEl],
      '[data-i18n-alt]': [altEl],
      '[data-i18n-title]': [titleEl],
    };
    const fakeRoot: I18nRootLike = {
      querySelectorAll: (sel: string) => bySelector[sel] ?? [],
    };

    setLocale('ko');
    assert.equal(getLocale(), 'ko');
    applyI18nToDom(fakeRoot);

    assert.equal(textEl.textContent, CATALOGS.ko['action.refresh']);
    assert.equal(placeholderEl.attrs.placeholder, CATALOGS.ko['prompt.inputPlaceholder']);
    assert.equal(ariaEl.attrs['aria-label'], CATALOGS.ko['action.copy']);
    assert.equal(altEl.attrs.alt, CATALOGS.ko['status.previewAlt']);
    assert.equal(titleEl.attrs.title, CATALOGS.ko['bookmarks.deleteTitle']);
  });
});

describe('G2 HUD localization and non-translatable preservation', () => {
  it('renders HUD header, menu, answer pages, and history in ko and ja without translating dynamic text', () => {
    const question = 'How do I deploy {prod} with $& safely?';
    const answer = 'Keep ChatGPT output verbatim with $1 and {braces}.';
    const items = [
      {
        id: 'h1',
        ts: '2026-12-28T05:00:00.000Z',
        profile: 'chatgpt',
        prompt: question,
        answer,
        pages: [],
        sources: 3,
      },
    ];

    for (const locale of ['ko', 'ja'] as const) {
      setLocale(locale);

      const header = formatHudHeader({
        site: 'ChatGPT',
        connected: true,
        mode: 'concise',
        state: 'idle',
      });
      assert.ok(header.startsWith('ChatGPT | '));
      assert.ok(header.includes(CATALOGS[locale]['hud.header.mode.concise']));
      assert.ok(header.includes(CATALOGS[locale]['hud.header.state.ready']));
      assert.ok(stringDisplayWidth(header) <= 48);

      const menu = getHudMenuItems();
      assert.equal(menu.length, 3);
      assert.deepEqual(
        menu.map((m) => m.itemID),
        [HUD_MENU_IDS.NEW_CHAT, HUD_MENU_IDS.RECENT_HISTORY, HUD_MENU_IDS.SWITCH_SITE],
      );
      assert.equal(menu[0]!.itemName, CATALOGS[locale]['hud.menu.newChat']);
      assert.equal(menu[1]!.itemName, CATALOGS[locale]['history.scopeTitleAll']);
      assert.equal(menu[2]!.itemName, CATALOGS[locale]['hud.menu.switchSite']);

      const pages = buildHudAnswerPages({ header, question, answer, sources: 3 });
      const normalizedPage0 = pages[0]!.replace(/\s+/g, ' ');
      assert.ok(normalizedPage0.includes(question));
      assert.ok(normalizedPage0.includes(answer));
      assert.ok(pages[0]!.includes(t('hud.page.footerWithSources', { current: 1, total: pages.length, count: 3 })));

      const listState = createHudHistoryState(items, 10);
      const listScreen = renderHudHistoryList(listState);
      assert.ok(listScreen.includes(t('hud.history.listHeader', { index: 1, total: 1 })));
      assert.ok(listScreen.includes(t('hud.history.listFooter', { start: 1, end: 1, total: 1 })));
      assert.ok(!listScreen.includes('ChatGPT output verbatim'));

      const detailState = expandHudHistorySelection(listState);
      const normalizedDetail0 = detailState.detailPages[0]!.replace(/\s+/g, ' ');
      assert.ok(detailState.detailPages[0]!.includes(t('hud.history.detailHeader', { index: 1, total: 1 })));
      assert.ok(normalizedDetail0.includes(question));
      assert.ok(normalizedDetail0.includes(answer));
    }
  });

  it('preserves internal bridge SSE idle message comparisons when locale is non-English', () => {
    setLocale('ko');
    const base = createInitialReplyState();

    const newChatEv = applyStatusEvent(base, {
      phase: 'idle',
      message: 'Started new chat',
      ts: 't1',
    });
    assert.equal(newChatEv.shouldClearForNewChat, true);

    const progressState = {
      ...base,
      status: 'progress' as const,
      origin: 'sse' as const,
    };
    const noSpeechEv = applyStatusEvent(progressState, {
      phase: 'idle',
      message: 'No speech detected',
      ts: 't2',
    });
    assert.equal(noSpeechEv.state.status, 'empty');
    assert.equal(noSpeechEv.state.statusDetail, CATALOGS.ko['reply.detail.noSpeechDetected']);
  });
});

describe('G2 HUD column width budgets across all 8 locales', () => {
  it('keeps all hud.* keys within strict display-column limits, menu items <= 32 UTF-8 bytes, and ChatGPT/Gemini untruncated', () => {
    const budgetChecks: Array<[TranslationKey, Record<string, string | number>, number]> = [
      ['hud.header.defaultSite', {}, 7],
      ['hud.header.mode.concise', {}, 7],
      ['hud.header.mode.full', {}, 7],
      ['hud.header.state.ready', {}, 22],
      ['hud.header.state.readyTimed', { duration: '0.8s' }, 26],
      ['hud.header.state.notPaired', {}, 22],
      ['hud.header.state.recording', {}, 22],
      ['hud.header.state.transcribing', {}, 22],
      ['hud.header.state.thinking', {}, 22],
      ['hud.header.state.thinkingTimed', { duration: '0.8s' }, 24],
      ['hud.menu.newChat', {}, 16],
      ['hud.menu.recentHistory', {}, 16],
      ['hud.menu.switchSite', {}, 16],
      ['hud.menu.header', {}, 42],
      ['hud.menu.footer', { index: 3, total: 3 }, 42],
      ['hud.sites.header', { index: 10, total: 10 }, 42],
      ['hud.sites.footer', { start: 1, end: 6, total: 10 }, 42],
      ['hud.sites.empty', {}, 42],
      ['hud.sites.switching', {}, 42],
      ['hud.history.listHeader', { index: 50, total: 50 }, 42],
      ['hud.history.listFooter', { start: 45, end: 50, total: 50 }, 42],
      ['hud.history.detailHeader', { index: 50, total: 50 }, 42],
      ['hud.history.empty', {}, 42],
      ['hud.history.emptyQuestion', {}, 28],
      ['hud.qa.questionLine', { text: '' }, 6],
      ['hud.qa.answerLine', { text: '' }, 6],
      ['hud.reply.noText', {}, 42],
      ['hud.page.footerWithSources', { current: 10, total: 10, count: 99 }, 42],
      ['hud.auth.requiredOnPhone', {}, 42],
      ['hud.status.startingNewChat', {}, 42],
      ['hud.error.pairFirst', {}, 42],
    ];

    const line1Checks: Array<[TranslationKey, number]> = [
      ['hud.error.generic', 42],
      ['hud.error.newChatFailed', 42],
      ['hud.error.historyFailed', 42],
      ['hud.sites.switchFailed', 42],
    ];

    for (const locale of SUPPORTED_LOCALES as readonly Locale[]) {
      for (const item of getHudMenuItems(locale)) {
        const bytes = Buffer.byteLength(item.itemName, 'utf8');
        assert.ok(bytes <= HUD_OS_MENU_ITEM_MAX_UTF8_BYTES, `${locale} menu item "${item.itemName}" exceeded 32 UTF-8 bytes (${bytes})`);
      }
      for (const siteLabel of ['Claude', 'Perplexity', 'VeryLongSiteNameWithUnicode가나다']) {
        for (const item of getHudOsMenuItems(locale, {
          historyScope: 'site',
          siteLabel,
          siteUrl: 'https://example.com',
        })) {
          const bytes = Buffer.byteLength(item.itemName, 'utf8');
          assert.ok(
            bytes <= HUD_OS_MENU_ITEM_MAX_UTF8_BYTES,
            `${locale} OS menu item (${siteLabel}) "${item.itemName}" exceeded 32 UTF-8 bytes (${bytes})`,
          );
        }
      }
      for (const [key, vars, maxCols] of budgetChecks) {
        const rendered = t(key, vars, locale);
        assert.ok(
          stringDisplayWidth(rendered) <= maxCols,
          `${locale}:${key} exceeded ${maxCols} cols (${stringDisplayWidth(rendered)}): "${rendered}"`,
        );
      }

      const micLines = t('hud.error.micOpenFailed', undefined, locale).split('\n');
      assert.equal(micLines.length, 2, `${locale}:hud.error.micOpenFailed must have 2 lines`);
      for (const line of micLines) {
        assert.ok(
          stringDisplayWidth(line) <= 42,
          `${locale}:hud.error.micOpenFailed line exceeded 42 cols: "${line}"`,
        );
      }

      for (const [key, maxCols] of line1Checks) {
        const line1 = t(key, { message: 'x' }, locale).split('\n')[0]!;
        assert.ok(
          stringDisplayWidth(line1) <= maxCols,
          `${locale}:${key} line 1 exceeded ${maxCols} cols: "${line1}"`,
        );
      }

      for (const site of ['ChatGPT', 'Gemini'] as const) {
        for (const mode of ['concise', 'detailed'] as const) {
          for (const state of ['idle', 'recording', 'transcribing', 'thinking'] as const) {
            for (const connected of [true, false]) {
              const header = formatHudHeader({ site, connected, mode, state, maxCols: 48, locale });
              assert.ok(!header.includes('\n'));
              assert.ok(
                stringDisplayWidth(header) <= 48,
                `${locale} header > 48 cols (${stringDisplayWidth(header)}): "${header}"`,
              );
              assert.ok(
                header.startsWith(`${site} | `),
                `${locale} truncated site "${site}" in header: "${header}"`,
              );
            }
          }
          const readyTimed = formatHudHeader({
            site,
            connected: true,
            mode,
            state: 'idle',
            showSttTime: true,
            lastSttDurationMs: 800,
            maxCols: 48,
            locale,
          });
          assert.ok(stringDisplayWidth(readyTimed) <= 48, `${locale} readyTimed > 48 cols: "${readyTimed}"`);
          assert.ok(
            readyTimed.startsWith(`${site} | `),
            `${locale} truncated site "${site}" in readyTimed: "${readyTimed}"`,
          );
          assert.ok(readyTimed.includes('STT: 0.8s'), `${locale} readyTimed missing "STT: 0.8s": "${readyTimed}"`);

          const thinkingTimed = formatHudHeader({
            site,
            connected: true,
            mode,
            state: 'thinking',
            showSttTime: true,
            lastSttDurationMs: 800,
            maxCols: 48,
            locale,
          });
          assert.ok(stringDisplayWidth(thinkingTimed) <= 48, `${locale} thinkingTimed > 48 cols: "${thinkingTimed}"`);
          assert.ok(
            thinkingTimed.startsWith(`${site} | `),
            `${locale} truncated site "${site}" in thinkingTimed: "${thinkingTimed}"`,
          );
          assert.ok(
            thinkingTimed.includes('STT: 0.8s'),
            `${locale} thinkingTimed missing "STT: 0.8s": "${thinkingTimed}"`,
          );
        }
      }

      const webStt = t('status.sttTiming', { duration: '1.8s', provider: 'Whisper' }, locale);
      assert.ok(webStt.includes('STT: 1.8s'), `${locale} status.sttTiming missing "STT: 1.8s": "${webStt}"`);
    }
  });
});
