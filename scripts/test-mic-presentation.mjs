import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

const output = mkdtempSync(join(tmpdir(), "mic-presentation-test-"));
let getMicPresentation;
try {
  execFileSync("node_modules/.bin/tsc", [
    "app/mic/mic-presentation.ts", "--outDir", output,
    "--module", "commonjs", "--target", "ES2020", "--skipLibCheck", "--strict",
  ], { stdio: "inherit" });
  ({ getMicPresentation } = createRequire(import.meta.url)(join(output, "mic-presentation.js")));
} finally {
  rmSync(output, { recursive: true, force: true });
}

const base = {
  micState: "idle", micPhase: "disconnected", micPrepared: false,
  transportConnected: false, permissionDenied: false, hasError: false,
  environmentIssue: false, checkingEnvironment: false, hasSession: false,
  dialogueStarted: false,
};

test("permission and server waiting are distinct from a completed connection", () => {
  const permission = getMicPresentation({ ...base, micState: "requesting" });
  assert.match(permission.title, /許可/);
  assert.equal(permission.actionDisabled, false);
  assert.equal(permission.action, "cancel");
  const waiting = getMicPresentation({ ...base, micPrepared: true });
  assert.match(waiting.title, /PC待ち/);
  assert.equal(waiting.actionLabel, "マイクを停止");
  assert.notEqual(waiting.tone, "ready");
});

test("a stream without transport confirmation is still preparing", () => {
  const state = getMicPresentation({ ...base, micState: "streaming", micPrepared: true, hasSession: true });
  assert.equal(state.tone, "pending");
  assert.doesNotMatch(state.title, /接続完了/);
});

test("connected phones explain the next PC step, then the speaking step", () => {
  const connected = { ...base, micState: "streaming", micPhase: "listening", micPrepared: true, hasSession: true, transportConnected: true };
  const beforeStart = getMicPresentation(connected);
  assert.equal(beforeStart.tone, "ready");
  assert.match(beforeStart.detail, /PC側で「対話を開始」/);
  assert.equal(beforeStart.actionLabel, "マイクを停止");
  assert.match(getMicPresentation({ ...connected, dialogueStarted: true }).detail, /お話しください/);
});

test("AI suppression and reconnection do not falsely say the microphone is listening", () => {
  const connected = { ...base, micState: "streaming", micPrepared: true, transportConnected: true };
  for (const micPhase of ["suppressing", "suppressed", "resuming"]) {
    const state = getMicPresentation({ ...connected, micPhase });
    assert.equal(state.tone, "paused");
    assert.match(state.detail, /自動で再開/);
  }
  const reconnecting = getMicPresentation({ ...connected, micPhase: "reconnecting" });
  assert.equal(reconnecting.tone, "pending");
  assert.match(reconnecting.title, /接続し直/);
});

test("permission denial and connection errors stay visible outside the details", () => {
  assert.match(getMicPresentation({ ...base, permissionDenied: true }).title, /許可が必要/);
  assert.equal(getMicPresentation({ ...base, hasError: true }).tone, "error");
  assert.match(getMicPresentation({ ...base, environmentIssue: true }).title, /接続環境/);
});


test("PC acknowledgement stays pending and can be cancelled", () => {
  const state = getMicPresentation({ ...base, micState: "requesting", connectionStage: "pc", micPrepared: true });
  assert.match(state.title, /PCに接続を知らせ/);
  assert.equal(state.tone, "pending");
  assert.equal(state.action, "cancel");
  assert.equal(state.actionDisabled, false);
});

test("fatal failures offer retry even when local capture is prepared", () => {
  const state = getMicPresentation({ ...base, micPhase: "error", micPrepared: true, hasError: true });
  assert.equal(state.action, "retry");
  assert.equal(state.actionLabel, "接続し直す");
  assert.equal(state.actionDisabled, false);
});

test("stopping cannot start a second capture", () => {
  const state = getMicPresentation({ ...base, micState: "stopping", micPrepared: true });
  assert.equal(state.actionDisabled, true);
  assert.equal(state.tone, "pending");
  assert.match(state.actionLabel, /停止しています/);
});
