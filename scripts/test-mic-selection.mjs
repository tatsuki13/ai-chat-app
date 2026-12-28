import assert from "node:assert/strict";
import { test } from "node:test";
import { componentFunctions } from "./test-helpers/component-functions.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";
// Optional nonverbal hooks use the real in-memory bus; these tests attach no recorder.
const nonverbalSignals = tsLoader()("lib/client/nonverbal/session-signals.ts");
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const page = "app/session/page.tsx";
const tick = () => new Promise(resolve => setImmediate(resolve));
const load = tsLoader();
const { DISCUSSION_TOPICS } = load("lib/acp-mvp.ts");
const { getSessionTopicIndex } = load("lib/session-topic.ts");

function pushToTalkFixture() {
  let running = true, capturing = false;
  const captures = [];
  let live = {};
  const service = { isRunning: () => running, isCapturing: () => capturing,
    startCapture(role) { captures.push(role); capturing = true; }, stopCapture() { capturing = false; return Promise.resolve(); } };
  const g = { ...nonverbalSignals, performance: globalThis.performance,
    crypto: globalThis.crypto, pcRecordingRef: { current: null },
    setLiveTranscripts(update) { live = update(live); },
    normalizeSpeaker: role => role === "B" ? "caregiver" : "elder",
    busyAction: null, microphoneModeRef: { current: "pc" },
    sessionRef: { current: { id: "s", dialogue_started_at: "started", ended_at: null } },
    aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null },
    voiceInputServiceRef: { current: service }, pushToTalkStartingRef: { current: false },
    pushToTalkActiveRef: { current: false }, pushToTalkPressedRef: { current: true }, speakerRef: { current: "caregiver" },
    toAudioSpeaker: role => role === "caregiver" ? "B" : "A", setPushToTalkActive() {}, setAudioInputLevels() {}, setAudioInputError() {},
    async startVoiceAudioInput() { running = true; },
  };
  componentFunctions(page, ["beginPushToTalk", "endPushToTalk", "removeVoicePendingTranscript"], g);
  return { g, captures, live: () => live, isCapturing: () => capturing, setRunning: value => { running = value; } };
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
  const g = { ...nonverbalSignals, performance: globalThis.performance, microphoneModeRef: { current: "pc" }, remoteMicStatusesRef: { current: { elder: { status: "connected" }, caregiver: { status: "connected" } } } };
  componentFunctions(page, ["getConnectedRemoteMicRoles", "waitForRemoteMicCaptureState"], g);
  const roles = g.getConnectedRemoteMicRoles(); assert.equal(roles.length, 0);
  assert.equal((await g.waitForRemoteMicCaptureState({ sessionId: "s", captureState: "suppressed", targetRoles: roles })).ok, true);
});

