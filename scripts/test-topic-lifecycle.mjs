import assert from "node:assert/strict";
import { test } from "node:test";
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

function startFixture({ sameParticipant = false, rejectCreate = false, micReady = true } = {}) {
  const clock = timer(); clock.reset(3);
  const old = { ...sessionAt(3), dialogue_started_at: null };
  const created = { ...sessionAt(0), id: "new-session", participant_code: "NEW", dialogue_started_at: null };
  const storage = new Map();
  const spoken = [], prompts = [], activated = [], started = [], createdCodes = [];
  const g = {
    console: { warn() {} }, DISCUSSION_TOPICS, getSessionTopicIndex, restoreSessionTimer,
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
    async activateFixedRemoteMics(id) { activated.push(id); return { roles: {} }; },
    async waitForFixedRemoteMicsReady() { return { ok: micReady, status: { roles: {} } }; },
    getRemoteMicStartIssue: () => ({ roles: [], reason: "not_ready" }), getRemoteMicStartIssueTitle: () => "not ready", showRemoteMicControlError() {},
    async startDialogueSession(id) { started.push(id); return { ...(id === old.id ? old : created), dialogue_started_at: "started" }; },
    async playTopicPrompt(topic) { spoken.push(topic.id); },
    setPromptPanel(value) { prompts.push(value); },
    setUtterances(value) { g.utterances = value; },
    showTemporaryErrorPrompt(value) { g.error = value; },
  };
  for (const name of ["setSession", "setLiveTranscripts", "setUtteranceTotal", "setDraft", "setDeveloperSlotStates", "setDeveloperSlotControl", "setDeveloperSlotClassificationDebug", "setDeveloperSlotError", "setAiProcessingStatus", "setRemoteMicStatuses", "setRemoteMicControlNotice", "setTimerGeneration", "setTimerState", "setRetryableSpokenContent", "setRetryingSpeech", "setTopicTimerSource", "setDecisionPromptShownByTopic", "setMaxTimePromptShownByTopic", "setOverallEndPromptShown", "setTransitionProposal", "setProposalCooldownUntil", "setCompletionState", "setCompletionError", "setFinalMinutes", "setBusyAction", "setStatusText", "setRemoteMicConnecting", "setRemoteMicSessionMatches", "setIdError", "setIsEditingId", "setIdDraft"]) {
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

test("malformed browser JSON restores the server topic rather than topic 1", () => {
  const f = startFixture(); f.storage.set("timer:old-session", "broken JSON");
  f.g.restoreTopicTiming(sessionAt(3));
  assert.equal(f.clock.snapshot().topicIndex, 3);
  assert.equal(f.prompts.at(-1).body, DISCUSSION_TOPICS[3].openingQuestion);
});

const proposals = componentFunctions(page, ["getTransitionProposalReason", "isTerminalSlotStatus", "hasNoMoreToAdd", "hasNotConsidered", "hasPreferNotToAnswer", "normalizeTransitionResponse"], {});
for (const text of ["もうないです", "わからない", "話したくない"]) {
  test(`a previous-topic answer cannot propose skipping the new topic: ${text}`, () => {
    const result = proposals.getTransitionProposalReason({ currentTopicId: DISCUSSION_TOPICS[1].id, decisionTimeElapsed: false,
      utterances: [{ speaker: "elder", topic_id: DISCUSSION_TOPICS[0].id, text }] });
    assert.equal(result, null);
  });
}

test("current-topic refusals and elapsed time still produce proposals", () => {
  assert.equal(proposals.getTransitionProposalReason({ currentTopicId: DISCUSSION_TOPICS[1].id, decisionTimeElapsed: false,
    utterances: [{ speaker: "elder", topic_id: DISCUSSION_TOPICS[1].id, text: "話したくない" }] }), "prefer_not_to_answer");
  assert.equal(proposals.getTransitionProposalReason({ currentTopicId: DISCUSSION_TOPICS[1].id, decisionTimeElapsed: true, utterances: [] }), "base_time_elapsed");
});

for (const text of [
  "重いものでも自分で持てるので大丈夫です。",
  "昔はわからないこともありましたが、今は決めています。",
  "話したくないわけではありません。",
  "特にないということではなく、家族と一緒がよいです。",
  "まだ決めていないこともありますが、散歩は続けたいです。",
  "『話したくない』と家族が言っていました。",
]) {
  test(`ordinary or qualified elder statements do not pause for a transition: ${text}`, () => {
    assert.equal(proposals.getTransitionProposalReason({
      currentTopicId: DISCUSSION_TOPICS[0].id, decisionTimeElapsed: false,
      utterances: [{ speaker: "elder", topic_id: DISCUSSION_TOPICS[0].id, text }],
    }), null);
  });
}

for (const [text, reason] of [
  ["もうないです。", "no_more_to_add"],
  ["他にはありません。", "no_more_to_add"],
  ["特にないです。", "no_more_to_add"],
  ["わからない", "not_considered"],
  ["まだ決めていません。", "not_considered"],
  ["そのことはまだ考えたことがありません。", "not_considered"],
  ["話したくないです。", "prefer_not_to_answer"],
  ["その話は今日は話したくないです。次にしてください。", "prefer_not_to_answer"],
  ["今は答えたくありません。", "prefer_not_to_answer"],
]) {
  test(`explicit elder intent is preserved: ${text}`, () => {
    for (const speaker of ["elder", "A"]) {
      assert.equal(proposals.getTransitionProposalReason({
        currentTopicId: DISCUSSION_TOPICS[0].id, decisionTimeElapsed: false,
        utterances: [{ speaker, topic_id: DISCUSSION_TOPICS[0].id, text }],
      }), reason);
    }
  });
}

test("caregiver and system statements cannot propose a participant transition or revive an old refusal", () => {
  const topicId = DISCUSSION_TOPICS[0].id;
  for (const speaker of ["caregiver", "B", "ai", "system"]) {
    const utterances = [
      { speaker: "elder", topic_id: topicId, text: "話したくないです。" },
      { speaker, topic_id: topicId, text: "話したくないことがあれば言ってください。" },
    ];
    assert.equal(proposals.getTransitionProposalReason({
      currentTopicId: topicId, decisionTimeElapsed: false, utterances,
    }), null);
    assert.equal(proposals.getTransitionProposalReason({
      currentTopicId: topicId, decisionTimeElapsed: true, utterances,
    }), "base_time_elapsed");
  }
});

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
    console: { info() {}, warn() {} }, sessionRef: { current: old }, sttEnabledRef: { current: true },
    currentTopic: DISCUSSION_TOPICS[3], currentTopicIndex: 3,
    setStatusText() {}, sendAudioChunkToStt: () => new Promise(resolve => { finish = resolve; }),
    normalizeSpeaker: value => value,
    async addUtterance(id, speaker, text) { saved.push({ id, speaker, text }); return { id: "saved-old" }; },
    markTopicInteractionStarted() { updates.push("timer"); }, setUtterances() { updates.push("log"); },
    setUtteranceTotal() { updates.push("count"); }, markSessionUsed() { updates.push("used"); },
    setAudioInputError() { updates.push("error"); },
  };
  componentFunctions(page, ["handleVoiceAudioChunk"], g);
  const run = g.handleVoiceAudioChunk({ blob: new Blob([new Uint8Array(1024)]), speaker: "elder", startedAt: 0, endedAt: 1000 }, "local_voice");
  g.sessionRef.current = { ...sessionAt(0), id: "new-session" };
  finish({ transcript: "前の参加者の発言" }); await run;
  assert.equal(saved[0].id, old.id);
  assert.deepEqual(updates, []);
});

test("a late manual save cannot add an old participant's utterance to the new log", async () => {
  let finish;
  const updates = [];
  const old = sessionAt(3);
  const g = {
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
