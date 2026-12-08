import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import ts from "typescript";

// Run the actual component callbacks with controlled timers, network and audio.
function functionsFrom(path, names) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const functions = new Map();
  function walk(node) {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) functions.set(node.name.text, node.getText(source));
    ts.forEachChild(node, walk);
  }
  walk(source);
  assert.equal(functions.size, names.length);
  return ts.transpileModule([...functions.values()].join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
const clientCode = functionsFrom("app/mic/remote-mic-client.tsx", [
  "releaseCaptureAfterAiSpeech", "setCaptureGain", "clearAiSpeechReleaseTimer",
]);
const event = { sessionId: "session-1", playbackId: "A", revision: 2 };
const ended = () => ({ state: { active: false, playbackId: "A", revision: 2 } });
const tick = () => new Promise(resolve => setImmediate(resolve));

function microphone(fetchState = async () => ended()) {
  const timers = new Map(), gains = [], notifications = [];
  let nextTimer = 0;
  const context = { state: "running", currentTime: 0 };
  const c = {
    console: { warn() {} }, Date,
    window: {
      setTimeout(fn, delay) { timers.set(++nextTimer, { fn, delay }); return nextTimer; },
      clearTimeout(id) { timers.delete(id); },
    },
    AI_SPEECH_STATE_POLL_MS: 1000,
    connectionGenerationRef: { current: 1 },
    activeAiSpeechPlaybackIdRef: { current: "A" }, latestAiSpeechRevisionRef: { current: 2 },
    remoteMicRef: { current: { sessionId: "session-1", role: "elder" } },
    micStateRef: { current: "streaming" }, micPhaseRef: { current: "suppressed" },
    captureBlockedRef: { current: true }, manuallyStoppedRef: { current: false },
    fullyStoppedRef: { current: false }, sessionEndedRef: { current: false },
    fixedRoleRef: { current: "elder" }, aiSpeechReleaseTimerRef: { current: null },
    audioContextRef: { current: context }, captureGainNodeRef: { current: { gain: { setValueAtTime(value) { gains.push(value); } } } },
    localCaptureRef: { current: { setPaused() {} } }, transcriptDrainRef: { current: null },
    recordingActiveRef: { current: true }, startInFlightRef: { current: false },
    setMicPhaseValue(value) { c.micPhaseRef.current = value; }, setAiSpeechLabel() {}, setServerLabel() {}, setError() {}, setConnectionLabel() {},
    fetchAiSpeechState: fetchState,
    async updateFixedMicState(state) { notifications.push(state); },
  };
  vm.createContext(c); vm.runInContext(clientCode, c);
  return { c, context, timers, gains, notifications,
    start: () => c.releaseCaptureAfterAiSpeech(event),
    async fire() {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id); timer.fn(); await tick();
    },
  };
}

test("a failed resume check stays muted, retries and recovers without a new speech revision", async () => {
  let calls = 0;
  const m = microphone(async () => { if (++calls === 1) throw new Error("offline"); return ended(); });
  m.start(); await m.fire();
  assert.equal(m.c.captureBlockedRef.current, true);
  assert.deepEqual(m.gains, []);
  assert.equal(m.timers.size, 1);
  assert.equal([...m.timers.values()][0].delay, 1000);
  await m.fire();
  assert.equal(m.c.captureBlockedRef.current, false);
  assert.deepEqual(m.gains, [1]);
  assert.equal(m.notifications.at(-1).muted, false);
});

test("an unavailable state is retried without opening capture", async () => {
  const m = microphone(async () => ({ state: null }));
  m.start(); await m.fire();
  assert.equal(m.timers.size, 1);
  assert.deepEqual(m.gains, []);
});

for (const change of ["new playback", "same playback newer revision", "stop", "session switch", "reconnect"]) {
  test(`a pending resume cannot override ${change}`, async () => {
    let resolve;
    const m = microphone(() => new Promise(done => { resolve = done; }));
    m.start(); await m.fire();
    if (change === "new playback") { m.c.latestAiSpeechRevisionRef.current = 3; m.c.activeAiSpeechPlaybackIdRef.current = "B"; }
    if (change === "same playback newer revision") m.c.latestAiSpeechRevisionRef.current = 3;
    if (change === "stop") m.c.manuallyStoppedRef.current = true;
    if (change === "session switch") m.c.remoteMicRef.current.sessionId = "session-2";
    if (change === "reconnect") m.c.connectionGenerationRef.current++;
    resolve(ended()); await tick();
    assert.deepEqual(m.gains, []);
    assert.equal(m.c.captureBlockedRef.current, true);
    assert.equal(m.notifications.length, 0);
  });
}

test("a retry scheduled before manual stop cannot restart capture", async () => {
  const m = microphone(async () => { throw new Error("offline"); });
  m.start(); await m.fire(); m.c.manuallyStoppedRef.current = true; await m.fire();
  assert.equal(m.timers.size, 0);
  assert.deepEqual(m.gains, []);
});

test("a newer playback while AudioContext resumes keeps the gain closed", async () => {
  let resume;
  const m = microphone();
  m.context.state = "suspended";
  m.context.resume = () => new Promise(done => { resume = done; });
  m.start(); await m.fire();
  m.c.latestAiSpeechRevisionRef.current = 3;
  m.c.activeAiSpeechPlaybackIdRef.current = "B";
  m.context.state = "running"; resume(); await tick();
  assert.deepEqual(m.gains, []);
  assert.equal(m.c.captureBlockedRef.current, true);
  assert.equal(m.c.activeAiSpeechPlaybackIdRef.current, "B");
});

test("normal resume keeps an active transcript drain paused", async () => {
  const m = microphone();
  m.c.transcriptDrainRef.current = { sessionId: "session-1" };
  m.start(); await m.fire();
  assert.deepEqual(m.gains, [0]);
  assert.equal(m.c.captureBlockedRef.current, false);
});

const transcriptCode = functionsFrom("app/api/remote-mic/realtime/transcript/route.ts", [
  "evaluateFinalTranscript", "findRecentCrosstalkUtterance", "isLikelySameTranscript", "normalizeTranscriptForCrosstalk", "parseDate",
]);
function transcriptDecision(candidate) {
  const c = {
    Date, CROSSTALK_MIN_NORMALIZED_LENGTH: 8, CROSSTALK_SUPPRESSION_WINDOW_MS: 4000,
    getAiSpeechState: async () => null, getAiSpeechOverlapReason: () => null,
    prisma: { sessionUtterance: { findMany: async () => [{ id: "elder-answer", text: candidate, createdAt: new Date(), finalizedAt: new Date() }] } },
  };
  vm.createContext(c); vm.runInContext(transcriptCode, c);
  return text => c.evaluateFinalTranscript({ sessionId: "session-1", role: "caregiver", text, endedAt: new Date().toISOString() });
}

test("a second speaker's added refusal is saved in either arrival order", async () => {
  const short = "延命治療は希望します";
  const clarification = "延命治療は希望しますが、人工呼吸器だけは希望しません";
  assert.equal(await transcriptDecision(short)(clarification), null);
  assert.equal(await transcriptDecision(clarification)(short), null);
});

test("identical crosstalk is still suppressed after punctuation normalization", async () => {
  const decision = await transcriptDecision("今は、自宅で過ごしたいです。")("今は自宅で過ごしたいです");
  assert.equal(decision.reason, "crosstalk_duplicate");
  assert.equal(decision.sourceUtteranceId, "elder-answer");
});
