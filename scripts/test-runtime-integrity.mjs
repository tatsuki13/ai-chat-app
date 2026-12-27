import assert from "node:assert/strict";
import { test } from "node:test";
import { componentFunctions } from "./test-helpers/component-functions.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const nonverbalSignals = tsLoader()("lib/client/nonverbal/session-signals.ts");

const page = "app/session/page.tsx", practice = "app/session/practice/page.tsx";
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test("manual additions, edits and deletions are blocked during final minutes generation", async () => {
  const g = { ...nonverbalSignals, performance: globalThis.performance, session: { id: "s" }, sessionRef: { current: { id: "s" } }, completionState: "generating_minutes", draft: "追記",
    addUtterance: () => assert.fail("must not save"), updateUtterance: () => assert.fail("must not edit"), deleteUtterance: () => assert.fail("must not delete") };
  componentFunctions(page, ["handleSubmit", "handleUpdateUtterance", "handleDeleteUtterance"], g);
  await g.handleSubmit({ preventDefault() {} });
  await assert.rejects(g.handleUpdateUtterance("u", "変更"), /編集できません/);
  await assert.rejects(g.handleDeleteUtterance("u"), /編集できません/);
});

test("completed minutes navigate immediately without optional developer information", async () => {
  const navigations = [], operations = [];
  const g = { ...nonverbalSignals, performance: globalThis.performance, crypto: globalThis.crypto, session: { id: "s" }, completionState: "active", currentTopic: { id: "t", slot_name: "t", title: "t" },
    stopVoiceAudioInput() {}, setCompletionState() {}, setBusyAction() {}, setCompletionError() {}, setStatusText() {},
    cancelActiveAiSpeechPlayback: async () => { operations.push('cancel'); },
    withPersistedConversation: async (id, run) => { operations.push('drain'); return run(); }, postJson: async () => ({ session: { id: "s" }, final_minutes: { id: "m" } }),
    stereoInputRef: { current: null }, setStereoInfo() {}, setStereoListening() {}, setSession() {}, setFinalMinutes() {}, dialogueTimerRef: { current: { setRunning() {} } }, publishTimerSnapshot() {},
    refreshDeveloperSlotStates: () => new Promise(() => {}), router: { push: path => navigations.push(path) }, TranscriptDrainError: class extends Error {} };
  componentFunctions(page, ["completeSession"], g);
  await g.completeSession();
  assert.deepEqual(operations, ['cancel', 'drain']);
  assert.deepEqual(navigations, ["/minutes?sessionId=s&view=confirm"]);
});

for (const stage of ["release", "resume", "log"]) {
  test(`old playback cannot clear new playback while awaiting ${stage}`, async () => {
    const gate = deferred(); let waiting = false;
    const g = { ...nonverbalSignals, performance: globalThis.performance, crypto: globalThis.crypto, Date, console: { warn() {} },
      sessionRef: { current: { id: "old" } }, aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null }, pendingSpokenContentRef: { current: null },
      setRetryableSpokenContent() {}, setPlaybackControlValue(v) { g.activePlaybackControlRef.current = v; }, setPlaybackPhase() {},
      microphoneModeRef: { current: "smartphone" }, endPushToTalk() {}, withPersistedConversation: async (id, run) => run(), setRemoteMicControlNotice() {},
      updateAiSpeechState: async ({ action }) => { if (stage === "release" && action === "end") { waiting = true; await gate.promise; } return { state: { revision: 1 } }; },
      getAiSpeechStateRevision: data => data.state.revision, getConnectedRemoteMicRoles: () => ["elder"],
      waitForRemoteMicCaptureState: async ({ captureState }) => { if (stage === "resume" && captureState === "listening") { waiting = true; await gate.promise; } return { ok: true }; },
      getSpeechPlayer: () => ({ play: async () => ({ status: "completed", startedAt: null, endedAt: new Date().toISOString(), errorCode: null }) }),
      showTemporaryErrorPrompt() {}, showRemoteMicControlError() {}, TranscriptDrainError: class extends Error {}, schedulePendingSpokenContent() {},
      logAiSpeechPlayback: async () => { if (stage === "log") { waiting = true; await gate.promise; } },
    };
    componentFunctions(page, ["playSpokenContent"], g);
    const old = g.playSpokenContent({ contentType: "question", text: "古い質問" }); await tick(); assert.ok(waiting);
    g.sessionRef.current = { id: "new" }; g.aiSpeechPlaybackRef.current = { playbackId: "new-playback" }; g.activePlaybackControlRef.current = { playbackId: "new-playback" };
    gate.resolve(); await old;
    assert.equal(g.aiSpeechPlaybackRef.current.playbackId, "new-playback"); assert.equal(g.activePlaybackControlRef.current.playbackId, "new-playback");
  });
}

