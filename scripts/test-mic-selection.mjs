import assert from "node:assert/strict";
import { test } from "node:test";
import { componentFunctions } from "./test-helpers/component-functions.mjs";
const page = "app/session/page.tsx";
const tick = () => new Promise(resolve => setImmediate(resolve));

function pushToTalkFixture() {
  let running = true, capturing = false;
  const captures = [];
  const service = { isRunning: () => running, isCapturing: () => capturing,
    startCapture(role) { captures.push(role); capturing = true; }, stopCapture() { capturing = false; return Promise.resolve(); } };
  const g = {
    busyAction: null, microphoneModeRef: { current: "pc" },
    sessionRef: { current: { id: "s", dialogue_started_at: "started", ended_at: null } },
    aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null },
    voiceInputServiceRef: { current: service }, pushToTalkStartingRef: { current: false },
    pushToTalkActiveRef: { current: false }, pushToTalkPressedRef: { current: true }, speakerRef: { current: "caregiver" },
    toAudioSpeaker: role => role === "caregiver" ? "B" : "A", setPushToTalkActive() {}, setAudioInputLevels() {}, setAudioInputError() {},
    async startVoiceAudioInput() { running = true; },
  };
  componentFunctions(page, ["beginPushToTalk", "endPushToTalk"], g);
  return { g, captures, isCapturing: () => capturing, setRunning: value => { running = value; } };
}

test("PC capture uses the selected speaker and stops on key release", async () => {
  const f = pushToTalkFixture(); await f.g.beginPushToTalk();
  assert.deepEqual(f.captures, ["B"]); assert.equal(f.isCapturing(), true);
  f.g.endPushToTalk(); assert.equal(f.isCapturing(), false); assert.equal(f.g.pushToTalkPressedRef.current, false);
});
for (const state of ["smartphone", "not-started", "ended", "busy", "speech", "echo-guard"]) {
  test(`Space cannot record when ${state}`, async () => {
    const f = pushToTalkFixture();
    if (state === "smartphone") f.g.microphoneModeRef.current = "smartphone";
    if (state === "not-started") f.g.sessionRef.current.dialogue_started_at = null;
    if (state === "ended") f.g.sessionRef.current.ended_at = "ended";
    if (state === "busy") f.g.busyAction = "next_question";
    if (state === "speech") f.g.aiSpeechPlaybackRef.current = {};
    if (state === "echo-guard") f.g.activePlaybackControlRef.current = {};
    await f.g.beginPushToTalk(); assert.deepEqual(f.captures, []);
  });
}
for (const change of ["release", "mode", "session", "speech"]) {
  test(`late permission approval cannot begin capture after ${change}`, async () => {
    const f = pushToTalkFixture(); f.setRunning(false);
    let grant;
    f.g.startVoiceAudioInput = () => new Promise(resolve => { grant = () => { f.setRunning(true); resolve(true); }; });
    const pending = f.g.beginPushToTalk();
    if (change === "release") f.g.endPushToTalk();
    if (change === "mode") f.g.microphoneModeRef.current = "smartphone";
    if (change === "session") f.g.sessionRef.current = { id: "other", dialogue_started_at: "started" };
    if (change === "speech") f.g.aiSpeechPlaybackRef.current = {};
    grant(); await pending; assert.deepEqual(f.captures, []);
  });
}

test("PC speech playback does not wait for smartphone acknowledgement", async () => {
  const g = { microphoneModeRef: { current: "pc" }, remoteMicStatusesRef: { current: { elder: { status: "connected" }, caregiver: { status: "connected" } } } };
  componentFunctions(page, ["getConnectedRemoteMicRoles", "waitForRemoteMicCaptureState"], g);
  const roles = g.getConnectedRemoteMicRoles(); assert.equal(roles.length, 0);
  assert.equal((await g.waitForRemoteMicCaptureState({ sessionId: "s", captureState: "suppressed", targetRoles: roles })).ok, true);
});

test("questions wait for the final PC audio chunk to be transcribed and saved", async () => {
  const events = [], pending = new Set(); let finishCapture, finishTranscription;
  const transcription = new Promise(resolve => { finishTranscription = () => { events.push("saved"); resolve(); }; });
  const g = {
    voiceInputServiceRef: { current: { stopCapture: () => new Promise(resolve => { finishCapture = () => { pending.add(transcription); resolve(); }; }) } },
    pendingVoiceChunksRef: { current: pending }, sessionRef: { current: { id: "s" } },
    async commitLocalPendingUtterances() { events.push("committed"); },
    async refreshPersistedConversation() { events.push("refreshed"); },
    async withTranscriptDrain({ run }) { return run(); }, TranscriptDrainError: class extends Error {}, setStatusText() {},
  };
  componentFunctions(page, ["withPersistedConversation"], g);
  const run = g.withPersistedConversation("s", async () => { events.push("question"); return 42; });
  await tick(); assert.deepEqual(events, []);
  finishCapture(); await tick(); assert.deepEqual(events, []);
  finishTranscription(); assert.equal(await run, 42);
  assert.deepEqual(events, ["saved", "committed", "refreshed", "question"]);
});

