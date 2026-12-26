import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

const load = tsLoader();
const { DialogueTimer } = load("lib/dialogue-timer.ts");
const { DISCUSSION_TOPICS } = load("lib/acp-mvp.ts");
const { getSessionTopicIndex, restoreSessionTimer } = load("lib/session-topic.ts");
const page = "app/session/page.tsx";
const sessionAt = (index) => ({ id: "old-session", participant_code: "OLD", current_topic_id: DISCUSSION_TOPICS[index].id, current_topic_index: index, dialogue_started_at: "2026-12-08T00:00:00Z" });
const timer = () => new DialogueTimer(1800000, DISCUSSION_TOPICS.length, () => 0);

for (const saved of [null, { topicIndex: 0 }, { topicIndex: 3, topicElapsedMs: NaN }]) {
  test(`server topic 4 survives absent, stale or invalid browser timing: ${JSON.stringify(saved)}`, () => {
    const clock = timer();
    const restored = restoreSessionTimer(clock, sessionAt(3), saved);
    assert.equal(restored.topicIndex, 3);
    assert.equal(restored.topicElapsedMs, 0);
    assert.equal(restored.started, true);
    clock.advance(); assert.equal(clock.snapshot().topicIndex, 4);
  });
}

test("valid timing for the server topic is retained exactly", () => {
  let now = 0;
  const original = new DialogueTimer(1800000, 6, () => now);
  original.start(); original.setRunning(true); now = 120000;
  original.advance(); now += 45000;
  const saved = original.snapshot();
  const restored = restoreSessionTimer(timer(), sessionAt(1), saved);
  assert.equal(restored.topicIndex, 1);
  assert.equal(restored.completedElapsedMs, 120000);
  assert.equal(restored.topicElapsedMs, 45000);
  assert.equal(restored.topicTargetMs, saved.topicTargetMs);
});

test("a mismatched browser snapshot cannot move the server topic backwards or forwards", () => {
  for (const index of [0, 5]) {
    const wrong = timer(); wrong.reset(index);
    const restored = restoreSessionTimer(timer(), sessionAt(3), wrong.snapshot());
    assert.equal(restored.topicIndex, 3);
  }
  assert.equal(getSessionTopicIndex({ current_topic_id: DISCUSSION_TOPICS[3].id, current_topic_index: 0 }), 3);
});

test("topic PATCH accepts the next topic and a retry, while rejecting stale, skipped, and invalid topics", async () => {
  let session = {
    id: "s", participantCode: "SYNTH", condition: null, startedAt: new Date(0),
    dialogueStartedAt: new Date(0), endedAt: null,
    currentTopicId: DISCUSSION_TOPICS[1].id, currentTopicIndex: 1,
  };
  let writes = 0;
  const tx = { session: {
    findUnique: async () => session,
    update: async ({ data }) => { writes++; return session = { ...session, ...data }; },
  } };
  const route = tsLoader({
    "lib/prisma.ts": { prisma: {} },
    "lib/server/conversation-write.ts": {
      withConversationLock: async (id, run) => { assert.equal(id, "s"); return run(tx); },
    },
  })("app/api/session/[id]/route.ts");
  const patch = (index, topic = DISCUSSION_TOPICS[index].id) => route.PATCH({
    json: async () => ({ update_current_topic: true, current_topic_index: index, current_topic_id: topic }),
  }, { params: Promise.resolve({ id: "s" }) });

  assert.equal((await patch(2, DISCUSSION_TOPICS[1].id)).status, 400);
  assert.equal((await patch(3)).status, 409);
  const advance = await patch(2);
  assert.equal(advance.status, 200);
  assert.equal((await advance.json()).session.current_topic_id, DISCUSSION_TOPICS[2].id);
  assert.equal((await patch(2)).status, 200);
  const stale = await patch(1);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error_code, "topic_conflict");
  session.endedAt = new Date(1000);
  assert.equal((await patch(3)).status, 409);
  assert.equal(writes, 1);
  assert.equal(session.currentTopicIndex, 2);
});

