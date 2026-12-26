import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { parseOptions, makeConfig, ensureDatabase, ensureHttpService, ensureKokoro, findVoicevoxEngine, findPostgres, portOpen, Supervisor, runSystem } from "./system/launcher.mjs";

const localEnv = { DB_PROVIDER: "local", LOCAL_DATABASE_URL: "postgresql://app:secret@127.0.0.1:55433/acp_local", PATH: process.env.PATH };
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "acp-system-test-"));
  const config = makeConfig(root, parseOptions(["dev"]), localEnv);
  const starts = [], messages = [];
  const supervisor = { config, controller: new AbortController(), log: message => messages.push(message), async start(...args) { starts.push(args); } };
  return { root, config, supervisor, starts, messages, cleanup: () => rmSync(root, { recursive: true, force: true }) };
};
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)); });
});
async function until(check, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error("test timed out"); await delay(25); }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("launcher keeps Next flags but fixes the selected port and supports dev/production", () => {
  assert.equal(parseOptions(["start", "--port=3100"]).mode, "start");
  const options = parseOptions(["dev", "--webpack", "-p", "3101", "--hostname", "0.0.0.0"]);
  assert.equal(options.port, 3101); assert.equal(options.host, "0.0.0.0");
  assert.equal(options.nextArgs.includes("--webpack"), true);
  assert.deepEqual(options.nextArgs.slice(-4), ["--hostname", "0.0.0.0", "--port", "3101"]);
  for (const args of [["dev", "-p"], ["dev", "--port=0"], ["dev", "-p", "wrong"], ["other"]]) assert.throws(() => parseOptions(args));
});

test("unsafe Whisper endpoints are rejected without exposing their value", () => {
  for (const value of ["http://evil.test", "http://user:password@127.0.0.1:8178", "invalid-secret"]) {
    assert.throws(() => makeConfig("/tmp", parseOptions(["dev"]), { ...localEnv, LOCAL_WHISPER_URL: value }), error => !error.message.includes(value));
  }
});

test("healthy PostgreSQL is reused without starting or owning it", async () => {
  const f = fixture(); let checked = 0;
  try {
    await ensureDatabase(f.config, f.supervisor, { open: async () => true, connect: async () => { checked++; } });
    assert.equal(checked, 1); assert.equal(f.starts.length, 0); assert.match(f.messages[0], /再利用/);
  } finally { f.cleanup(); }
});

test("wrong database credentials never trigger a replacement database", async () => {
  const f = fixture();
  try {
    await assert.rejects(ensureDatabase(f.config, f.supervisor, { open: async () => true, connect: async () => { throw new Error("password=secret"); } }), error => /接続できません/.test(error.message) && !error.message.includes("secret"));
    assert.equal(f.starts.length, 0);
  } finally { f.cleanup(); }
});

test("a stopped initialized PostgreSQL is started with URL port and fast graceful shutdown", async () => {
  const f = fixture();
  try {
    f.config.pgData = join(f.root, "data"); f.config.pgBinDir = join(f.root, "bin");
    mkdirSync(f.config.pgData); mkdirSync(f.config.pgBinDir);
    writeFileSync(join(f.config.pgData, "PG_VERSION"), "17"); writeFileSync(join(f.config.pgBinDir, process.platform === "win32" ? "postgres.exe" : "postgres"), "");
    let checks = 0;
    await ensureDatabase(f.config, f.supervisor, { open: async () => ++checks > 1, connect: async () => {} });
    assert.equal(f.starts[0][0], "postgres");
    assert.deepEqual(f.starts[0][2], ["-D", f.config.pgData, "-h", "127.0.0.1", "-p", "55433"]);
    assert.equal(f.starts[0][3].stopSignal, "SIGINT"); assert.equal(f.starts[0][3].tree, false);
  } finally { f.cleanup(); }
});

test("uninitialized DB directories are never created implicitly", async () => {
  const f = fixture(); f.config.pgData = join(f.root, "does-not-exist");
  try {
    await assert.rejects(ensureDatabase(f.config, f.supervisor, { open: async () => false }), /未初期化/);
    assert.equal(f.starts.length, 0); assert.equal(existsSync(f.config.pgData), false);
  } finally { f.cleanup(); }
});

test("Neon configuration checks connectivity and skips local PostgreSQL", async () => {
  const f = fixture(); let checked = false;
  try {
    f.config.database = makeConfig(f.root, parseOptions(["dev"]), { DB_PROVIDER: "neon", DATABASE_URL: "postgresql://app:secret@db.test/acp" }).database;
    await ensureDatabase(f.config, f.supervisor, { open: () => assert.fail("must not inspect local postgres"), connect: async () => { checked = true; } });
    assert.equal(checked, true); assert.equal(f.starts.length, 0);
  } finally { f.cleanup(); }
});

