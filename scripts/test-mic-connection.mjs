import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

const output = mkdtempSync(join(tmpdir(), "mic-connection-test-"));
let acquireMicStream, waitForRealtimeTransportReady;
try {
  execFileSync("node_modules/.bin/tsc", [
    "lib/remote-mic/connection-readiness.ts", "--outDir", output,
    "--module", "commonjs", "--target", "ES2020", "--skipLibCheck", "--strict",
  ], { stdio: "inherit" });
  ({ acquireMicStream, waitForRealtimeTransportReady } = createRequire(import.meta.url)(join(output, "connection-readiness.js")));
} finally {
  rmSync(output, { recursive: true, force: true });
}

function transport(timeoutMs = 1000) {
  const peer = new EventTarget();
  const channel = new EventTarget();
  peer.connectionState = "connecting";
  channel.readyState = "connecting";
  const controller = new AbortController();
  let current = true;
  const promise = waitForRealtimeTransportReady(peer, channel, {
    signal: controller.signal, timeoutMs, isCurrent: () => current,
  });
  return { peer, channel, controller, promise, stale: () => { current = false; } };
}

for (const first of ["peer", "channel"]) {
  test(`readiness requires both transports, with ${first} first`, async () => {
    const t = transport();
    let resolved = false;
    t.promise.then(() => { resolved = true; });
    const connectPeer = () => { t.peer.connectionState = "connected"; t.peer.dispatchEvent(new Event("connectionstatechange")); };
    const openChannel = () => { t.channel.readyState = "open"; t.channel.dispatchEvent(new Event("open")); };
    (first === "peer" ? connectPeer : openChannel)();
    await Promise.resolve();
    assert.equal(resolved, false);
    (first === "peer" ? openChannel : connectPeer)();
    await t.promise;
    assert.equal(resolved, true);
  });
}

test("stop cancels transport readiness immediately", async () => {
  const t = transport();
  t.controller.abort();
  await assert.rejects(t.promise, { name: "AbortError" });
});

test("an obsolete connection cannot become ready", async () => {
  const t = transport();
  t.stale();
  t.peer.connectionState = "connected";
  t.channel.readyState = "open";
  t.channel.dispatchEvent(new Event("open"));
  await assert.rejects(t.promise, { name: "AbortError" });
});

test("transport failures and closed channels reject readiness", async () => {
  for (const event of ["failed", "close", "error"]) {
    const t = transport();
    if (event === "failed") {
      t.peer.connectionState = "failed";
      t.peer.dispatchEvent(new Event("connectionstatechange"));
    } else {
      if (event === "close") t.channel.readyState = "closed";
      t.channel.dispatchEvent(new Event(event));
    }
    await assert.rejects(t.promise, /接続を確立できません/);
  }
});

test("an unresponsive connection times out", async () => {
  await assert.rejects(transport(10).promise, /タイムアウト/);
});

test("permission granted after stop releases every late microphone track", async () => {
  const controller = new AbortController();
  let grant;
  let stopped = 0;
  const promise = acquireMicStream(() => new Promise(resolve => { grant = resolve; }), controller.signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(promise, { name: "AbortError" });
  grant({ getTracks: () => [{ stop: () => stopped++ }, { stop: () => stopped++ }] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stopped, 2);
});

test("cancel before permission acquisition never invokes the browser prompt", async () => {
  const controller = new AbortController();
  let calls = 0;
  const promise = acquireMicStream(async () => { calls++; }, controller.signal);
  controller.abort();
  await assert.rejects(promise, { name: "AbortError" });
  await Promise.resolve();
  assert.equal(calls, 0);
});

test("permission failure is reported without claiming readiness", async () => {
  const controller = new AbortController();
  await assert.rejects(acquireMicStream(async () => {
    throw new DOMException("Permission denied", "NotAllowedError");
  }, controller.signal), { name: "NotAllowedError" });
});
