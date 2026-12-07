import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

const output = mkdtempSync(join(tmpdir(), "question-hints-test-"));
let normalizeQuestionHints;
try {
  execFileSync("node_modules/.bin/tsc", [
    "lib/question-hints.ts", "--outDir", output,
    "--module", "commonjs", "--target", "ES2020", "--skipLibCheck", "--strict",
  ], { stdio: "inherit" });
  ({ normalizeQuestionHints } = createRequire(import.meta.url)(join(output, "question-hints.js")));
} finally {
  rmSync(output, { recursive: true, force: true });
}

test("keeps question-specific hints and rejects non-text model output", () => {
  assert.deepEqual(normalizeQuestionHints([
    { text: "架空の希望" }, null, 42,
    "  相談したいと思う\n  場面  ", "相談したいと思う 場面", "その人を思い浮かべたきっかけ",
  ]), ["相談したいと思う 場面", "その人を思い浮かべたきっかけ"]);
});

test("caps hints and excludes long paragraphs without cutting off their meaning", () => {
  assert.deepEqual(normalizeQuestionHints([
    "あ".repeat(81), "場面", "きっかけ", "大切なこと", "追加の項目",
  ]), ["場面", "きっかけ", "大切なこと"]);
});

test("legacy responses and malformed hints still provide neutral memory cues", () => {
  for (const value of [undefined, null, "答えの例", {}, [], [" ", 1]]) {
    const hints = normalizeQuestionHints(value);
    assert.equal(hints.length, 3);
    assert.ok(hints.every((hint) => typeof hint === "string" && hint.length <= 80));
    assert.ok(hints.some((hint) => hint.includes("迷っている")));
  }
});

test("fallback hints cannot be changed by a previous response", () => {
  const first = normalizeQuestionHints(undefined);
  first[0] = "変更した内容";
  assert.notEqual(normalizeQuestionHints(undefined)[0], first[0]);
});