test("ready audio services are reused without resolving executables", async () => {
  const f = fixture();
  try {
    await ensureHttpService({ name: "voicevox", origin: "http://127.0.0.1:50021", ready: async () => true, launch: () => assert.fail("must not launch") }, f.supervisor, { open: async () => true });
    assert.equal(f.starts.length, 0);
  } finally { f.cleanup(); }
});

test("occupied incompatible audio ports fail without killing their listener", async () => {
  const f = fixture(); f.config.startupTimeoutMs = 20;
  try {
    await assert.rejects(ensureHttpService({ name: "voicevox", origin: "http://127.0.0.1:50021", ready: async () => false, launch: () => assert.fail("must not replace") }, f.supervisor, { open: async () => true }), /タイムアウト/);
    assert.equal(f.starts.length, 0);
  } finally { f.cleanup(); }
});

test("missing explicitly configured ENGINE cannot silently use another engine", () => {
  const f = fixture(); f.config.voicevoxPath = join(f.root, "missing");
  try { assert.throws(() => findVoicevoxEngine(f.config), /VOICEVOX_ENGINE_PATH/); }
  finally { f.cleanup(); }
});

test("prepared Kokoro is launched as an optional owned CPU worker and a healthy existing worker is reused", async () => {
  const f = fixture();
  try {
    const folder = join(f.root, ".local-kokoro", "venv", process.platform === "win32" ? "Scripts" : "bin");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, process.platform === "win32" ? "python.exe" : "python"), "test");
    writeFileSync(join(f.root, ".local-kokoro/installation.json"), "{}");
    await ensureKokoro(f.config, f.supervisor, { open: async () => false, kokoroReady: async () => true });
    assert.equal(f.starts.length, 1); assert.equal(f.starts[0][0], "kokoro");
    assert.deepEqual(f.starts[0][2], [join(f.root, "scripts/kokoro/server.py")]);
    assert.equal(f.starts[0][3].critical, false);
    f.starts.length = 0;
    await ensureKokoro(f.config, f.supervisor, { open: async () => true, kokoroReady: async () => true });
    assert.equal(f.starts.length, 0); assert.equal(f.supervisor.controller.signal.aborted, false);
  } finally { f.cleanup(); }
});

test("an optional speech worker exit leaves the app controller running", async () => {
  const f = fixture(), controller = new AbortController(), messages = [];
  const supervisor = new Supervisor(f.config, controller, message => messages.push(message));
  try {
    await supervisor.start("kokoro", process.execPath, ["-e", "process.exit(1)"], { critical: false });
    await until(() => messages.some(message => message.includes("文字表示")));
    assert.equal(controller.signal.aborted, false);
  } finally { await supervisor.stopAll(); f.cleanup(); }
});

function processFixture() {
  const f = fixture();
  const childCode = `import { createServer } from 'node:http'; import { writeFileSync } from 'node:fs'; import { spawn } from 'node:child_process';
const name=process.env.FAKE_NAME || 'whisper';
const port=Number(process.env.FAKE_PORT || new URL(process.env.LOCAL_WHISPER_URL).port);
writeFileSync(process.env.TEST_ROOT+'/'+name+'.pid',String(process.pid));
if(name==='whisper') { const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); writeFileSync(process.env.TEST_ROOT+'/grandchild.pid',String(child.pid)); }
createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url==='/version'?'test':req.url==='/speakers'?[{name:'四国めたん',styles:[{id:2}]}]:{status:'ok'}));}).listen(port,'127.0.0.1');`;
  mkdirSync(join(f.root, "scripts")); mkdirSync(join(f.root, ".local-voicevox")); mkdirSync(join(f.root, ".local-stt/models"), { recursive: true });
  writeFileSync(join(f.root, ".local-stt/models/ggml-silero-v6.2.0.bin"), "test");
  writeFileSync(join(f.root, "scripts/local-whisper.mjs"), childCode);
  writeFileSync(join(f.root, "fake-service.mjs"), childCode);
  writeFileSync(join(f.root, ".local-voicevox/run"), `#!/usr/bin/env node\nprocess.env.FAKE_NAME='voicevox';process.env.FAKE_PORT=process.argv[process.argv.indexOf('--port')+1];await import('../fake-service.mjs');\n`, { mode: 0o755 });
  return f;
}

