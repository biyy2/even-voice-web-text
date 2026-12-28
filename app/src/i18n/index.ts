import de from './de.json' with { type: 'json' };
import en from './en.json' with { type: 'json' };
import es from './es.json' with { type: 'json' };
import fr from './fr.json' with { type: 'json' };
import ja from './ja.json' with { type: 'json' };
import ko from './ko.json' with { type: 'json' };
import pt from './pt.json' with { type: 'json' };
import zh from './zh.json' with { type: 'json' };

export const SUPPORTED_LOCALES = ['en', 'ko', 'ja', 'zh', 'es', 'fr', 'de', 'pt'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
export type TranslationKey = keyof typeof en;
export type TranslationVars = Record<string, string | number>;

export const CATALOGS: Record<Locale, Record<TranslationKey, string>> = {
  en,
  ko,
  ja,
  zh,
  es,
  fr,
  de,
  pt,
};

export interface I18nElementLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  textContent: string | null;
}

export interface I18nRootLike {
  querySelectorAll(selectors: string): ArrayLike<I18nElementLike>;
}

const SUPPORTED_SET = new Set<string>(SUPPORTED_LOCALES);

interface GlobalRuntimeLike {
  navigator?: {
    languages?: readonly string[];
    language?: string;
  };
  document?: {
    documentElement?: {
      lang: string;
    } | null;
  };
  window?: {
    addEventListener?: (type: string, listener: () => void) => void;
  };
}

function getGlobalRuntime(): GlobalRuntimeLike {
  return globalThis as unknown as GlobalRuntimeLike;
}

function hasBrowserDocument(): boolean {
  try {
    return typeof getGlobalRuntime().document !== 'undefined';
  } catch {
    return false;
  }
}

export function normalizeLocale(tag?: string | null): Locale | null {
  if (typeof tag !== 'string') return null;
  const cleaned = tag.trim().toLowerCase().replaceAll('_', '-');
  if (!cleaned) return null;
  const primary = cleaned.split('-')[0] ?? '';
  if (SUPPORTED_SET.has(primary)) {
    return primary as Locale;
  }
  return null;
}

export function resolveLocale(
  languages?: readonly string[] | null,
  fallbackLanguage?: string | null,
): Locale {
  if (languages && languages.length > 0) {
    for (const tag of languages) {
      const normalized = normalizeLocale(tag);
      if (normalized) return normalized;
    }
  }
  const fallback = normalizeLocale(fallbackLanguage);
  return fallback ?? 'en';
}

export function detectLocale(): Locale {
  try {
    const nav = getGlobalRuntime().navigator;
    if (!nav) return 'en';
    const langs = Array.isArray(nav.languages) ? nav.languages : null;
    const lang = typeof nav.language === 'string' ? nav.language : null;
    return resolveLocale(langs, lang);
  } catch {
    return 'en';
  }
}

export function localeToHtmlLang(locale: Locale): string {
  return locale === 'zh' ? 'zh-Hans' : locale;
}

let currentLocale: Locale = hasBrowserDocument() ? detectLocale() : 'en';
let languageChangeBound = false;
const localeListeners = new Set<(locale: Locale) => void>();

function syncDocumentLang(locale: Locale): void {
  try {
    const docEl = getGlobalRuntime().document?.documentElement;
    if (docEl) {
      docEl.lang = localeToHtmlLang(locale);
    }
  } catch {
    // ignore environments without writable documentElement
  }
}

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(locale: Locale): Locale {
  const prev = currentLocale;
  currentLocale = locale;
  syncDocumentLang(locale);
  if (prev !== locale) {
    for (const listener of localeListeners) {
      listener(locale);
    }
  }
  return currentLocale;
}

export function onLocaleChange(listener: (locale: Locale) => void): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function initI18n(): Locale {
  const detected = detectLocale();
  setLocale(detected);
  if (!languageChangeBound) {
    try {
      const win = getGlobalRuntime().window;
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('languagechange', () => {
          setLocale(detectLocale());
        });
        languageChangeBound = true;
      }
    } catch {
      // ignore environments without window.addEventListener
    }
  }
  return currentLocale;
}

export function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

export function isTranslationKey(key: string): key is TranslationKey {
  return Object.prototype.hasOwnProperty.call(en, key);
}

export function t(key: TranslationKey, vars?: TranslationVars, locale?: Locale): string {
  const targetLocale = locale ?? currentLocale;
  const catalog = CATALOGS[targetLocale];
  const raw =
    catalog && Object.prototype.hasOwnProperty.call(catalog, key) && typeof catalog[key] === 'string' && catalog[key].length > 0
      ? catalog[key]
      : en[key] ?? key;
  return interpolate(raw, vars);
}

export function applyI18nToDom(root: I18nRootLike): void {
  const textNodes = root.querySelectorAll('[data-i18n]');
  for (let i = 0; i < textNodes.length; i += 1) {
    const el = textNodes[i]!;
    const key = el.getAttribute('data-i18n');
    if (key && isTranslationKey(key)) {
      el.textContent = t(key);
    }
  }

  const attrBindings: ReadonlyArray<readonly [string, string]> = [
    ['data-i18n-placeholder', 'placeholder'],
    ['data-i18n-aria', 'aria-label'],
    ['data-i18n-alt', 'alt'],
    ['data-i18n-title', 'title'],
  ];

  for (const [dataAttr, targetAttr] of attrBindings) {
    const nodes = root.querySelectorAll(`[${dataAttr}]`);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i]!;
      const key = el.getAttribute(dataAttr);
      if (key && isTranslationKey(key)) {
        el.setAttribute(targetAttr, t(key));
      }
    }
  }
}
