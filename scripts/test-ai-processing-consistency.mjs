import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return value.some(c => matches(row, c));
    if (key === "AND") return value.every(c => matches(row, c));
    const actual = row[key];
    if (value instanceof Date) return actual?.getTime() === value.getTime();
    if (!value || typeof value !== "object") return actual === value;
    if ("in" in value) return value.in.includes(actual);
    if ("not" in value) return actual !== value.not;
    if ("lt" in value) return actual < value.lt;
    if ("gt" in value) return actual > value.gt;
    if ("gte" in value && !value.path) return actual >= value.gte;
    if (value.path) return actual?.[value.path[0]] >= value.gte;
    return true;
  });
}

function finalMinutesFixture(failure, { pause = false, shared = false } = {}) {
  let failAt = failure, calls = 0, inTransaction = false, sharedCalls = 0, slotCalls = 0;
  let release;
  const generation = new Promise(resolve => { release = resolve; });
  let state = { session: { id: "s", participantCode: "test", startedAt: new Date(0), dialogueStartedAt: new Date(0), endedAt: null }, minutes: [], logs: [], events: [] };
  const db = {
    async $transaction(run) {
      const before = structuredClone(state); inTransaction = true;
      let result;
      try { result = await run(db); } catch (e) { state = before; throw e; } finally { inTransaction = false; }
      if (failAt === "commit-ack" && state.events.some(r => r.result === "completed")) throw new Error("commit acknowledgement lost");
      return result;
    },
    async $executeRaw() {}, async $queryRaw() {},
    session: { update: async ({ data }) => { assert.ok(inTransaction); Object.assign(state.session, data); return { ...state.session }; } },
    sessionUtterance: { findMany: async () => [] },
    finalMinute: { create: async ({ data }) => {
      assert.ok(inTransaction); if (failAt === "minutes") throw new Error("minutes save failed");
      const row = { id: "m", ...data, createdAt: new Date() }; state.minutes.push(row); return row;
    } },
    aIInterventionLog: { create: async ({ data }) => {
      assert.ok(inTransaction); if (failAt === "log") throw new Error("log save failed"); state.logs.push(data); return data;
    } },
    aIActionEvent: {
      findUnique: async ({ where }) => state.events.find(r => r.id === where.id) ?? null,
      findFirst: async ({ where }) => state.events.find(r => matches(r, where)) ?? null,
      create: async ({ data }) => { const row = { ...data, createdAt: new Date() }; state.events.push(row); return row; },
      update: async ({ where, data }) => {
        assert.ok(inTransaction); if (failAt === "completion" && data.result === "completed") throw new Error("completion save failed");
        const row = state.events.find(r => r.id === where.id); Object.assign(row, data); return row;
      },
      updateMany: async ({ where, data }) => {
        const rows = state.events.filter(r => matches(r, where)); rows.forEach(r => Object.assign(r, data)); return { count: rows.length };
      },
    },
  };
  const load = tsLoader({
    "lib/prisma.ts": { prisma: db },
    "lib/acp-store.ts": {
      getSessionContext: async () => ({ session: { ...state.session, utterances: [] }, utterances: [], slotStates: [], subSlotStates: [] }),
      saveFinalMinutes: async (sessionId, minutes, tx) => { assert.equal(tx, db); return tx.finalMinute.create({ data: { sessionId, ...minutes } }); },
    },
    "lib/ai/index.ts": { generateFinalMinutes: async () => {
      calls++; if (pause) await generation;
      if (failAt === "partial") throw Object.assign(new Error("一部のテーマを再試行してください"), { name: "MinutesIncompleteError" });
      return { markdown: "完成した議事録", json: {} };
    } },
    "lib/server/slot-processing.ts": { updateSlotsForAllTopics: async () => { slotCalls++; return { updated: [], results: [] }; } },
    "lib/ai/shared-context-config.ts": { sharedContextEnabled: () => shared },
    "lib/server/shared-dialogue-background.ts": { ensureSharedDialogueCurrent: async () => {
      sharedCalls++;
      if (failAt === "shared-pending") throw Object.assign(new Error("shared_analysis_incomplete"), { name: "SharedDialogueError" });
    } },
  });
  const { POST } = load("app/api/ai/final-minutes/route.ts");
  return { state: () => state, calls: () => calls, slotCalls: () => slotCalls, sharedCalls: () => sharedCalls, release, allowSuccess() { failAt = null; },
    run: (id = "r") => POST(new Request("http://localhost/api/ai/final-minutes", { method: "POST", body: JSON.stringify({ session_id: "s", request_id: id, finalize: true }) })) };
}