test("questions wait for the final PC audio chunk to be transcribed and saved", async () => {
  const events = [], pending = new Set(); let finishCapture, finishTranscription;
  const transcription = new Promise(resolve => { finishTranscription = () => { events.push("saved"); resolve(); }; });
  const g = { ...nonverbalSignals, performance: globalThis.performance,
    voiceInputServiceRef: { current: { stopCapture: () => new Promise(resolve => { finishCapture = () => { pending.add(transcription); resolve(); }; }) } },
    stereoInputRef: { current: null }, pendingVoiceChunksRef: { current: pending }, sessionRef: { current: { id: "s" } },
    async waitForUtteranceEdits() {},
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
  const g = { ...nonverbalSignals, performance: globalThis.performance, HTMLElement: Element };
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
  const g = { ...nonverbalSignals, performance: globalThis.performance, console: { log() {}, warn() {} }, navigator: { mediaDevices: { getUserMedia() {} } },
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
  const g = { ...nonverbalSignals, performance: globalThis.performance, microphoneModeRef: { current: "pc" }, sessionRef: { current: { id: "s" } }, activateFixedRemoteMics() { assert.fail("must not activate smartphones"); } };
  componentFunctions(page, ["handleConnectRemoteMics"], g);
  assert.equal(await g.handleConnectRemoteMics(), true);
});

for (const fails of [false, true]) {
  test(`switching to PC mode ${fails ? "keeps smartphone mode on disconnect failure" : "disconnects smartphones before committing the mode"}`, async () => {
    const events = [];
    const g = { ...nonverbalSignals, performance: globalThis.performance,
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

function voiceSaveFixture({ speaker = "elder", transcript = "録音した発話", source = "local_voice", failSave = false } = {}) {
  const switched = [], saved = [];
  let finishSave;
  let live = {}, displayed = [];
  const g = { ...nonverbalSignals, performance: globalThis.performance,
    pcRecordingRef: { current: null },
    console: { info() {}, warn() {} }, sessionRef: { current: { id: "s" } }, sttEnabledRef: { current: true },
    getSessionTopicIndex, DISCUSSION_TOPICS,
    setStatusText() {}, async sendAudioChunkToStt() { return { transcript, speaker }; },
    normalizeSpeaker: value => value === "B" || value === "caregiver" ? "caregiver" : "elder",
    addUtterance(id, role, text, timing) {
      saved.push({ id, role, text, timing });
      return new Promise((resolve, reject) => { finishSave = () => failSave ? reject(new Error("offline")) : resolve({ id: "u", speaker: role, text, created_at: new Date(0).toISOString() }); });
    },
    setLiveTranscripts(update) { live = typeof update === "function" ? update(live) : update; },
    setUtterances(update) { displayed = update(displayed); },
    syncUtterancesRef: value => value, limitUtteranceState: value => value, compareUtterancesByTime: () => 0,
    setUtteranceTotal() {}, markSessionUsed() {},
    setSpeaker: value => switched.push(value), setAudioInputError() {}, isSmartphoneMicConnected: () => false,
  };
  componentFunctions(page, ["handleVoiceAudioChunk", "removeVoicePendingTranscript"], g);
  const run = (sequence = 1) => g.handleVoiceAudioChunk({ sequence, blob: new Blob([new Uint8Array(1024)]), speaker, startedAt: 0, endedAt: 1000 }, source);
  return { g, switched, saved, run, finish: () => finishSave(), live: () => live, displayed: () => displayed };
}

test("the mounted PC microphone handler uses the saved topic after a topic change", async () => {
  const f = voiceSaveFixture();
  const first = f.run();
  await tick();
  f.finish();
  await first;

  f.g.sessionRef.current = {
    id: "s", current_topic_id: DISCUSSION_TOPICS[1].id, current_topic_index: 1,
  };
  const second = f.run(2);
  await tick();
  f.finish();
  await second;

  assert.deepEqual(f.saved.map(({ timing }) => [timing.topicId, timing.topicIndex]), [
    [DISCUSSION_TOPICS[0].id, 0],
    [DISCUSSION_TOPICS[1].id, 1],
  ]);
});

for (const [speaker, next] of [["elder", "caregiver"], ["caregiver", "elder"]]) {
  test(`PC voice switches ${speaker} to ${next} only after successful save`, async () => {
    const f = voiceSaveFixture({ speaker }); const pending = f.run(); await tick();
    assert.deepEqual(f.switched, []); assert.equal(f.saved[0].role, speaker);
    f.finish(); await pending; assert.deepEqual(f.switched, [next]);
  });
}
for (const scenario of ["silence", "failed-save", "session-changed", "smartphone"]) {
  test(`voice does not switch the selected role for ${scenario}`, async () => {
    const f = voiceSaveFixture({ transcript: scenario === "silence" ? "" : "発話", failSave: scenario === "failed-save", source: scenario === "smartphone" ? "remote_voice" : "local_voice" });
    const pending = f.run(); await tick();
    if (scenario === "session-changed") f.g.sessionRef.current = { id: "other" };
    if (scenario !== "silence") f.finish();
    await pending; assert.deepEqual(f.switched, []); assert.equal(Object.keys(f.live()).length, 0);
  });
}


test("PC recognition uses the smartphone waiting bubble until the final utterance is saved", async () => {
  const f = voiceSaveFixture({ speaker: "caregiver" });
  let recognize;
  f.g.sendAudioChunkToStt = () => new Promise(resolve => { recognize = () => resolve({ transcript: "認識した発話", speaker: "caregiver" }); });
  const run = f.run();
  const ui = tsLoader()("app/session/session-ui.tsx");
  let entries = ui.createConversationEntries(f.displayed(), Object.values(f.live()));
  assert.equal(entries.length, 1); assert.equal(entries[0].kind, "live");
  assert.equal(entries[0].transcript.role, "caregiver");
  const html = renderToStaticMarkup(createElement(ui.RemoteMicConversationBubble, { entry: entries[0] }));
  assert.match(html, /音声を認識しています/); assert.match(html, /…/); assert.match(html, /介護者/);
  recognize(); await tick(); assert.equal(Object.values(f.live())[0].text, "…");
  f.finish(); await run;
  entries = ui.createConversationEntries(f.displayed(), Object.values(f.live()));
  assert.equal(entries.length, 1); assert.equal(entries[0].kind, "final");
  assert.equal(entries[0].utterance.text, "認識した発話");
});

test("recognition failure removes the PC waiting bubble", async () => {
  const f = voiceSaveFixture();
  f.g.sendAudioChunkToStt = async () => { throw new Error("recognition failed"); };
  await f.run(); assert.equal(Object.keys(f.live()).length, 0); assert.deepEqual(f.saved, []);
});

test("concurrent PC recognition results remove only their own waiting bubbles", async () => {
  const f = voiceSaveFixture(); const finish = [];
  f.g.sendAudioChunkToStt = () => new Promise(resolve => finish.push(() => resolve({ transcript: "" })));
  const first = f.run(1), second = f.run(2);
  assert.equal(Object.keys(f.live()).length, 2);
  finish[0](); await first;
  assert.equal(Object.keys(f.live()).length, 1); assert.match(Object.keys(f.live())[0], /:2$/);
  finish[1](); await second; assert.equal(Object.keys(f.live()).length, 0);
});

test("Space shows the waiting bubble immediately and removes it for recordings with no audio chunk", async () => {
  const f = pushToTalkFixture();
  await f.g.beginPushToTalk();
  const bubbles = Object.values(f.live());
  assert.equal(bubbles.length, 1); assert.equal(bubbles[0].text, "…");
  assert.equal(bubbles[0].role, "caregiver");
  f.g.endPushToTalk(); await tick();
  assert.equal(Object.keys(f.live()).length, 0);
});

test("the same bubble remains from Space capture through recognition and is replaced after saving", async () => {
  const recording = pushToTalkFixture(); const recognition = voiceSaveFixture({ speaker: "caregiver" });
  recognition.g.pcRecordingRef = recording.g.pcRecordingRef;
  recognition.g.setLiveTranscripts = recording.g.setLiveTranscripts;
  await recording.g.beginPushToTalk();
  const key = Object.keys(recording.live())[0];
  const originalStop = recording.g.voiceInputServiceRef.current.stopCapture;
  let pending;
  recording.g.voiceInputServiceRef.current.stopCapture = () => {
    const stopped = originalStop(); pending = recognition.run(); return stopped;
  };
  recording.g.endPushToTalk(); await tick();
  assert.deepEqual(Object.keys(recording.live()), [key]);
  assert.equal(recording.live()[key].text, "…");
  recognition.finish(); await pending;
  assert.equal(Object.keys(recording.live()).length, 0);
  assert.equal(recognition.displayed().length, 1);
});

test("a failed capture start never leaves a waiting bubble", async () => {
  const f = pushToTalkFixture();
  f.g.voiceInputServiceRef.current.startCapture = () => { throw new Error("capture failed"); };
  await f.g.beginPushToTalk(); await tick();
  assert.equal(Object.keys(f.live()).length, 0);
});
