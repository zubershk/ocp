import { ReactNode, useCallback, useEffect, useState } from 'react';
import { LanguageContext } from './LanguageContext';
import { DEFAULT_LANGUAGE, LANGUAGE_STORAGE_KEY, LANGUAGES, type SupportedLanguage } from './languageTypes';

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<SupportedLanguage>(() => {
    try {
      const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY) as SupportedLanguage | null;
      if (saved && LANGUAGES.some((l) => l.code === saved)) {
        return saved;
      }
      return DEFAULT_LANGUAGE;
    } catch {
      return DEFAULT_LANGUAGE;
    }
  });

  const [translations, setTranslations] = useState<Record<string, string> | undefined>(undefined);
  const isLoading = translations === undefined;

  const setLanguage = useCallback((lang: SupportedLanguage) => {
    setLanguageState(lang);
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, lang);
    } catch {
      // storage may be blocked
    }
  }, []);

  useEffect(() => {
    import(`../../locales/${language}/index.ts`)
      .then((mod) => {
        setTranslations(mod.default || mod);
      })
      .catch((err) => {
        console.error('Failed to load translations:', err);
        setTranslations({});
      });
  }, [language]);

  const t = useCallback(
    (key: string, params?: Record<string, string | number>): string => {
      // Locale files are nested objects; resolve dot-paths ('pos.orderConfirmed').
      // Unknown keys fall back to the key itself (also lets server-provided
      // labels pass through unchanged when they are not keys).
      const node = key
        .split('.')
        .reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), translations);
      let text = typeof node === 'string' && node ? node : key;

      if (params) {
        Object.entries(params).forEach(([k, v]) => {
          text = text.replace(new RegExp(`{{${k}}}`, 'g'), String(v));
        });
      }

      return text;
    },
    [translations],
  );

  return (
    <LanguageContext.Provider value={{ language, setLanguage, t, isLoading }}>
      {children}
    </LanguageContext.Provider>
  );
}