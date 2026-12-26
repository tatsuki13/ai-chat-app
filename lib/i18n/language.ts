export type Language = "ja" | "en";
export const LANGUAGE_STORAGE_KEY = "acp-display-language";
export function isLanguage(value: unknown): value is Language { return value === "ja" || value === "en"; }
export function languageOrJapanese(value: unknown): Language { return isLanguage(value) ? value : "ja"; }
