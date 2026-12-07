const DEFAULT_QUESTION_HINTS = [
  "思い浮かぶ場面や出来事",
  "そう思う理由やきっかけ",
  "まだ迷っていることや、言葉にしにくいこと",
];

// Hints are display-only prompts, never additional spoken questions or answers.
export function normalizeQuestionHints(value: unknown): string[] {
  const hints = Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.replace(/\s+/g, " ").trim())
        .filter((item) => item.length > 0 && item.length <= 80)
    : [];
  const unique = [...new Set(hints)].slice(0, 3);
  return unique.length > 0 ? unique : [...DEFAULT_QUESTION_HINTS];
}