test("one launcher waits for all services and stops its child process trees on cancellation", { skip: process.platform === "win32" }, async () => {
  const f = processFixture(); const controller = new AbortController();
  const whisperPort = await freePort(), voicePort = await freePort(), appPort = await freePort();
  const env = { ...process.env, DB_PROVIDER: "neon", DB_LOCAL_ONLY: "0", DATABASE_URL: "postgresql://app:secret@db.test/acp", LOCAL_WHISPER_URL: `http://127.0.0.1:${whisperPort}`, TEST_ROOT: f.root };
  const config = makeConfig(f.root, parseOptions(["start", "--port", String(appPort)]), env);
  config.voicevoxOrigin = `http://127.0.0.1:${voicePort}`;
  config.appCommand = process.execPath;
  config.appArgs = ["--input-type=module", "-e", `process.env.FAKE_NAME='app';process.env.FAKE_PORT='${appPort}';await import(${JSON.stringify('file://' + join(f.root, 'fake-service.mjs'))});`];
  let ready = false;
  const pending = runSystem(config, controller, message => { if (message.includes("準備完了")) ready = true; }, { connect: async () => {} });
  // Attach a handler immediately so unexpected startup failures are surfaced cleanly.
  let failure; pending.catch(error => { failure = error; });
  try {
    await until(() => ready || failure); if (failure) throw failure;
    const pids = ["whisper", "voicevox", "app", "grandchild"].map(name => Number(readFileSync(join(f.root, `${name}.pid`), "utf8")));
    assert.equal(pids.every(alive), true);
    controller.abort("user-stop"); await pending;
    await until(() => pids.every(pid => !alive(pid)));
  } finally { controller.abort("user-stop"); await pending.catch(() => {}); f.cleanup(); }
});

test("failure after Whisper startup cleans it up and never starts the app", async () => {
  const f = processFixture(); const controller = new AbortController();
  const whisperPort = await freePort(), voicePort = await freePort(), appPort = await freePort();
  const env = { ...process.env, DB_PROVIDER: "neon", DB_LOCAL_ONLY: "0", DATABASE_URL: "postgresql://app:secret@db.test/acp", LOCAL_WHISPER_URL: `http://127.0.0.1:${whisperPort}`, TEST_ROOT: f.root, VOICEVOX_ENGINE_PATH: join(f.root, "missing") };
  const config = makeConfig(f.root, parseOptions(["start", "--port", String(appPort)]), env);
  config.voicevoxOrigin = `http://127.0.0.1:${voicePort}`;
  try {
    await assert.rejects(runSystem(config, controller, () => {}, { connect: async () => {} }), /VOICEVOX_ENGINE_PATH/);
    assert.equal(existsSync(join(f.root, "app.pid")), false);
    const pid = Number(readFileSync(join(f.root, "whisper.pid"), "utf8"));
    await until(() => !alive(pid));
  } finally { f.cleanup(); }
});


test("a real temporary PostgreSQL cluster is started, reused, and cleanly stopped without touching other clusters", { skip: process.platform === "win32" }, async context => {
  const f = fixture();
  let binary;
  try { binary = findPostgres(f.config); } catch { f.cleanup(); context.skip("PostgreSQL not installed"); return; }
  f.config.pgData = join(f.root, "pg-data"); f.config.pgBinDir = dirname(binary);
  const port = await freePort();
  f.config.database = makeConfig(f.root, parseOptions(["dev"]), {
    DB_PROVIDER: "local", LOCAL_DATABASE_URL: `postgresql://${encodeURIComponent(userInfo().username)}@127.0.0.1:${port}/postgres`,
  }).database;
  const controller = new AbortController();
  const owner = new Supervisor(f.config, controller, () => {});
  const borrower = new Supervisor(f.config, new AbortController(), () => {});
  try {
    execFileSync(join(dirname(binary), "initdb"), ["-D", f.config.pgData, "--auth=trust", "--encoding=UTF8", "--locale=C"], { stdio: "pipe" });
    // Packaged Linux PostgreSQL may default to an unavailable /var/run/postgresql.
    writeFileSync(join(f.config.pgData, "postgresql.conf"),
      `\nunix_socket_directories = '${f.root.replaceAll("'", "''")}'\n`, { flag: "a" });
    await ensureDatabase(f.config, owner);
    assert.equal(await portOpen("127.0.0.1", port), true);
    await ensureDatabase(f.config, borrower);
    assert.equal(borrower.children.length, 0);
    await borrower.stopAll();
    assert.equal(await portOpen("127.0.0.1", port), true);
    await owner.stopAll();
    assert.equal(await portOpen("127.0.0.1", port), false);
    assert.equal(existsSync(join(f.config.pgData, "postmaster.pid")), false);
  } catch (error) {
    const log = join(f.config.logDir, "postgres.log");
    if (existsSync(log)) context.diagnostic(readFileSync(log, "utf8").slice(-3000));
    throw error;
  } finally { await owner.stopAll(); f.cleanup(); }
});