test("partial theme generation is retryable and cannot finalize or publish an incomplete record", async () => {
  const f = finalMinutesFixture("partial");
  const result = await f.run();
  assert.equal(result.status, 503);
  const body = await result.json();
  assert.equal(body.retryable, true); assert.equal(body.error_code, "minutes_incomplete");
  assert.equal(f.state().minutes.length, 0); assert.equal(f.state().session.endedAt, null);
  f.allowSuccess(); assert.equal((await f.run("retry")).status, 200);
  assert.equal(f.state().minutes.length, 1);
});

test("shared finalization waits for analysis and never writes incomplete minutes or updates question slots", async () => {
  const f = finalMinutesFixture("shared-pending", { shared: true });
  const response = await f.run();
  assert.equal(response.status, 503); assert.equal((await response.json()).error_code, "shared_analysis_incomplete");
  assert.equal(f.calls(), 0); assert.equal(f.slotCalls(), 0); assert.equal(f.sharedCalls(), 1);
  assert.equal(f.state().minutes.length, 0); assert.equal(f.state().session.endedAt, null);
  f.allowSuccess(); assert.equal((await f.run("retry")).status, 200);
  assert.equal(f.calls(), 1); assert.equal(f.slotCalls(), 0); assert.equal(f.sharedCalls(), 2);
  assert.equal(f.state().minutes.length, 1);
});

for (const stage of ["minutes", "log", "completion"]) {
  test(`finalization rolls back entirely when ${stage} fails, then retries without duplicate minutes`, async () => {
    const f = finalMinutesFixture(stage);
    assert.equal((await f.run()).status, 500);
    assert.equal(f.state().minutes.length, 0); assert.equal(f.state().logs.length, 0); assert.equal(f.state().session.endedAt, null);
    assert.equal(f.state().events[0].result, "failed");
    f.allowSuccess(); const result = await f.run("retry"); assert.equal(result.status, 200);
    assert.equal(f.state().minutes.length, 1); assert.equal(f.state().logs.length, 1); assert.ok(f.state().session.endedAt);
    const replay = await f.run("retry"); assert.equal(replay.status, 200); assert.equal((await replay.json()).idempotent_replay, true);
    assert.equal(f.state().minutes.length, 1); assert.equal(f.calls(), 2);
  });
}

test("a late failure notification cannot turn completed minutes back into failed", async () => {
  const f = finalMinutesFixture(); assert.equal((await f.run()).status, 200);
  let result = "completed";
  const g = { Date, console: { warn() {} }, FINAL_MINUTES_ACTION_TYPE: "FINAL_MINUTES_REQUEST", toPrismaJson: v => v, prisma: { aIActionEvent: { updateMany: async ({ where, data }) => {
    if (where.result === result) result = data.result;
  } } } };
  componentFunctions("app/api/ai/final-minutes/route.ts", ["failFinalMinutesRequest"], g);
  await g.failFinalMinutesRequest({ requestId: "r", sessionId: "s", error: new Error("late") }); assert.equal(result, "completed");
});

test("a lost commit acknowledgement returns the already committed minutes without another generation", async () => {
  const f = finalMinutesFixture("commit-ack"); const response = await f.run();
  assert.equal(response.status, 200); assert.equal((await response.json()).idempotent_replay, true);
  assert.equal(f.state().minutes.length, 1); assert.equal(f.state().events[0].result, "completed");
  assert.equal((await f.run()).status, 200); assert.equal(f.calls(), 1);
});

test("a blocked duplicate request does not supersede the legitimate finalization", async () => {
  const f = finalMinutesFixture(null, { pause: true }); const first = f.run(); await new Promise(r => setImmediate(r));
  assert.equal((await f.run("duplicate")).status, 409);
  f.release(); assert.equal((await first).status, 200); assert.equal(f.state().minutes.length, 1);
});

test("a genuinely newer finalization prevents an expired old generation from saving", async () => {
  const f = finalMinutesFixture(null, { pause: true }); const first = f.run(); await new Promise(r => setImmediate(r));
  f.state().events.push({ id: "newer", sessionId: "s", actionType: "FINAL_MINUTES_REQUEST", result: "processing", createdAt: new Date(Date.now() + 1000) });
  f.release(); assert.equal((await first).status, 409); assert.equal(f.state().minutes.length, 0); assert.equal(f.state().session.endedAt, null);
});

