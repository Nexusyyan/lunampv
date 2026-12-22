import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import enMessages from "../locales/en.json";
import zhCnMessages from "../locales/zh-CN.json";
import type { Locale, LocalePreference } from "../types/ipc";

export type MessageKey = keyof typeof enMessages;

const DICTIONARIES: Record<Locale, Record<string, string>> = {
  en: enMessages,
  "zh-CN": zhCnMessages,
};

export function detectSystemLocale(): Locale {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const paramLang = params.get("lang") ?? params.get("locale");
    if (paramLang === "zh-CN" || paramLang === "en") {
      return paramLang;
    }
  }
  if (typeof navigator !== "undefined" && navigator.language) {
    if (navigator.language.toLowerCase().startsWith("zh")) {
      return "zh-CN";
    }
  }
  return "en";
}

export function resolveLocale(preference: LocalePreference): Locale {
  if (preference === "en" || preference === "zh-CN") {
    return preference;
  }
  return detectSystemLocale();
}

export function interpolateMessage(
  template: string,
  vars?: Record<string, string | number>
): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = vars[key];
    return value === undefined ? match : String(value);
  });
}

export function translateKey(
  locale: Locale,
  key: string,
  vars?: Record<string, string | number>,
  extraDict?: Record<string, Record<string, string>>
): string {
  const fromExtra = extraDict?.[locale]?.[key] ?? extraDict?.en?.[key];
  const raw = fromExtra ?? DICTIONARIES[locale]?.[key] ?? DICTIONARIES.en[key] ?? key;
  return interpolateMessage(raw, vars);
}

interface I18nContextValue {
  locale: Locale;
  preference: LocalePreference;
  setPreference: (next: LocalePreference) => void;
  toggleLocale: () => void;
  t: (key: MessageKey | string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

interface I18nProviderProps {
  initialPreference?: LocalePreference;
  onPreferenceChange?: (next: LocalePreference) => void;
  children: ReactNode;
}

export function I18nProvider({
  initialPreference = "auto",
  onPreferenceChange,
  children,
}: I18nProviderProps) {
  const [preference, setPreferenceState] = useState<LocalePreference>(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const paramLang = params.get("lang") ?? params.get("locale");
      if (paramLang === "zh-CN" || paramLang === "en") {
        return paramLang;
      }
    }
    return initialPreference;
  });

  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const paramLang = params.get("lang") ?? params.get("locale");
      if (paramLang === "zh-CN" || paramLang === "en") {
        return;
      }
    }
    setPreferenceState(initialPreference);
  }, [initialPreference]);

  const locale = useMemo(() => resolveLocale(preference), [preference]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setPreference = useCallback(
    (next: LocalePreference) => {
      setPreferenceState(next);
      onPreferenceChange?.(next);
    },
    [onPreferenceChange]
  );

  const toggleLocale = useCallback(() => {
    const next: Locale = locale === "zh-CN" ? "en" : "zh-CN";
    setPreference(next);
  }, [locale, setPreference]);

  const t = useCallback(
    (key: MessageKey | string, vars?: Record<string, string | number>) =>
      translateKey(locale, key, vars),
    [locale]
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, preference, setPreference, toggleLocale, t }),
    [locale, preference, setPreference, toggleLocale, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside I18nProvider");
  }
  return ctx;
}
