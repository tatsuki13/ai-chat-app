import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const { InferenceQueue } = tsLoader()("lib/ai/inference-queue.ts");
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const error = code => Object.assign(new Error(code), { code });
function fixture(initialLimit = 2, maxQueued = 64) {
  let limit = initialLimit, failConfig = false;
  const events = [];
  const queue = new InferenceQueue({ limit: () => { if (failConfig) throw error("invalid_config"); return limit; },
    abortError: () => error("timeout"), fullError: () => error("queue_full"), maxQueued });
  function add(id, { priority = "question", resource = "gemma|8192", exclusive = false, gate, prepare, run, signal } = {}) {
    const controller = new AbortController();
    const promise = queue.enqueue({ resource, priority, exclusive, signal: signal ?? controller.signal,
      prepare: async () => { events.push(`prepare:${id}`); if (prepare) await prepare(); },
      run: async () => { events.push(`run:${id}`); if (run) return run(); if (gate) await gate.promise; return id; },
    });
    return { promise, controller };
  }
  return { queue, events, add, setLimit(value) { limit = value; }, failConfig(value) { failConfig = value; } };
}

test("one question and one background request overlap with independent results", async () => {
  const f = fixture(), a = deferred(), b = deferred();
  const background = f.add("background", { priority: "background", gate: a }); await tick();
  const question = f.add("question", { gate: b }); await tick();
  assert.equal(f.queue.snapshot().active, 2);
  b.resolve(); assert.equal(await question.promise, "question");
  a.resolve(); assert.equal(await background.promise, "background");
  assert.deepEqual(f.events, ["prepare:background", "run:background", "run:question"]);
});

test("never admits a third request while two slots are occupied", async () => {
  const f = fixture(), a = deferred(), b = deferred();
  const first = f.add("first", { gate: a }); await tick();
  const second = f.add("second", { gate: b }); const third = f.add("third"); await tick();
  assert.equal(f.queue.snapshot().active, 2); assert.ok(!f.events.includes("run:third"));
  a.resolve(); await first.promise; await third.promise;
  b.resolve(); await second.promise;
});

test("keeps the second slot available to questions instead of starting another background task", async () => {
  const f = fixture(), gate = deferred();
  const first = f.add("background-1", { priority: "background", gate }); await tick();
  const second = f.add("background-2", { priority: "background" }); await tick();
  assert.equal(f.queue.snapshot().active, 1);
  await f.add("question").promise;
  assert.ok(!f.events.includes("run:background-2"));
  gate.resolve(); await Promise.all([first.promise, second.promise]);
  assert.ok(f.events.indexOf("run:question") < f.events.indexOf("run:background-2"));
});

test("queued questions precede background work and retain FIFO order within their own queue", async () => {
  const f = fixture(1), gate = deferred();
  const first = f.add("active", { gate }); await tick();
  const background = f.add("background", { priority: "background" });
  const q1 = f.add("q1"), q2 = f.add("q2"); gate.resolve();
  await Promise.all([first.promise, background.promise, q1.promise, q2.promise]);
  assert.deepEqual(f.events.filter(event => event.startsWith("run:")), ["run:active", "run:q1", "run:q2", "run:background"]);
});

test("a different model waits until both users of the current model finish", async () => {
  const f = fixture(), a = deferred(), b = deferred();
  const first = f.add("a1", { gate: a }); await tick();
  const second = f.add("a2", { gate: b }); await tick();
  const next = f.add("model-b", { resource: "other-model|8192" });
  a.resolve(); await first.promise; await tick(); assert.ok(!f.events.includes("prepare:model-b"));
  b.resolve(); await Promise.all([second.promise, next.promise]);
  assert.equal(f.queue.snapshot().active, 0);
});

test("different context sizes and explicitly exclusive requests are serialized", async () => {
  for (const options of [{ resource: "gemma|16384" }, { exclusive: true }]) {
    const f = fixture(), gate = deferred();
    const first = f.add("first", { gate }); await tick();
    const second = f.add("second", options); await tick();
    assert.ok(!f.events.includes("run:second")); gate.resolve();
    await Promise.all([first.promise, second.promise]);
  }
});

test("exclusive active requests cannot be overlapped by a later question", async () => {
  const f = fixture(), gate = deferred();
  const first = f.add("exclusive", { exclusive: true, gate }); await tick();
  const second = f.add("question"); await tick();
  assert.equal(f.queue.snapshot().active, 1); gate.resolve();
  await Promise.all([first.promise, second.promise]);
});