for (const change of ["session", "stop", "newer-playback", "none"]) {
  test(`microphone suppression verifies its owner after resuming audio: ${change}`, async () => {
    const gate = deferred(), gains = [], notifications = [];
    const context = { state: "suspended", currentTime: 0, async resume() { await gate.promise; this.state = "running"; } };
    const g = { ...nonverbalSignals, performance: globalThis.performance, console: { warn() {} }, connectionGenerationRef: { current: 1 }, latestAiSpeechRevisionRef: { current: 1 },
      manuallyStoppedRef: { current: false }, fullyStoppedRef: { current: false }, sessionEndedRef: { current: false },
      activeAiSpeechPlaybackIdRef: { current: null }, captureBlockedRef: { current: false },
      remoteMicRef: { current: { sessionId: "old", role: "elder" } }, micPhaseRef: { current: "listening" }, micStateRef: { current: "streaming" },
      audioContextRef: { current: context }, captureGainNodeRef: { current: { gain: { setValueAtTime: v => gains.push(v) } } },
      transcriptDrainRef: { current: null }, localCaptureRef: { current: { setPaused() {} } }, recordingActiveRef: { current: true }, startInFlightRef: { current: false },
      fixedRoleRef: { current: "elder" }, clearAiSpeechReleaseTimer() {}, setMicPhaseValue() {}, setAiSpeechLabel() {}, setServerLabel() {}, setConnectionLabel() {}, setError() {},
      updateFixedMicState: async (...args) => notifications.push(args),
    };
    componentFunctions("app/mic/remote-mic-client.tsx", ["suppressCaptureForAiSpeech", "setCaptureGain"], g);
    const run = g.suppressCaptureForAiSpeech({ sessionId: "old", playbackId: "old-playback", revision: 1 }); await tick();
    if (change === "session") { g.connectionGenerationRef.current++; g.remoteMicRef.current = { sessionId: "new", role: "elder" }; }
    if (change === "stop") g.manuallyStoppedRef.current = true;
    if (change === "newer-playback") { g.latestAiSpeechRevisionRef.current = 2; g.activeAiSpeechPlaybackIdRef.current = "new-playback"; }
    gate.resolve(); await run;
    if (change === "none") {
      assert.deepEqual(gains, [0]); assert.equal(notifications.length, 1); assert.equal(notifications[0][0].captureState, "suppressed");
    } else { assert.deepEqual(gains, []); assert.deepEqual(notifications, []); }
  });
}

const disconnected = () => ({ elder: { status: "disconnected", ready: false }, caregiver: { status: "disconnected", ready: false } });
for (const stage of ["headers", "body"]) {
  test(`practice mute preparation exits when HTTP ${stage} stalls`, async () => {
    const { fetchJsonResponse } = tsLoader()("lib/client/fetch-json.ts");
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => stage === "headers" ? new Promise(() => {}) : { json: () => new Promise(() => {}) };
    try {
      const g = { ...nonverbalSignals, performance: globalThis.performance, Date, fetchJsonResponse, REMOTE_MIC_CONTROL_STATE_TIMEOUT_MS: 10, REMOTE_MIC_CONTROL_STATE_POLL_MS: 1,
        emptyRemoteMicStatuses: disconnected, sleep: async () => {} };
      componentFunctions(practice, ["fetchFixedRemoteMicStatus", "waitForRemoteMicCaptureState"], g);
      const result = await g.waitForRemoteMicCaptureState({ sessionId: "s", targetRoles: ["elder"], captureState: "suppressed" });
      assert.equal(result.ok, false); assert.equal(result.reason, "state_update_failed");
    } finally { globalThis.fetch = previousFetch; }
  });
}

for (const sessionId of ["other-session", "practice-session"]) {
  test(`practice status verifies the requested session: ${sessionId}`, async () => {
    const roles = { elder: { status: "connected", ready: true }, caregiver: { status: "connected", ready: true } };
    const g = { ...nonverbalSignals, performance: globalThis.performance, fetchJsonResponse: async () => ({ response: { ok: true }, data: { active: { sessionId, endedAt: null, roles } } }),
      normalizeRemoteMicStatuses: r => r, emptyRemoteMicStatuses: disconnected };
    componentFunctions(practice, ["fetchFixedRemoteMicStatus"], g);
    const status = await g.fetchFixedRemoteMicStatus("practice-session");
    assert.equal(status.roles.elder.ready, sessionId === "practice-session");
  });
}

