export type Language = "ja" | "en";
export const LANGUAGE_STORAGE_KEY = "acp-display-language";
export function isLanguage(value: unknown): value is Language { return value === "ja" || value === "en"; }
export function languageOrJapanese(value: unknown): Language { return isLanguage(value) ? value : "ja"; }
export const ENGLISH_SPEECH_UNAVAILABLE = "No installed English voice is available in this browser. You can continue using the question on screen. Enable an English voice in your device’s speech settings, then press Play to try again.";

export const VOICEVOX_ENGLISH_UNSUPPORTED = "VOICEVOX supports Japanese speech only. English speech uses the browser’s installed system voices.";