test("preparation finishes before another request can use the model", async () => {
  const f = fixture(), preparing = deferred(), running = deferred();
  const first = f.add("first", { prepare: () => preparing.promise, gate: running });
  const second = f.add("second"); await tick();
  assert.deepEqual(f.events, ["prepare:first"]);
  preparing.resolve(); await second.promise;
  assert.deepEqual(f.events.slice(1).sort(), ["run:first", "run:second"]);
  running.resolve(); await first.promise;
});

test("async request tracing remains attached to the originating caller", async () => {
  const f = fixture(), gate = deferred(), trace = new AsyncLocalStorage(), seen = [];
  const first = trace.run("background-context", () => f.add("first", { priority: "background", run: async () => {
    seen.push(trace.getStore()); await gate.promise; return "first";
  } })); await tick();
  const second = trace.run("question-context", () => f.add("second", { run: async () => { seen.push(trace.getStore()); return "second"; } }));
  await second.promise; gate.resolve(); await first.promise;
  assert.deepEqual(seen, ["background-context", "question-context"]);
});

test("expired queued work is removed without invoking preparation or inference", async () => {
  const f = fixture(1), gate = deferred();
  const first = f.add("first", { gate }); await tick();
  const cancelled = f.add("cancelled");
  const rejection = assert.rejects(cancelled.promise, { code: "timeout" }); cancelled.controller.abort(); await rejection;
  assert.equal(f.queue.snapshot().queuedQuestions, 0);
  gate.resolve(); await first.promise; assert.ok(!f.events.some(event => event.includes("cancelled")));
});

test("aborted running work keeps its slot until the underlying operation settles", async () => {
  const f = fixture(1), gate = deferred();
  const first = f.add("first", { gate }); await tick();
  const rejection = assert.rejects(first.promise, { code: "timeout" }); first.controller.abort(); await rejection;
  const next = f.add("next-model", { resource: "different|8192" }); await tick();
  assert.equal(f.queue.snapshot().active, 1); assert.ok(!f.events.includes("prepare:next-model"));
  gate.resolve(); await next.promise;
});

test("already aborted input cannot enter either queue", async () => {
  const f = fixture(), controller = new AbortController(); controller.abort();
  await assert.rejects(f.add("aborted", { signal: controller.signal }).promise, { code: "timeout" });
  assert.equal(f.events.length, 0); assert.equal(f.queue.snapshot().active, 0);
});

test("preparation or inference failure releases resources for the next request", async () => {
  for (const stage of ["prepare", "run"]) {
    const f = fixture(1);
    const first = f.add("failed", { [stage]: async () => { throw error("failure"); } });
    const second = f.add("next");
    await assert.rejects(first.promise, { code: "failure" }); assert.equal(await second.promise, "next");
    assert.equal(f.queue.snapshot().active, 0);
  }
});

test("lowering the limit to one drains existing work before admitting another request", async () => {
  const f = fixture(), a = deferred(), b = deferred();
  const first = f.add("first", { gate: a }); await tick();
  const second = f.add("second", { gate: b }); await tick();
  f.setLimit(1); const third = f.add("third");
  a.resolve(); await first.promise; await tick(); assert.ok(!f.events.includes("run:third"));
  b.resolve(); await Promise.all([second.promise, third.promise]);
});

test("background backpressure does not consume the question queue's capacity", async () => {
  const f = fixture(1, 1), gate = deferred();
  const active = f.add("active", { priority: "background", gate }); await tick();
  const background = f.add("queued-background", { priority: "background" });
  await assert.rejects(f.add("overflow", { priority: "background" }).promise, { code: "queue_full" });
  const question = f.add("question"); gate.resolve();
  await Promise.all([active.promise, background.promise, question.promise]);
  assert.ok(f.events.indexOf("run:question") < f.events.indexOf("run:queued-background"));
});

test("invalid scheduling configuration rejects pending work cleanly and permits a corrected configuration", async () => {
  const f = fixture(); f.failConfig(true);
  await assert.rejects(f.add("invalid").promise, { code: "invalid_config" });
  assert.equal(f.queue.snapshot().queuedQuestions, 0);
  f.failConfig(false); assert.equal(await f.add("valid").promise, "valid");
});
