import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
const secret = randomBytes(32).toString("hex");
async function start(enabled) {
  let output = "", origin;
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "0"], { cwd: process.cwd(), env: { ...process.env, NONVERBAL_ENABLED: enabled ? "1" : "0", NONVERBAL_RESEARCHER_KEY: secret, DB_PROVIDER: "local", DB_LOCAL_ONLY: "1", LOCAL_DATABASE_URL: "postgresql://nonverbal_unused:unused@127.0.0.1:1/nonverbal_unused", LLM_PROVIDER: "ollama", LLM_LOCAL_ONLY: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", chunk => { output += chunk; origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]; });
  child.stderr.on("data", chunk => { output += chunk; });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(3000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  for (let i=0; i<100; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Server exited: ${output}`);
    if (origin) { try { const response = await fetch(`${origin}/api/researcher/session`); if (response.status === 200 || response.status === 404) return { origin, stop }; } catch {} }
    await delay(100);
  }
  await stop(); throw new Error(`No server response: ${output}`);
}
test("production route defaults disabled, and enabled routes require a local signed researcher session", { timeout: 30000 }, async () => {
  let server = await start(false);
  try {
    const response = await fetch(`${server.origin}/api/researcher/session`); assert.equal(response.status, 404); assert.equal((await response.json()).authenticated, false);
    const page = await fetch(`${server.origin}/nonverbal-test`).then(r => r.text()); assert.ok(page.includes("カメラ確認機能は無効です")); assert.ok(!page.includes("カメラを開始"));
  } finally { await server.stop(); }
  server = await start(true);
  try {
    const endpoint = `${server.origin}/api/researcher/session`;
    assert.equal((await fetch(endpoint).then(r => r.json())).authenticated, false);
    const request = (body, origin = server.origin) => fetch(endpoint, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await request({ key: secret }, "https://remote.example")).status, 403);
    assert.equal((await request({ key: "incorrect" })).status, 401);
    const login = await request({ key: secret }); assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()[0]; assert.ok(cookie.includes("HttpOnly")); assert.ok(cookie.includes("SameSite=strict"));
    const headers = { Cookie: cookie.split(";")[0] };
    assert.equal((await fetch(endpoint, { headers }).then(r => r.json())).authenticated, true);
    const page = await fetch(`${server.origin}/nonverbal-test`, { headers }).then(r => r.text()); assert.ok(page.includes("カメラを開始"));
    assert.ok(!(await fetch(`${server.origin}/nonverbal-test`).then(r => r.text())).includes("カメラを開始"));
    const manifest = await fetch(`${server.origin}/nonverbal/manifest.json`).then(r => r.json()); assert.equal(manifest.sdk, "0.10.32"); assert.equal(manifest.files.length, 5);
    assert.equal((await fetch(endpoint, { method: "DELETE", headers: { ...headers, Origin: server.origin } })).status, 200);
  } finally { await server.stop(); }
});
