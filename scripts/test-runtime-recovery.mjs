import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

const load = tsLoader();
const { fetchJsonResponse, RequestTimeoutError } = load("lib/client/fetch-json.ts");
const { waitForPendingTranscriptions, withTranscriptDrain } = load("lib/remote-mic/wait-for-transcripts.ts");
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const stage of ["headers", "body"]) {
  test(`a stalled HTTP ${stage} is bounded and releases the caller`, async () => {
    const old = globalThis.fetch;
    globalThis.fetch = async () => stage === "headers" ? new Promise(() => {}) : { json: () => new Promise(() => {}) };
    try { await assert.rejects(fetchJsonResponse("/test", {}, 5), error => error instanceof RequestTimeoutError); }
    finally { globalThis.fetch = old; }
  });
}

test("an already-cancelled operation never starts another HTTP request", async () => {
  const old = globalThis.fetch; let calls = 0; globalThis.fetch = async () => { calls++; };
  const controller = new AbortController(); controller.abort();
  try { await assert.rejects(fetchJsonResponse("/test", { signal: controller.signal }), { name: "AbortError" }); assert.equal(calls, 0); }
  finally { globalThis.fetch = old; }
});

test("a stalled drain refresh cannot bypass the overall timeout", async () => {
  await assert.rejects(waitForPendingTranscriptions({ pendingCount: () => 1, isCurrent: () => true,
    refresh: () => new Promise(() => {}), timeoutMs: 5 }), /完了を確認できません/);
});

for (const failedRun of [false, true]) {
  test(`the drain release retries a lost response after ${failedRun ? "operation failure" : "success"}`, async () => {
    const old = globalThis.fetch; let finishes = 0;
    let requestId;
    globalThis.fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (body?.action === "start") { requestId = body.requestId; return Response.json({ status: "started" }); }
      if (body?.action === "finish") { if (++finishes === 1) throw new Error("lost response"); return Response.json({ ok: true }); }
      return Response.json({ drain: { requestId, pending: false } });
    };
    try {
      const run = () => withTranscriptDrain({ sessionId: "s", isCurrent: () => true, onPending() {},
        async run() { if (failedRun) throw new Error("operation failed"); return "done"; } });
      if (failedRun) await assert.rejects(run, /operation failed/); else assert.equal(await run(), "done");
      assert.equal(finishes, 2);
    } finally { globalThis.fetch = old; }
  });
}

test("a disconnected phone gives an actionable error and the pause is released", async () => {
  const old = globalThis.fetch; let requestId, released = false;
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (body?.action === "start") { requestId = body.requestId; return Response.json({ status: "started" }); }
    if (body?.action === "finish") { released = true; return Response.json({ ok: true }); }
    return Response.json({ drain: { requestId, pending: true, unavailableRoles: ["elder"] } });
  };
  try { await assert.rejects(withTranscriptDrain({ sessionId: "s", isCurrent: () => true, onPending() {}, run: async () => assert.fail("must not skip unresolved speech") }), /本人用.*再接続/); assert.equal(released, true); }
  finally { globalThis.fetch = old; }
});

function drainClient({ pending = false } = {}) {
  const target = { sessionId: "s", role: "elder" };
  const saved = [], acknowledgements = [];
  const finals = new Map();
  if (pending) finals.set("key", { session: target, text: "保存待ちの発話", saveAttempts: 5, streamId: "stream", transcriptId: "clip", captureEpoch: 1 });
  const g = {
    console: { warn() {}, info() {} }, Date,
    remoteMicRef: { current: target }, transcriptDrainRef: { current: null },
    micStateRef: { current: "idle" }, micPhaseRef: { current: "error" },
    stoppedWithPendingRef: { current: null }, finalSaveInFlightRef: { current: new Set() },
    pendingFinalByTranscriptRef: { current: finals }, MAX_FINAL_SAVE_RETRY_COUNT: 5, FINAL_SAVE_TIMEOUT_MS: 10, FINAL_SAVE_RETRY_MS: 1,
    localCaptureRef: { current: null }, localQueueRef: { current: { resume() {} } },
    window: { setTimeout, clearTimeout },
    readTranscriptDrain: async () => ({ requestId: "request", pending: true }),
    setCaptureDraining() {}, hasPendingTranscriptions: () => finals.size > 0,
    async acknowledgeTranscriptDrain(sessionId, requestId, role) { acknowledgements.push(role); return true; },
    async fetchJsonResponse(url, init) { saved.push(JSON.parse(init.body)); return { response: { ok: true }, data: { outcome: "created" } }; },
    setPendingFinalCount() {}, broadcastFinalTranscript() {}, discardLiveTranscript() {}, setError() {},
  };
  componentFunctions("app/mic/remote-mic-client.tsx", ["checkTranscriptDrain", "retryExhaustedFinalTranscripts", "saveFinalTranscriptWithRetry"], g);
  return { g, target, finals, saved, acknowledgements };
}

test("idle/error phones acknowledge an empty queue instead of blocking topic changes", async () => {
  const f = drainClient(); await f.g.checkTranscriptDrain(f.target);
  assert.deepEqual(f.acknowledgements, ["elder"]);
});

test("a new boundary retries exhausted saves, then acknowledges only after persistence", async () => {
  const f = drainClient({ pending: true });
  await f.g.checkTranscriptDrain(f.target); await tick(); await f.g.checkTranscriptDrain(f.target);
  assert.equal(f.saved.length, 1); assert.equal(f.saved[0].text, "保存待ちの発話");
  assert.equal(f.finals.size, 0); assert.deepEqual(f.acknowledgements, ["elder"]);
});