test("a stale topic response restores the saved topic without advancing or reading a prompt", async () => {
  class ApiRequestError extends Error {
    status = 409;
    errorCode = "topic_conflict";
  }
  const old = sessionAt(0), saved = sessionAt(3);
  const restored = [], statuses = [];
  const g = {
      getLanguage:()=>"ja",
    ApiRequestError, TranscriptDrainError: class extends Error {}, busyAction: null,
    session: old, sessionRef: { current: old }, currentTopic: DISCUSSION_TOPICS[0],
    currentTopicIndex: 0, nextTopic: DISCUSSION_TOPICS[1], primeRealtimeSpeech() {},
    clearPromptRestoreTimeout() {}, setBusyAction() {}, setDeveloperSlotClassificationDebug() {},
    setStatusText: text => statuses.push(text),
    advanceToNextTopicNow: async () => { throw new ApiRequestError(); },
    refreshPersistedConversation: async () => ({ session: saved }),
    restoreTopicTiming: snapshot => restored.push(getSessionTopicIndex(snapshot)),
    showTemporaryErrorPrompt: () => assert.fail("conflict should be resolved by refreshing"),
  };
  componentFunctions(page, ["handleSwitchTopicAction"], g);
  await g.handleSwitchTopicAction();
  assert.deepEqual(restored, [3]);
  assert.equal(statuses.at(-1), "現在のテーマに更新しました");
});

function startFixture({ sameParticipant = false, rejectCreate = false, micReady = true, microphoneMode = "smartphone", pcReady = true, stereoReady = true } = {}) {
  const clock = timer(); clock.reset(3);
  const old = { ...sessionAt(3), dialogue_started_at: null };
  const created = { ...sessionAt(0), id: "new-session", participant_code: "NEW", dialogue_started_at: null };
  const storage = new Map();
  const spoken = [], prompts = [], activated = [], started = [], createdCodes = [];
  const g = {
      getLanguage:()=>"ja",
    console: { warn() {} }, DISCUSSION_TOPICS, getSessionTopicIndex, restoreSessionTimer,
    stereoInputRef: { current: null },
    MICROPHONE_MODE_STORAGE_KEY: "mic-mode", microphoneModeRef: { current: microphoneMode },
    busyAction: null, dialogueStarted: false, idDraft: sameParticipant ? "OLD" : "NEW",
    currentTopic: DISCUSSION_TOPICS[3], sessionRef: { current: old }, utterancesRef: { current: [{ id: "old-log" }] },
    settledLiveTranscriptsRef: { current: new Set(["old-transcript"]) }, latestProcessingSlotRevisionRef: { current: 9 },
    pendingSpokenContentRef: { current: { topicId: DISCUSSION_TOPICS[3].id } }, restorablePromptPanelRef: { current: {} },
    dialogueTimerRef: { current: clock }, STORAGE_KEY: "session", PARTICIPANT_ID_DRAFT_STORAGE_KEY: "draft", TIMER_STORAGE_PREFIX: "timer:",
    window: { localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) } },
    router: { replace() {} },
    primeRealtimeSpeech() {}, stopVoiceAudioInput() {}, clearPromptRestoreTimeout() {}, async cancelActiveAiSpeechPlayback() {},
    createOpeningPrompt: topic => ({ body: (topic ?? DISCUSSION_TOPICS[0]).openingQuestion }),
    emptyFixedRemoteMicStatus: () => ({ roles: {} }),
    publishTimerSnapshot() {},
    async startSession(code) { createdCodes.push(code); if (rejectCreate) throw new Error("duplicate ID"); return created; },
    async deactivateFixedRemoteMics() { g.deactivated = true; },
    async prepareSessionStereoInput() { g.stereoChecked = true; return stereoReady; },
    async startVoiceAudioInput() { g.pcChecked = true; return pcReady; },
    async activateFixedRemoteMics(id) { activated.push(id); return { roles: {} }; },
    async waitForFixedRemoteMicsReady() { return { ok: micReady, status: { roles: {} } }; },
    getRemoteMicStartIssue: () => ({ roles: [], reason: "not_ready" }), getRemoteMicStartIssueTitle: () => "not ready", showRemoteMicControlError() {},
    async startDialogueSession(id) { started.push(id); return { ...(id === old.id ? old : created), dialogue_started_at: "started" }; },
    async playTopicPrompt(topic) { spoken.push(topic.id); },
    setPromptPanel(value) { prompts.push(value); },
    setUtterances(value) { g.utterances = value; },
    showTemporaryErrorPrompt(value) { g.error = value; },
  };
  for (const name of ["setStereoMeter", "setStereoInfo", "setStereoPaused", "setStereoListening", "setStereoPending", "setStereoError", "setSession", "setLiveTranscripts", "setUtteranceTotal", "setDraft", "setDeveloperSlotStates", "setDeveloperSlotControl", "setDeveloperSlotClassificationDebug", "setDeveloperSlotError", "setAiProcessingStatus", "setRemoteMicStatuses", "setRemoteMicControlNotice", "setTimerGeneration", "setTimerState", "setRetryableSpokenContent", "setRetryingSpeech", "setTopicTimerSource", "setDecisionPromptShownByTopic", "setMaxTimePromptShownByTopic", "setOverallEndPromptShown", "setTransitionProposal", "setProposalCooldownUntil", "setCompletionState", "setCompletionError", "setFinalMinutes", "setBusyAction", "setStatusText", "setRemoteMicConnecting", "setRemoteMicSessionMatches", "setIdError", "setIsEditingId", "setIdDraft"]) {
    g[name] = value => { g[name.slice(3)] = value; };
  }
  componentFunctions(page, ["applyFreshSession", "resetTopicTiming", "handleStartDialogue", "startTopicTimer", "restoreTopicTiming"], g);
  return { g, old, created, clock, storage, spoken, prompts, activated, started, createdCodes };
}