function slotFixture() {
  let now = 0, renew;
  class ClockDate extends Date { constructor(value = now) { super(value); } static now() { return now; } }
  let row = { sessionId: "s", topicId: "t", processingStatus: "idle", processingStartedAt: null, updatedAt: new Date(0) };
  const globals = [];
  const db = { async $transaction(run) { return run(db); },
    slotProcessingState: { updateMany: async ({ where, data }) => {
      if (!matches(row, where)) return { count: 0 };
      Object.assign(row, data, { updatedAt: new ClockDate() }); return { count: 1 };
    } }, aIProcessingState: { upsert: async args => { globals.push(args); } },
  };
  const g = { Date: ClockDate, console: { warn() {} }, prisma: db, SLOT_PROCESSING_TIMEOUT_MS: 60000,
    keepProcessingLeaseAlive: fn => { renew = fn; return () => {}; } };
  componentFunctions("lib/server/slot-processing.ts", ["claimSlotProcessingRange", "slotProcessingOwnerWhere", "keepSlotProcessingLeaseAlive", "assertSlotProcessingOwner", "recordSlotProcessingFailure"], g);
  const owner = at => ({ sessionId: "s", topicId: "t", requestedAt: new ClockDate(at), participantCode: null, rangeStartAt: null, rangeEndUtteranceId: "u" });
  return { g, db, globals, row: () => row, time: at => { now = at; }, owner, renew: () => renew() };
}

test("a live slot job renews its lease beyond sixty seconds and blocks a second claim", async () => {
  const f = slotFixture(); assert.equal(await f.g.claimSlotProcessingRange(f.owner(0)), true);
  f.g.keepSlotProcessingLeaseAlive(f.owner(0)); f.time(50000); await f.renew(); f.time(65000);
  assert.equal(await f.g.claimSlotProcessingRange(f.owner(65000)), false);
  assert.equal(f.row().processingStartedAt.getTime(), 0);
});

test("a reclaimed slot job refuses old success, failure and heartbeat writes", async () => {
  const f = slotFixture(); await f.g.claimSlotProcessingRange(f.owner(0)); f.g.keepSlotProcessingLeaseAlive(f.owner(0));
  f.time(65000); assert.equal(await f.g.claimSlotProcessingRange(f.owner(65000)), true);
  await assert.rejects(f.g.assertSlotProcessingOwner(f.db, f.owner(0)), /ownership_lost/);
  await f.g.recordSlotProcessingFailure({ ...f.owner(0), error: new Error("old failed"), stage: "update_slots" });
  f.time(70000); await f.renew();
  assert.equal(f.row().processingStatus, "updating_slots"); assert.equal(f.row().processingStartedAt.getTime(), 65000);
  assert.equal(f.row().updatedAt.getTime(), 65000); assert.equal(f.globals.length, 0);
});

test("the current slot owner still records an actual inference failure", async () => {
  const f = slotFixture(); await f.g.claimSlotProcessingRange(f.owner(0));
  await f.g.recordSlotProcessingFailure({ ...f.owner(0), error: new Error("model failed"), stage: "update_slots" });
  assert.equal(f.row().processingStatus, "failed"); assert.equal(f.globals.length, 1);
});

test("AI request heartbeats preserve metadata and cannot overwrite a completed request", async () => {
  const oldSet = globalThis.setInterval, oldClear = globalThis.clearInterval;
  let callback, cleared = false;
  const timer = { unref() {} };
  globalThis.setInterval = cb => { callback = cb; return timer; };
  globalThis.clearInterval = value => { assert.equal(value, timer); cleared = true; };
  let row = { result: "processing", metadata: { requestId: "r", status: "processing" } }, writes = 0;
  try {
    const { keepAiRequestLeaseAlive } = tsLoader({ "lib/prisma.ts": { prisma: { aIActionEvent: {
      findUnique: async () => row,
      updateMany: async ({ where, data }) => { if (row.result !== where.result) return { count: 0 }; row.metadata = data.metadata; writes++; return { count: 1 }; },
    } } } })("lib/server/processing-lease.ts");
    const stop = keepAiRequestLeaseAlive("r", 90000); callback(); await new Promise(r => setImmediate(r));
    assert.equal(row.metadata.requestId, "r"); assert.ok(row.metadata.leaseExpiresAtMs > Date.now()); assert.equal(writes, 1);
    row.result = "completed"; callback(); await new Promise(r => setImmediate(r)); assert.equal(writes, 1);
    stop(); assert.ok(cleared);
  } finally { globalThis.setInterval = oldSet; globalThis.clearInterval = oldClear; }
});