test("overlapping save retries do not send the same pending final concurrently", async () => {
  const f = drainClient({ pending: true }); let finish;
  f.g.fetchJsonResponse = () => new Promise(resolve => { finish = resolve; });
  const first = f.g.saveFinalTranscriptWithRetry("key", {});
  await f.g.saveFinalTranscriptWithRetry("key", {});
  assert.equal(f.finals.get("key").saveAttempts, 6);
  finish({ response: { ok: true }, data: { outcome: "existing" } }); await first;
  assert.equal(f.finals.size, 0); assert.equal(f.g.finalSaveInFlightRef.current.size, 0);
});

function leaseFixture() {
  let row;
  const roles = { elder: { captureState: "idle", realtimeConnected: false, lastSeenAt: new Date().toISOString() }, caregiver: { captureState: "idle", realtimeConnected: false, lastSeenAt: new Date().toISOString() } };
  const module = tsLoader({
    "lib/prisma.ts": { prisma: { remoteMicTranscriptDrain: {
      findUnique: async () => row,
      createMany: async ({ data }) => { if (row) return { count: 0 }; row = { ...data }; return { count: 1 }; },
      updateMany: async ({ where, data }) => {
        if (!row || (where.requestId && where.requestId !== row.requestId) || (where.expiresAt?.gt && row.expiresAt <= where.expiresAt.gt) ||
          (where.expiresAt?.lte && row.expiresAt > where.expiresAt.lte)) return { count: 0 };
        Object.assign(row, data); return { count: 1 };
      },
      deleteMany: async ({ where }) => { if (row?.requestId === where.requestId) row = null; },
    } } },
    "lib/remote-mic/active-session-db.ts": { getFixedRemoteMicActiveSession: async () => ({ sessionId: "s" }) },
    "lib/remote-mic/fixed-role-state-db.ts": { getFixedRemoteMicRoleStates: async () => roles },
  })("lib/remote-mic/transcript-drain-db.ts");
  return { module, roles, row: () => row };
}

test("an abandoned pause expires and an active owner can renew it without another owner taking it", async () => {
  const f = leaseFixture(); await f.module.startTranscriptDrain("s", "owner");
  assert.ok(f.row().expiresAt.getTime() - Date.now() <= 90000);
  assert.equal(await f.module.renewTranscriptDrain("s", "other"), false);
  f.row().expiresAt = new Date(Date.now() + 1000);
  assert.equal(await f.module.renewTranscriptDrain("s", "owner"), true);
  assert.ok(f.row().expiresAt.getTime() - Date.now() > 80000);
  f.row().expiresAt = new Date(Date.now() - 1);
  assert.equal(await f.module.getTranscriptDrain("s"), null);
  assert.equal(await f.module.renewTranscriptDrain("s", "owner"), false);
});

test("pending disconnected roles are reported rather than silently dropped", async () => {
  const f = leaseFixture(); f.roles.elder = { captureState: "error", realtimeConnected: false, lastSeenAt: new Date(Date.now() - 60000).toISOString() };
  await f.module.startTranscriptDrain("s", "owner");
  const drain = await f.module.getTranscriptDrain("s");
  assert.equal(drain.pending, true); assert.equal(drain.unavailableRoles[0], "elder");
});

function eventFixture({ delayed = false, fail = false } = {}) {
  const subscribers = new Set(); let resolveSnapshot;
  const snapshot = delayed ? new Promise(resolve => { resolveSnapshot = resolve; }) : fail ? Promise.reject(new Error("db unavailable")) : Promise.resolve(null);
  const module = tsLoader({
    "lib/ai/speech-state.ts": { getAiSpeechState: () => snapshot, subscribeAiSpeechEvents: fn => { subscribers.add(fn); return () => subscribers.delete(fn); } },
    "lib/remote-mic/active-session-db.ts": { getFixedRemoteMicActiveSession: async () => ({ sessionId: "s", endedAt: null }) },
    "lib/remote-mic/fixed-role-state-db.ts": { getFixedRemoteMicRoleStates: async () => ({}) },
  })("app/api/ai/speech-state/stream/route.ts");
  return { module, subscribers, resolve: () => resolveSnapshot?.(null) };
}

test("closing the event stream during snapshot lookup releases subscriptions without a late enqueue", async () => {
  const f = eventFixture({ delayed: true }); const controller = new AbortController();
  const response = await f.module.GET(new Request("http://localhost/stream?sessionId=s", { signal: controller.signal }));
  const reader = response.body.getReader(); controller.abort(); controller.abort();
  f.resolve(); await tick(); assert.equal(f.subscribers.size, 0); assert.equal((await reader.read()).done, true);
});

test("consumer cancellation releases event listeners and tolerates subsequent abort", async () => {
  const f = eventFixture(); const controller = new AbortController();
  const response = await f.module.GET(new Request("http://localhost/stream?sessionId=s", { signal: controller.signal }));
  await response.body.cancel(); controller.abort(); await tick(); assert.equal(f.subscribers.size, 0);
});

test("a failed initial snapshot does not break subsequent live events", async () => {
  const f = eventFixture({ fail: true }); const controller = new AbortController();
  const response = await f.module.GET(new Request("http://localhost/stream?sessionId=s", { signal: controller.signal }));
  await tick(); const reader = response.body.getReader();
  for (const subscriber of f.subscribers) subscriber({ sessionId: "s", type: "transcript.final", text: "test" });
  const result = await reader.read(); assert.match(new TextDecoder().decode(result.value), /transcript.final/);
  controller.abort(); assert.equal(f.subscribers.size, 0);
});