test("a new participant starts topic 1 and reads topic 1 even when the old render still shows topic 4", async () => {
  const f = startFixture();
  await f.g.handleStartDialogue();
  assert.deepEqual(f.createdCodes, ["NEW"]);
  assert.equal(f.g.sessionRef.current.id, "new-session");
  assert.equal(f.old.participant_code, "OLD"); assert.equal(f.old.current_topic_index, 3);
  assert.equal(f.clock.snapshot().topicIndex, 0); assert.equal(f.clock.snapshot().topicElapsedMs, 0);
  assert.equal(f.g.utterancesRef.current.length, 0);
  assert.equal(f.g.settledLiveTranscriptsRef.current.size, 0);
  assert.equal(f.g.pendingSpokenContentRef.current, null);
  assert.deepEqual(f.activated, ["new-session"]); assert.deepEqual(f.started, ["new-session"]);
  assert.deepEqual(f.spoken, [DISCUSSION_TOPICS[0].id]);
  assert.equal(f.prompts.at(-1).body, DISCUSSION_TOPICS[0].openingQuestion);
});

test("starting an existing participant keeps topic 4 without creating another session", async () => {
  const f = startFixture({ sameParticipant: true }); await f.g.handleStartDialogue();
  assert.deepEqual(f.createdCodes, []); assert.equal(f.clock.snapshot().topicIndex, 3);
  assert.deepEqual(f.started, ["old-session"]); assert.deepEqual(f.spoken, [DISCUSSION_TOPICS[3].id]);
});

test("failed creation leaves the previous participant and timer intact", async () => {
  const f = startFixture({ rejectCreate: true }); await f.g.handleStartDialogue();
  assert.equal(f.g.sessionRef.current.id, "old-session"); assert.equal(f.clock.snapshot().topicIndex, 3);
  assert.deepEqual(f.started, []); assert.ok(f.g.error);
});

test("a microphone retry reuses the newly created participant without returning to the old topic", async () => {
  const f = startFixture({ micReady: false }); await f.g.handleStartDialogue(); await f.g.handleStartDialogue();
  assert.deepEqual(f.createdCodes, ["NEW"]); assert.equal(f.clock.snapshot().topicIndex, 0);
  assert.deepEqual(f.started, []);
});

test("PC mode starts without smartphones and clears their active destination", async () => {
  const f = startFixture({ microphoneMode: "pc", micReady: false });
  await f.g.handleStartDialogue();
  assert.equal(f.g.deactivated, true); assert.equal(f.g.pcChecked, true);
  assert.equal(f.storage.get("mic-mode:new-session"), "pc");
  assert.deepEqual(f.activated, []); assert.deepEqual(f.started, ["new-session"]);
  assert.deepEqual(f.spoken, [DISCUSSION_TOPICS[0].id]);
});

