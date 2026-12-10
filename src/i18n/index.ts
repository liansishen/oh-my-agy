import { EN_MESSAGES, type TranslationKey, type TranslationMessages } from './locales/en.ts';
import { ZH_CN_MESSAGES } from './locales/zh-CN.ts';

export const SUPPORTED_LOCALES = ['en', 'zh-CN'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const LOCALE_PREFERENCES = ['auto', ...SUPPORTED_LOCALES] as const;
export type LocalePreference = (typeof LOCALE_PREFERENCES)[number];

export type { TranslationKey, TranslationMessages };

const CATALOGS: Readonly<Record<SupportedLocale, TranslationMessages>> = {
  en: EN_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
};

/**
 * Normalizes a POSIX/BCP-47 locale tag (such as `zh_CN.UTF-8`, `zh-Hans`, `en_US`)
 * to a supported {@link SupportedLocale}, or returns `null` when unrecognized.
 */
export function normalizeLocaleTag(raw?: string | null): SupportedLocale | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().split('.')[0]?.split('@')[0]?.replace(/_/g, '-').toLowerCase() ?? '';
  if (!cleaned || cleaned === 'c' || cleaned === 'posix') return null;
  if (cleaned === 'zh' || cleaned.startsWith('zh-cn') || cleaned.startsWith('zh-sg') || cleaned.startsWith('zh-hans')) {
    return 'zh-CN';
  }
  if (cleaned === 'en' || cleaned.startsWith('en-')) {
    return 'en';
  }
  return null;
}

/**
 * Normalizes a user config locale preference (`auto | en | zh-CN`).
 */
export function normalizeLocalePreference(raw?: unknown): LocalePreference {
  if (typeof raw !== 'string') return 'auto';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return 'auto';
  return normalizeLocaleTag(trimmed) ?? 'auto';
}

/**
 * Detects the preferred supported locale from standard POSIX environment variables
 * (`LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE`) or `Intl` fallback.
 */
export function detectSystemLocale(
  env?: Readonly<Record<string, string | undefined>>,
): SupportedLocale | null {
  if (env) {
    for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE'] as const) {
      const raw = env[key];
      if (!raw) continue;
      for (const candidate of raw.split(':')) {
        const matched = normalizeLocaleTag(candidate);
        if (matched) return matched;
      }
    }
  }
  return null;
}

export interface ResolveLocaleOptions {
  readonly preference?: LocalePreference;
  readonly ternLocale?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Resolves the active display locale according to priority:
 * 1. Explicit user preference (`en` / `zh-CN`)
 * 2. Active Tern host locale (`hello.locale` / `locale` event)
 * 3. System environment locale (`LC_ALL` / `LC_MESSAGES` / `LANG`) when `env` is provided
 * 4. Default `'en'`
 */
export function resolveLocale(options: ResolveLocaleOptions = {}): SupportedLocale {
  const pref = options.preference ?? 'auto';
  if (pref !== 'auto') {
    return pref;
  }
  const fromTern = normalizeLocaleTag(options.ternLocale);
  if (fromTern) {
    return fromTern;
  }
  const fromEnv = detectSystemLocale(options.env);
  if (fromEnv) {
    return fromEnv;
  }
  return 'en';
}

export function formatMessage(
  locale: SupportedLocale,
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const catalog = CATALOGS[locale] ?? EN_MESSAGES;
  const template = catalog[key] ?? EN_MESSAGES[key];
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (full, name: string) => {
    if (name in params) {
      return String(params[name]);
    }
    return full;
  });
}

export type TranslatorFn = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

export function createTranslator(locale: SupportedLocale): TranslatorFn {
  return (key, params) => formatMessage(locale, key, params);
}