test("speaker-button focus allows Space while text inputs and action buttons retain normal behavior", () => {
  class Element { constructor(tagName, pushToTalk) { this.tagName = tagName; this.dataset = { pushToTalk }; } }
  const g = { HTMLElement: Element };
  componentFunctions(page, ["shouldIgnorePushToTalkShortcut"], g);
  assert.equal(g.shouldIgnorePushToTalkShortcut(new Element("BUTTON", "true")), false);
  for (const tag of ["INPUT", "TEXTAREA", "SELECT", "BUTTON"]) assert.equal(g.shouldIgnorePushToTalkShortcut(new Element(tag)), true);
});

test("PC audio tracks are enabled only while Space capture is active, and stop waits for its final chunk", async () => {
  const track = { enabled: true, stop() { this.stopped = true; }, getSettings: () => ({}) };
  const stream = { getAudioTracks: () => [track] };
  const recorders = [], chunks = [];
  const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1 } });
  class Context {
    state = "running"; destination = {};
    createMediaStreamSource() { return node(); }
    createAnalyser() { return node(); }
    createGain() { return node(); }
    async close() { this.state = "closed"; }
  }
  class Recorder {
    state = "inactive";
    constructor() { recorders.push(this); }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable({ data: new Blob([new Uint8Array(1024)]) });
        this.onstop();
      });
    }
  }
  const g = { console: { log() {}, warn() {} }, navigator: { mediaDevices: { getUserMedia() {} } },
    window: { AudioContext: Context }, MediaRecorder: Recorder, Blob,
    async startSingleMicStream() { return stream; }, getSupportedAudioMimeType: () => "audio/webm",
    startSingleMicLevelMeter: () => () => {}, stopMediaStream: s => s.getAudioTracks().forEach(t => t.stop()),
  };
  componentFunctions("app/session/audio-input-service.ts", ["createSingleMicInputService"], g);
  const service = g.createSingleMicInputService(); service.onChunk(chunk => chunks.push(chunk));
  await service.startVoiceInput(); assert.equal(track.enabled, false); assert.equal(service.isCapturing(), false);
  service.startCapture("B"); assert.equal(track.enabled, true); assert.equal(service.isCapturing(), true);
  const stopped = service.stopCapture(); assert.equal(track.enabled, false); assert.equal(chunks.length, 0);
  service.startCapture("A"); assert.equal(service.isCapturing(), false);
  await stopped; assert.equal(chunks.length, 1); assert.equal(chunks[0].speaker, "B");
  service.startCapture("A"); assert.equal(track.enabled, true);
  await service.stopCapture(); assert.equal(chunks.length, 2); assert.equal(chunks[1].speaker, "A");
  service.stopVoiceInput(); assert.equal(track.stopped, true); assert.equal(service.isRunning(), false);
});

test("PC mode never automatically activates smartphone microphones", async () => {
  const g = { microphoneModeRef: { current: "pc" }, sessionRef: { current: { id: "s" } }, activateFixedRemoteMics() { assert.fail("must not activate smartphones"); } };
  componentFunctions(page, ["handleConnectRemoteMics"], g);
  assert.equal(await g.handleConnectRemoteMics(), true);
});

for (const fails of [false, true]) {
  test(`switching to PC mode ${fails ? "keeps smartphone mode on disconnect failure" : "disconnects smartphones before committing the mode"}`, async () => {
    const events = [];
    const g = {
      busyAction: null, dialogueStarted: false, microphoneModeRef: { current: "smartphone" }, MICROPHONE_MODE_STORAGE_KEY: "mode",
      setBusyAction() {}, stopVoiceAudioInput() { events.push("stop-pc"); },
      async deactivateFixedRemoteMics() { events.push("disconnect-phones"); if (fails) throw new Error("offline"); },
      setMicrophoneMode(value) { events.push(value); }, window: { localStorage: { setItem() {} } },
      setAudioInputError() {}, setRemoteMicControlNotice() {}, setRemoteMicStatuses() {}, setRemoteMicSessionMatches() {}, setStatusText() {},
      emptyFixedRemoteMicStatus: () => ({ roles: {} }), showTemporaryErrorPrompt() { events.push("error"); },
    };
    componentFunctions(page, ["handleMicrophoneModeChange"], g);
    await g.handleMicrophoneModeChange("pc");
    assert.equal(g.microphoneModeRef.current, fails ? "smartphone" : "pc");
    assert.deepEqual(events, ["stop-pc", "disconnect-phones", fails ? "error" : "pc"]);
  });
}