test("PC microphone permission failure cannot start dialogue or its timer", async () => {
  const f = startFixture({ microphoneMode: "pc", pcReady: false });
  await f.g.handleStartDialogue();
  assert.deepEqual(f.started, []); assert.deepEqual(f.spoken, []);
  assert.equal(f.clock.snapshot().started, false);
});

test("smartphone mode requires both microphones to be ready before starting", async () => {
  const f = startFixture({ micReady: false });
  await f.g.handleStartDialogue();
  assert.deepEqual(f.started, []); assert.deepEqual(f.spoken, []);
  assert.equal(f.clock.snapshot().started, false); assert.equal(f.g.pcChecked, undefined);
});

test("malformed browser JSON restores the server topic rather than topic 1", () => {
  const f = startFixture(); f.storage.set("timer:old-session", "broken JSON");
  f.g.restoreTopicTiming(sessionAt(3));
  assert.equal(f.clock.snapshot().topicIndex, 3);
  assert.equal(f.prompts.at(-1).body, DISCUSSION_TOPICS[3].openingQuestion);
});


const pageSource = ts.createSourceFile(page, readFileSync(page, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const timingEffects = [];
function collectTimingEffects(node) {
  if (ts.isCallExpression(node) && node.expression.getText(pageSource) === "useEffect") {
    const callback = node.arguments[0];
    if (callback && /if \(!(?:decisionTimeElapsed|maxTimeElapsed|totalTimeElapsed)\)/.test(callback.getText(pageSource))) {
      timingEffects.push(ts.transpileModule(`(${callback.getText(pageSource)})()`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
  }
  ts.forEachChild(node, collectTimingEffects);
}
collectTimingEffects(pageSource);
assert.equal(timingEffects.length, 3);

for (const text of ["大丈夫です", "もうないです", "わからない", "話したくない", "まだ決めていません"]) {
  test(`speech cannot propose a transition or pause the timer: ${text}`, () => {
    let now = 0;
    const clock = new DialogueTimer(1800000, DISCUSSION_TOPICS.length, () => now);
    clock.start();
    clock.setRunning(true);
    const proposals = [];
    const state = {
      session: { id: "s" }, topicTimerStarted: true, completionState: "active",
      isConversationTimerRunning: true, blocksConversationTimer: false,
      pushToTalkActive: false, transitionProposal: null, maxTimeElapsed: false,
      totalTimeElapsed: false, decisionTimeElapsed: false,
      proposalCooldownUntil: 0, decisionPromptShownByTopic: [false],
      maxTimePromptShownByTopic: [false], overallEndPromptShown: false,
      currentTopicIndex: 0, currentTopic: DISCUSSION_TOPICS[0],
      developerSlotStates: [{ slot_name: DISCUSSION_TOPICS[0].slot_name, status: "filled" }],
      utterances: [{ speaker: "elder", topic_id: DISCUSSION_TOPICS[0].id, text }],
      performance: { now: () => now }, Date,
      setTransitionProposal(value) { proposals.push(value); clock.setRunning(false); },
      showEndConfirmation() { proposals.push("end"); clock.setRunning(false); },
      setDecisionPromptShownByTopic() {}, setMaxTimePromptShownByTopic() {}, setOverallEndPromptShown() {},
      isLastTopic: false,
    };
    now = 10000;
    for (const effect of timingEffects) vm.runInNewContext(effect, state);
    assert.equal(proposals.length, 0);
    now += 10000;
    assert.equal(clock.snapshot().topicElapsedMs, 20000);

    state.decisionTimeElapsed = true;
    for (const effect of timingEffects) vm.runInNewContext(effect, state);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].reason, "base_time_elapsed");
    now += 10000;
    assert.equal(clock.snapshot().topicElapsedMs, 20000);
  });
}

test("the session creation API initializes the new ID at topic 1 without changing the old record", async () => {
  const old = sessionAt(3);
  const records = [old];
  const { POST } = tsLoader({
    "lib/prisma.ts": { prisma: { session: {
      findFirst: async () => null,
      create: async ({ data }) => {
        const row = { ...data, id: "created", startedAt: new Date(), endedAt: null, dialogueStartedAt: null };
        records.push(row); return row;
      },
    } } },
    "lib/acp-store.ts": { createInitialSlotStates: async () => [] },
  })("app/api/session/start/route.ts");
  const response = await POST(new Request("http://localhost/api/session/start", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ participant_code: "NEW" }),
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.session.current_topic_index, 0);
  assert.equal(result.session.current_topic_id, DISCUSSION_TOPICS[0].id);
  assert.equal(records.length, 2);
  assert.equal(old.participant_code, "OLD"); assert.equal(old.current_topic_index, 3);
});

for (const failSave of [false, true]) {
  test(`topic transition ${failSave ? "keeps the current topic if saving fails" : "saves before moving and shows a readable completion status"}`, async () => {
    const calls = [];
    const g = {
      getLanguage:()=>"ja",
      cancelActiveAiSpeechPlayback: async () => {},
      console: { info() {} }, sessionRef: { current: { id: "s" } }, topicTransitionInFlightRef: { current: null },
      async withPersistedConversation(id, run) { calls.push("drain"); await run(); calls.push("release"); },
      startDepartedTopicSlotUpdate() { calls.push("classify"); },
      async syncSessionCurrentTopic(id, topic, index) { calls.push("save"); assert.equal(index, 1); if (failSave) throw new Error("offline"); },
      advanceTopic() { calls.push("advance"); }, createTopicTransitionPrompt: topic => ({ body: topic.openingQuestion }),
      setPromptPanel(prompt) { assert.equal(prompt.body, DISCUSSION_TOPICS[1].openingQuestion); },
      playTopicPrompt(topic) { calls.push("speak"); assert.equal(topic.id, DISCUSSION_TOPICS[1].id); },
      setStatusText(text) { assert.equal(text, "保存済み"); },
    };
    componentFunctions(page, ["advanceToNextTopicNow"], g);
    const run = () => g.advanceToNextTopicNow({ sessionId: "s", fromTopic: DISCUSSION_TOPICS[0], fromTopicIndex: 0,
      toTopic: DISCUSSION_TOPICS[1], reason: "manual", updateDepartedTopicSlots: true });
    if (failSave) {
      await assert.rejects(run, /offline/);
      assert.deepEqual(calls, ["drain", "classify", "save"]);
    } else {
      await run(); assert.deepEqual(calls, ["drain", "classify", "save", "release", "advance", "speak"]);
    }
    assert.equal(g.topicTransitionInFlightRef.current, null);
  });
}

test("a late voice result stays with the old participant and cannot repopulate the new conversation", async () => {
  let finish;
  const saved = [], updates = [];
  const old = sessionAt(3);
  const g = {
      getLanguage:()=>"ja",
    pcRecordingRef: { current: null },
    console: { info() {}, warn() {} }, sessionRef: { current: old }, sttEnabledRef: { current: true },
    getSessionTopicIndex, DISCUSSION_TOPICS,
    setLiveTranscripts() {}, setStatusText() {}, sendAudioChunkToStt: () => new Promise(resolve => { finish = resolve; }),
    normalizeSpeaker: value => value,
    async addUtterance(id, speaker, text, timing) { saved.push({ id, topicId: timing.topicId, topicIndex: timing.topicIndex }); return { id: "saved-old" }; },
    markTopicInteractionStarted() { updates.push("timer"); }, setUtterances() { updates.push("log"); },
    setUtteranceTotal() { updates.push("count"); }, markSessionUsed() { updates.push("used"); },
    setAudioInputError() { updates.push("error"); },
  };
  componentFunctions(page, ["handleVoiceAudioChunk", "removeVoicePendingTranscript"], g);
  const run = g.handleVoiceAudioChunk({ blob: new Blob([new Uint8Array(1024)]), speaker: "elder", startedAt: 0, endedAt: 1000 }, "local_voice");
  g.sessionRef.current = { ...sessionAt(0), id: "new-session" };
  finish({ transcript: "前の参加者の発言" }); await run;
  assert.deepEqual(saved, [{ id: old.id, topicId: DISCUSSION_TOPICS[3].id, topicIndex: 3 }]);
  assert.deepEqual(updates, []);
});

test("a late manual save cannot add an old participant's utterance to the new log", async () => {
  let finish;
  const updates = [];
  const old = sessionAt(3);
  const g = {
      getLanguage:()=>"ja",
    session: old, sessionRef: { current: old }, draft: "old participant text", speaker: "elder", completionState: "active",
    currentTopic: DISCUSSION_TOPICS[3], currentTopicIndex: 3,
    setDraft() {}, setStatusText() {}, setDeveloperSlotClassificationDebug() {},
    addUtterance: () => new Promise(resolve => { finish = resolve; }),
    setUtterances() { updates.push("log"); }, setUtteranceTotal() { updates.push("count"); }, markSessionUsed() { updates.push("used"); },
  };
  componentFunctions(page, ["handleSubmit"], g);
  const run = g.handleSubmit({ preventDefault() {} });
  g.sessionRef.current = { ...sessionAt(0), id: "new-session" };
  finish({ id: "saved-old" }); await run;
  assert.deepEqual(updates, []);
});

for (const scenario of ["external-advance", "late-old-response", "transition-in-flight"]) {
  test(`session polling keeps the displayed and persisted topics aligned: ${scenario}`, async () => {
    const source = ts.createSourceFile(page, readFileSync(page, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let effect;
    function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect"
          && node.getText(source).includes("void fetchSessionDetail(session.id)")) effect = node.getText(source);
      ts.forEachChild(node, visit);
    }
    visit(source);
    assert.ok(effect);
    let poll, finish;
    const old = sessionAt(0), newer = sessionAt(1), restored = [], applied = [];
    const g = {
      getLanguage:()=>"ja",
      session: old, sessionRef: { current: old }, sessionSyncInFlightRef: { current: false },
      topicTransitionInFlightRef: { current: null }, completionState: "active", requestedSessionId: old.id,
      REMOTE_MIC_SESSION_SYNC_MS: 1000, useEffect: run => run(),
      window: { setInterval: run => { poll = run; }, clearInterval() {} },
      fetchSessionDetail: () => new Promise(resolve => { finish = resolve; }),
      markPersistedUtterances: items => items, removePersistedLiveTranscripts() {},
      setSession: snapshot => applied.push(snapshot), setUtterances() {}, setUtteranceTotal() {},
      getSessionTopicIndex, dialogueTimerRef: { current: { snapshot: () => ({ topicIndex: 0 }) } },
      restoreTopicTiming: snapshot => restored.push(getSessionTopicIndex(snapshot)),
      isSessionNotFoundError: () => false,
    };
    vm.runInNewContext(ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, g);
    poll();
    if (scenario === "late-old-response") g.sessionRef.current = newer;
    if (scenario === "transition-in-flight") g.topicTransitionInFlightRef.current = "changing";
    finish({ session: scenario === "external-advance" ? newer : old, utterances: [], utterance_count: 0 });
    await new Promise(resolve => setImmediate(resolve));
    if (scenario === "external-advance") {
      assert.deepEqual(restored, [1]);
      assert.equal(g.sessionRef.current, newer);
    } else assert.equal(applied.length, 0, "an obsolete poll must not overwrite the current session");
  });
}

for (const ready of [true, false]) {
  test(`stereo start checks 2ch/local recognition and ${ready ? 'starts without smartphones or PC capture' : 'blocks dialogue on failure'}`, async () => {
    const f = startFixture({ microphoneMode: "stereo", micReady: false, stereoReady: ready });
    await f.g.handleStartDialogue();
    assert.equal(f.g.deactivated, true); assert.equal(f.g.stereoChecked, true);
    assert.equal(f.g.pcChecked, undefined); assert.deepEqual(f.activated, []);
    assert.deepEqual(f.started, ready ? ["new-session"] : []);
    assert.deepEqual(f.spoken, ready ? [DISCUSSION_TOPICS[0].id] : []);
    assert.equal(f.clock.snapshot().started, ready);
    if (ready) assert.equal(f.storage.get("mic-mode:new-session"), "stereo");
  });
}
