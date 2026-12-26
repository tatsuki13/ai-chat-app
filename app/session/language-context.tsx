"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LANGUAGE_STORAGE_KEY, languageOrJapanese, type Language } from "../../lib/i18n/language";
import { translateUi } from "../../lib/i18n/dictionary";
const LanguageContext = createContext({ language: "ja" as Language, setLanguage: (_: Language) => {}, t: (text: string) => text, getLanguage: (): Language => "ja" });
export function LanguageProvider({ children }: { children: ReactNode }) {
  // Identical server/first-client state. Browser storage is read only after mount.
  const [language, updateLanguage] = useState<Language>("ja"), [restored, setRestored] = useState(false);
  const current = useRef(language); current.current = language;
  useEffect(() => { try { updateLanguage(languageOrJapanese(localStorage.getItem(LANGUAGE_STORAGE_KEY))); } catch {} setRestored(true); }, []);
  useEffect(() => {
    document.documentElement.lang = language;
    if (restored) try { localStorage.setItem(LANGUAGE_STORAGE_KEY, language); } catch {}
  }, [language, restored]);
  const setLanguage = useCallback((value: Language) => updateLanguage(languageOrJapanese(value)), []);
  const t = useCallback((text: string) => translateUi(text, current.current), []);
  const getLanguage = useCallback(() => current.current, []);
  const value = useMemo(() => ({ language, setLanguage, t, getLanguage }), [language, setLanguage, t, getLanguage]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}
export function useLanguage() { return useContext(LanguageContext); }
export function LanguageSwitcher() {
  const { language, setLanguage, t } = useLanguage();
  return <nav aria-label={t("表示言語")} className="mx-auto flex max-w-[1120px] justify-end gap-1 px-4 py-2 text-sm">
    {([['ja', '日本語'], ['en', 'English']] as const).map(([value, label]) => <button key={value} type="button" lang={value} aria-pressed={language === value} onClick={() => setLanguage(value)} className={`rounded border px-3 py-1 font-bold ${language === value ? 'border-blue-700 bg-blue-700 text-white' : 'border-stone-300 bg-white text-stone-700'}`}>{label}</button>)}
  </nav>;
}