const row = (id, text) => ({ id, speaker: "elder", text, updatedAt: new Date(0), topicId: "t", topicIndex: 0, startMs: 0, endMs: 10 });
function minutesFixture({ classificationError } = {}) {
  const live = [row("u1", "最初の発言")], gate = deferred(), saved = [], lockOrder = [];
  const session = { id: "s", participantCode: "test", condition: "mvp", startedAt: new Date(0), dialogueStartedAt: new Date(0), endedAt: null };
  const db = { async $transaction(run) { return run(db); }, async $queryRaw() { lockOrder.push("lock"); return []; },
    aIActionEvent: { findFirst: async () => null, findUnique: async () => null },
    sessionUtterance: { findMany: async () => { lockOrder.push("read"); return live.map(r => ({ ...r })); } },
    session: { findUnique: async () => session, update: async ({ data }) => Object.assign(session, data) },
  };
  const helper = tsLoader({ "lib/prisma.ts": { prisma: db } })("lib/server/conversation-write.ts");
  let generating = false;
  const g = { ...nonverbalSignals, performance: globalThis.performance, ...helper, prisma: db, Date, console: { error() {} },
    FINAL_MINUTES_ACTION_TYPE: "FINAL_MINUTES_REQUEST", FINAL_MINUTES_PROCESSING_TIMEOUT_MS: 180000,
    keepAiRequestLeaseAlive: () => () => {},
    sharedContextEnabled: () => false,
    withLlmTrace: (_context, run) => run(),
    NextResponse: { json: (body, init) => Response.json(body, init) }, requiredString: v => typeof v === "string" ? v.trim() : "", optionalString: v => v,
    claimFinalMinutesRequest: async () => ({ status: "claimed" }), updateSlotsForAllTopics: async () => { if (classificationError) throw new Error(classificationError); return { updated: [], results: [] }; },
    getSessionContext: async () => ({ session: { ...session, utterances: live.map(r => ({ ...r })) }, utterances: live.map(r => ({ ...r })), slotStates: [], subSlotStates: [] }),
    generateFinalMinutes: async () => { generating = true; await gate.promise; return { markdown: "test", json: {} }; },
    saveFinalMinutes: async (id, minutes, tx) => { assert.equal(tx, db); lockOrder.push("save"); saved.push(minutes); return { id: "m", ...minutes, createdAt: new Date() }; },
    logAIIntervention: async () => {}, completeFinalMinutesRequest: async () => {}, failFinalMinutesRequest: async () => {},
  };
  componentFunctions("app/api/ai/final-minutes/route.ts", ["POST"], g);
  return { live, gate, session, saved, lockOrder, generating: () => generating,
    run: () => g.POST(new Request("http://localhost/api/ai/final-minutes", { method: "POST", body: JSON.stringify({ session_id: "s", request_id: "r", finalize: true }) })) };
}

for (const change of ["add", "edit", "delete", "none"]) {
  test(`final minutes checks its input snapshot before saving: ${change}`, async () => {
    const f = minutesFixture(); const run = f.run(); await tick(); assert.ok(f.generating());
    if (change === "add") f.live.push(row("u2", "追記"));
    if (change === "edit") f.live[0].text = "変更";
    if (change === "delete") f.live.pop();
    f.gate.resolve(); const response = await run;
    assert.equal(response.status, change === "none" ? 200 : 409);
    assert.equal(f.saved.length, change === "none" ? 1 : 0);
    assert.equal(Boolean(f.session.endedAt), change === "none");
    const locked = f.lockOrder.indexOf("lock");
    assert.ok(locked >= 0); assert.equal(f.lockOrder[locked + 1], "read");
  });
}

test("ended conversations reject late utterance mutations under the session lock", async () => {
  const db = { async $transaction(run) { return run(db); }, async $queryRaw() {}, session: { findUnique: async () => ({ endedAt: new Date() }) } };
  const helper = tsLoader({ "lib/prisma.ts": { prisma: db } })("lib/server/conversation-write.ts");
  await assert.rejects(helper.withConversationLock("s", async tx => { await helper.assertConversationOpen(tx, "s"); assert.fail("must not write"); }), e => e.status === 409);
});

for (const method of ["POST", "PATCH", "DELETE"]) {
  for (const ended of [false, true]) {
    test(`utterance ${method} checks session state under the same lock as minutes: ended=${ended}`, async () => {
      const operations = [];
      const utterance = { ...row("u", "発言"), sessionId: "s", createdAt: new Date(0), updatedAt: new Date(0) };
      const db = { async $transaction(run) { return run(db); }, async $queryRaw() { operations.push("lock"); },
        session: { findUnique: async () => ({ startedAt: new Date(0), dialogueStartedAt: new Date(0), endedAt: ended ? new Date() : null }) },
        sessionUtterance: {
          findUnique: async () => utterance,
          create: async () => { operations.push("write"); return utterance; },
          update: async () => { operations.push("write"); return utterance; },
          delete: async () => { operations.push("write"); },
        },
      };
      const load = tsLoader({ "lib/prisma.ts": { prisma: db }, "lib/acp-store.ts": { resetSlotProcessingAfterUtteranceChange: async () => {} } });
      const route = load(method === "POST" ? "app/api/utterance/route.ts" : "app/api/utterance/[id]/route.ts");
      const response = await route[method](new Request("http://localhost/api/utterance", { method,
        ...(method !== "DELETE" ? { body: JSON.stringify(method === "PATCH" ? { text: "発言" } : { session_id: "s", speaker: "elder", text: "発言" }) } : {}),
      }), { params: Promise.resolve({ id: "u" }) });
      assert.equal(response.status, ended ? 409 : 200);
      assert.deepEqual(operations, ended ? ["lock"] : ["lock", "write"]);
    });
  }
}


test("incomplete classification cannot generate, save, or finalize minutes", async () => {
  const f = minutesFixture({ classificationError: "slot_classification_incomplete:current_life_values" });
  const response = await f.run();
  assert.equal(response.status, 500);
  assert.equal(f.generating(), false);
  assert.equal(f.saved.length, 0);
  assert.equal(f.session.endedAt, null);
});
