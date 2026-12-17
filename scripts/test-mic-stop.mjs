import assert from "node:assert/strict";
import { test } from "node:test";
import { componentFunctions } from "./test-helpers/component-functions.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const now = Date.now();
const stopped = { lastSeenAt: new Date(now).toISOString(), realtimeConnected: false, captureState: "idle", muted: true };
const main = componentFunctions("app/session/page.tsx", ["toFixedRemoteMicStatus"], {});
const practice = componentFunctions("app/session/practice/page.tsx", ["normalizeRoleStatus"], {});
for (const [name, normalize] of [["main", main.toFixedRemoteMicStatus], ["practice", practice.normalizeRoleStatus]]) {
  test(`${name}: a stopped microphone remains disconnected even with a fresh page heartbeat`, () => {
    const state = normalize(stopped, now);
    assert.equal(state.status, "disconnected"); assert.equal(state.ready, false);
  });
  test(`${name}: listening and AI suppression retain their separate readiness states`, () => {
    const listening = normalize({ ...stopped, realtimeConnected: true, captureState: "listening", muted: false }, now);
    assert.equal(listening.status, "connected"); assert.equal(listening.ready, true);
    const paused = normalize({ ...stopped, realtimeConnected: true, captureState: "suppressed" }, now);
    assert.equal(paused.status, "connected"); assert.equal(paused.ready, false);
  });
  test(`${name}: stopped, failed and reconnecting capture cannot appear connected`, () => {
    for (const captureState of ["idle", "error", "reconnecting"]) {
      const state = normalize({ ...stopped, realtimeConnected: true, captureState }, now);
      assert.equal(state.status, "disconnected"); assert.equal(state.ready, false);
    }
  });
  test(`${name}: an expired heartbeat cannot remain connected`, () => {
    const state = normalize({ ...stopped, realtimeConnected: true, captureState: "listening", muted: false }, now + 60000);
    assert.equal(state.status, "disconnected"); assert.equal(state.ready, false);
  });
}

function phone({ pending = false } = {}) {
  const timers = new Map(), writes = [], labels = [], closed = [];
  let nextTimer = 0, failures = 0;
  const target = { sessionId: "s", role: "elder" };
  const g = {
    console: { warn() {} }, FINAL_SAVE_RETRY_MS: 2000,
    window: { setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout(id) { timers.delete(id); } },
    stopNotificationTimerRef: { current: null }, remoteMicRef: { current: target }, connectionGenerationRef: { current: 0 },
    manuallyStoppedRef: { current: false }, fullyStoppedRef: { current: false }, sessionEndedRef: { current: false },
    captureBlockedRef: { current: false }, micPreparedRef: { current: true }, stoppedWithPendingRef: { current: null },
    recordingActiveRef: { current: true }, reconnectInFlightRef: { current: false },
    localCaptureRef: { current: { close() { closed.push("processor"); } } },
    originalMicStreamRef: { current: { getTracks: () => [{ stop() { closed.push("input-track"); } }] } },
    outgoingTrackRef: { current: { stop() { closed.push("output-track"); } } },
    audioContextRef: { current: { close: async () => { closed.push("context"); } } },
    sourceNodeRef: { current: { disconnect() {} } }, captureGainNodeRef: { current: { disconnect() {} } }, destinationNodeRef: { current: { disconnect() {} } },
    levelStopRef: { current: null },
    cancelConnectionAttempt() {}, clearAiSpeechReleaseTimer() {}, clearReconnectTimers() {},
    flushPendingFinalTranscripts() {}, clearTranscriptState() {}, hasPendingTranscriptions: () => pending,
    async syncTranscriptDrain() {}, setMicStateValue() {}, setMicPhaseValue() {}, setConnectionLabel() {}, setLevel() {}, setMicPrepared() {},
    setServerLabel(value) { labels.push(value); },
    async updateFixedMicState(state) { writes.push(state); if (failures > 0) { failures--; throw new Error("offline"); } },
  };
  componentFunctions("app/mic/remote-mic-client.tsx", ["stop", "stopLocalConnection", "closeLocalTransport", "closeAudioCapture", "closeAudioGraph", "clearStopNotificationTimer", "notifyStoppedCapture"], g);
  return { g, timers, writes, closed, labels, target, fail: count => { failures = count; },
    async fire() { const [id, fn] = timers.entries().next().value; timers.delete(id); fn(); await new Promise(resolve => setImmediate(resolve)); } };
}

