import assert from "node:assert/strict";
import { test } from "node:test";
import { componentFunctions } from "./test-helpers/component-functions.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const page = "app/session/page.tsx";
const roles = { elder: { status: "disconnected", ready: false }, caregiver: { status: "disconnected", ready: false } };

function pcFixture({ rejectActivation = false } = {}) {
  const old = { id: "old-session", participant_code: "OLD", ended_at: null };
  const created = { id: "new-session", participant_code: "NEW", ended_at: null };
  const activated = [], statuses = [];
  const g = {
    stereoInputRef: { current: null }, microphoneModeRef: { current: "smartphone" },
    busyAction: null, sessionRef: { current: old }, window: { confirm: () => true, localStorage: { setItem() {} } },
    STORAGE_KEY: "session", router: { replace() {} },
    stopVoiceAudioInput() {}, createOpeningPrompt: () => ({}), setPromptPanel() {},
    async discardUnusedSession() {}, async startSession() { return created; }, async cancelActiveAiSpeechPlayback() {},
    applyFreshSession(session) { g.sessionRef.current = session; },
    async activateFixedRemoteMics(id) { activated.push(id); if (rejectActivation) throw new Error("offline"); return { sessionMatches: true, roles }; },
    emptyFixedRemoteMicStatus: () => ({ sessionMatches: false, roles }),
    setRemoteMicSessionMatches(value) { g.matches = value; }, setRemoteMicStatuses() {}, setRemoteMicConnecting() {},
    setStatusText(value) { statuses.push(value); }, setBusyAction() {}, showTemporaryErrorPrompt(value) { g.notice = value; },
  };
  componentFunctions(page, ["handleNewSession", "handleConnectRemoteMics"], g);
  return { g, old, created, activated, statuses };
}

test("creating a new dialogue redirects the phones immediately, before dialogue start", async () => {
  const f = pcFixture(); await f.g.handleNewSession();
  assert.deepEqual(f.activated, ["new-session"]);
  assert.equal(f.g.matches, true);
  assert.equal(f.g.sessionRef.current.id, "new-session");
});

test("an already-started dialogue can reclaim the phones without restarting its timer or questions", async () => {
  const f = pcFixture(); f.g.sessionRef.current.dialogue_started_at = "started";
  assert.equal(await f.g.handleConnectRemoteMics(), true);
  assert.deepEqual(f.activated, ["old-session"]);
});

test("an activation failure is visible and is not overwritten by a saved status", async () => {
  const f = pcFixture({ rejectActivation: true }); await f.g.handleNewSession();
  assert.equal(f.g.matches, false); assert.ok(f.g.notice);
  assert.equal(f.statuses.at(-1), "接続エラー");
});

for (const active of [null, { sessionId: "other-session", dialogueStartedAt: null, roles: {} }]) {
  test(`a status for ${active ? "another dialogue" : "no dialogue"} cannot appear connected`, async () => {
    const g = { Date, fetchJsonResponse: async () => ({ response: { ok: true }, data: { active } }),
      emptyFixedRemoteMicStatus: () => ({ sessionMatches: false, roles }), toFixedRemoteMicStatus() { throw new Error("wrong destination must not be serialized"); } };
    componentFunctions(page, ["fetchFixedRemoteMicStatus"], g);
    assert.equal((await g.fetchFixedRemoteMicStatus("new-session")).sessionMatches, false);
  });
}

test("switching the active dialogue routes both roles and the saved transcript to the new log only", async () => {
  let active = { sessionId: "old-session", participantCode: "OLD", mode: "experiment", endedAt: null };
  const saved = [], heartbeats = [];
  const now = new Date();
  const load = tsLoader({
    "lib/remote-mic/active-session-db.ts": {
      async getFixedRemoteMicActiveSession() { return active; },
      async setFixedRemoteMicActiveSession(id) { active = { ...active, sessionId: id, participantCode: "NEW" }; return { ok: true, active }; },
    },
    "lib/remote-mic/fixed-role-state-db.ts": {
      getFixedRemoteMicRoleStates: async () => roles,
      recordFixedRemoteMicHeartbeat: async ({ sessionId, role }) => { heartbeats.push({ sessionId, role }); return {}; },
    },
    "lib/ai/speech-state.ts": { getAiSpeechState: async () => null },
    "lib/prisma.ts": { prisma: {
      async $transaction(run) { return run(this); },
      async $queryRaw() { return []; },
      session: { findUnique: async () => ({ id: active.sessionId, condition: "mvp", startedAt: now, dialogueStartedAt: null,
        currentTopicId: "current_life_values", currentTopicIndex: 0 }) },
      sessionUtterance: {
        findFirst: async () => null,
        findMany: async ({ where }) => where.speaker ? [] : saved.filter(row => row.sessionId === where.sessionId),
        count: async ({ where }) => saved.filter(row => row.sessionId === where.sessionId).length,
        create: async ({ data }) => { const row = { ...data, id: `u-${saved.length}`, createdAt: now, updatedAt: now }; saved.push(row); return row; },
      },
    } },
  });
  const activate = load("app/api/remote-mic/fixed/active/route.ts").POST;
  const current = load("app/api/remote-mic/fixed/current/route.ts").GET;
  const save = load("app/api/remote-mic/realtime/transcript/route.ts").POST;
  const detail = load("app/api/session/[id]/route.ts").GET;
  const post = (path, body) => new Request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await activate(post("/api/remote-mic/fixed/active", { sessionId: "new-session" }))).status, 200);
  for (const role of ["elder", "caregiver"]) {
    const response = await current(new Request(`http://localhost/api/remote-mic/fixed/current?role=${role}`));
    assert.equal((await response.json()).active.sessionId, "new-session");
  }
  assert.deepEqual(heartbeats.map(row => row.sessionId), ["new-session", "new-session"]);
  const transcript = { role: "elder", streamId: "stream", transcriptId: "utterance", captureEpoch: 1, blockedAtCapture: false, startedAt: now.toISOString(), endedAt: now.toISOString(), text: "今日はよく晴れています", provider: "local-whisper" };
  assert.equal((await save(post("/api/remote-mic/realtime/transcript", { ...transcript, sessionId: "old-session" }))).status, 409);
  assert.equal((await save(post("/api/remote-mic/realtime/transcript", { ...transcript, sessionId: "new-session" }))).status, 200);
  const result = await detail(new Request("http://localhost/api/session/new-session"), { params: Promise.resolve({ id: "new-session" }) });
  const json = await result.json();
  assert.equal(json.utterance_count, 1); assert.equal(json.utterances[0].text, transcript.text);
  assert.equal(saved[0].sessionId, "new-session"); assert.equal(saved.some(row => row.sessionId === "old-session"), false);
});