test("stop releases input, output, processing and audio context before notifying the PC", async () => {
  const p = phone(); await p.g.stop();
  assert.deepEqual(p.closed, ["processor", "input-track", "output-track", "context"]);
  assert.equal(p.g.recordingActiveRef.current, false); assert.equal(p.g.micPreparedRef.current, false);
  assert.equal(p.g.fullyStoppedRef.current, true); assert.equal(p.g.manuallyStoppedRef.current, true);
  assert.equal(p.writes.at(-1).realtimeConnected, false); assert.equal(p.writes.at(-1).captureState, "idle");
});

test("stop still reports disconnected while previously recorded speech is waiting to save", async () => {
  const p = phone({ pending: true }); await p.g.stop();
  assert.equal(p.writes.at(-1).realtimeConnected, false); assert.equal(p.writes.at(-1).muted, true);
  assert.equal(p.g.stoppedWithPendingRef.current, "s");
});

test("a failed stop notification retries without reopening capture", async () => {
  const p = phone(); p.fail(1); await p.g.stop();
  assert.equal(p.timers.size, 1); assert.match(p.labels.at(-1), /再試行/);
  await p.fire();
  assert.equal(p.timers.size, 0); assert.equal(p.writes.length, 2);
  assert.equal(p.writes.at(-1).realtimeConnected, false); assert.equal(p.labels.at(-1), "停止中");
  assert.equal(p.g.recordingActiveRef.current, false);
});

for (const change of ["resume", "new session"]) {
  test(`an old stop retry cannot disconnect a ${change}`, async () => {
    const p = phone(); p.fail(1); await p.g.stop();
    if (change === "resume") { p.g.fullyStoppedRef.current = false; p.g.connectionGenerationRef.current++; }
    else p.g.remoteMicRef.current = { ...p.target, sessionId: "next-session" };
    await p.fire(); assert.equal(p.writes.length, 1); assert.equal(p.timers.size, 0);
  });
}

test("heartbeat refreshes after the stop API do not turn the microphone back on", async () => {
  let row = { ...stopped, sessionId: "s", role: "elder", connectedAt: new Date(), lastSeenAt: new Date(), updatedAt: new Date(), reconnectAttempt: null, reconnectReason: null,
    realtimeConnected: true, captureState: "listening", muted: false };
  const active = { sessionId: "s", participantCode: "test", endedAt: null, dialogueStartedAt: null };
  const load = tsLoader({
    "lib/prisma.ts": { prisma: {
      session: { findUnique: async () => ({ id: "s", participantCode: "test", endedAt: null, dialogueStartedAt: null }) },
      remoteMicRoleState: {
        findUnique: async () => row,
        upsert: async ({ update }) => { row = { ...row, ...update, updatedAt: new Date() }; return row; },
      },
    } },
    "lib/remote-mic/active-session-db.ts": { getFixedRemoteMicActiveSession: async () => active },
  });
  const stop = load("app/api/remote-mic/fixed/mute/route.ts").POST;
  const current = load("app/api/remote-mic/fixed/current/route.ts").GET;
  assert.equal((await stop(new Request("http://localhost/api/remote-mic/fixed/mute", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: "s", role: "elder", realtimeConnected: false, captureState: "idle", muted: true }) }))).status, 200);
  for (let i = 0; i < 3; i++) {
    assert.equal((await current(new Request("http://localhost/api/remote-mic/fixed/current?role=elder"))).status, 200);
    assert.equal(row.realtimeConnected, false);
    assert.equal(main.toFixedRemoteMicStatus(row, Date.now()).status, "disconnected");
  }
});
