import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, mkdirSync, createWriteStream } from "node:fs";
import { join, resolve, dirname, delimiter } from "node:path";
import { homedir } from "node:os";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { resolveDatabaseConfig } from "../../lib/db-config.ts";

const require = createRequire(import.meta.url);
export const VOICEVOX_ORIGIN = "http://127.0.0.1:50021";
export const KOKORO_ORIGIN = "http://127.0.0.1:8179";

export function parseOptions(args, env = process.env) {
  const [mode = "dev", ...nextArgs] = args;
  if (!["dev", "start"].includes(mode)) throw new Error("起動方法は dev または start を指定してください。");
  let port = env.PORT || "3000", host = "127.0.0.1";
  for (let i = 0; i < nextArgs.length; i++) {
    const arg = nextArgs[i];
    if (["--port", "-p", "--hostname", "-H"].includes(arg)) {
      const value = nextArgs[++i];
      if (!value || value.startsWith("-")) throw new Error(`${arg} の値を指定してください。`);
      if (["--port", "-p"].includes(arg)) port = value; else host = value;
    } else if (arg.startsWith("--port=")) port = arg.slice(7);
    else if (arg.startsWith("--hostname=")) host = arg.slice(11);
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("アプリのポート番号が不正です。");
  if (!host) throw new Error("アプリのホスト名が不正です。");
  // Always pass an explicit port so Next.js cannot silently choose another one.
  return { mode, port: Number(port), host, nextArgs: [...nextArgs, "--hostname", host, "--port", port] };
}

export function makeConfig(root, options, env = process.env) {
  const database = resolveDatabaseConfig("app", env);
  let whisper;
  try { whisper = new URL(env.LOCAL_WHISPER_URL || "http://127.0.0.1:8178"); }
  catch { throw new Error("LOCAL_WHISPER_URL が不正です。"); }
  if (whisper.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(whisper.hostname) ||
      whisper.username || whisper.password || whisper.pathname !== "/" || whisper.search || whisper.hash) {
    throw new Error("LOCAL_WHISPER_URL はPC内のHTTPループバックアドレスを指定してください。");
  }
  return {
    root, env, ...options, database, whisperOrigin: whisper.origin, voicevoxOrigin: VOICEVOX_ORIGIN,
    logDir: join(root, ".local-runtime", "logs"),
    pgData: resolve(env.LOCAL_POSTGRES_DATA_DIR || join(homedir(), ".acp-local-postgres", "data")),
    pgBinDir: env.LOCAL_POSTGRES_BIN_DIR,
    voicevoxPath: env.VOICEVOX_ENGINE_PATH,
    startupTimeoutMs: 120_000,
    appCommand: process.execPath,
    appArgs: [require.resolve("next/dist/bin/next"), options.mode, ...options.nextArgs],
  };
}

export function findVoicevoxEngine(config) {
  if (config.voicevoxPath) {
    const binary = resolve(config.voicevoxPath);
    if (!existsSync(binary)) throw new Error("VOICEVOX_ENGINE_PATH の実行ファイルが見つかりません。");
    return binary;
  }
  const candidates = [
    join(config.root, ".local-voicevox", "run"),
    join(config.root, ".local-voicevox", "run.exe"),
    "/Applications/VOICEVOX.app/Contents/Resources/vv-engine/run",
    join(homedir(), "Applications/VOICEVOX.app/Contents/Resources/vv-engine/run"),
  ];
  const engineDir = join(homedir(), "Library/Application Support/voicevox/vvpp-engines");
  if (existsSync(engineDir)) {
    for (const name of readdirSync(engineDir).sort()) {
      const folder = join(engineDir, name);
      try {
        const manifest = JSON.parse(readFileSync(join(folder, "engine_manifest.json"), "utf8"));
        if (manifest.uuid === "074fc39e-678b-4c13-8916-ffca8d505d1d") candidates.push(join(folder, "run"));
      } catch { /* Ignore unrelated or incomplete engine installations. */ }
    }
  }
  const binary = candidates.find(existsSync);
  if (!binary) throw new Error("VOICEVOX ENGINEが見つかりません。初回配置を行い、VOICEVOX_ENGINE_PATH に実行ファイルの絶対パスを設定してください。");
  return binary;
}

export function findPostgres(config) {
  const folders = config.pgBinDir ? [resolve(config.pgBinDir)] : [
    "/opt/homebrew/opt/postgresql@17/bin", "/usr/local/opt/postgresql@17/bin",
    ...(config.env.PATH || "").split(delimiter),
  ];
  const binary = folders.map(folder => join(folder, process.platform === "win32" ? "postgres.exe" : "postgres")).find(existsSync);
  if (!binary) throw new Error("PostgreSQL実行ファイルが見つかりません。LOCAL_POSTGRES_BIN_DIR を設定してください。");
  return binary;
}

export function portOpen(host, port) {
  return new Promise(resolvePromise => {
    const socket = net.createConnection({ host: host.replace(/^\[|\]$/g, ""), port: Number(port) });
    const finish = value => { socket.destroy(); resolvePromise(value); };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true)); socket.once("error", () => finish(false));
  });
}

export async function json(url, signal) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
  if (!response.ok) return null;
  return response.json();
}

export async function whisperReady(origin, signal) {
  try { return (await json(`${origin}/health`, signal))?.status === "ok"; } catch { return false; }
}

export async function voicevoxReady(origin, signal) {
  try {
    const version = await json(`${origin}/version`, signal);
    const speakers = await json(`${origin}/speakers`, signal);
    return typeof version === "string" && version.length > 0 && Array.isArray(speakers) &&
      speakers.some(speaker => speaker.name === "四国めたん" && speaker.styles?.some(style => style.id === 2));
  } catch { return false; }
}

export async function kokoroReady(origin, signal) {
  try {
    const health = await json(`${origin}/health`, signal);
    return health?.status === "ok" && health.engine === "kokoro" && health.voice === "af_heart" && health.speed === 1 && health.device === "cpu" && health.offline === true;
  } catch { return false; }
}

export async function databaseReady(database) {
  const client = new pg.Client({ connectionString: database.connectionString, connectionTimeoutMillis: 3000, query_timeout: 3000 });
  try { await client.connect(); await client.query("SELECT 1"); }
  finally { await client.end().catch(() => undefined); }
}

export async function waitReady(label, probe, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (await probe()) { signal.throwIfAborted(); return; }
    await delay(250, undefined, { signal });
  }
  throw new Error(`${label}の起動確認がタイムアウトしました。ログを確認してください。`);
}

function groupAlive(pid, group) {
  try { process.kill(group ? -pid : pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

export class Supervisor {
  constructor(config, controller, log = console.log) {
    this.config = config; this.controller = controller; this.log = log; this.children = []; this.stopping = false;
    mkdirSync(config.logDir, { recursive: true });
  }
  async start(name, command, args, { cwd = this.config.root, stopSignal = "SIGTERM", tree = true, graceMs = 5000, env = this.config.env, critical = true } = {}) {
    this.controller.signal.throwIfAborted();
    const logPath = join(this.config.logDir, `${name}.log`);
    const output = createWriteStream(logPath, { flags: "a" });
    output.on("error", () => this.controller.abort(new Error(`${name}のログを書き込めません。`)));
    const group = process.platform !== "win32" && tree;
    const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(output, { end: false }); child.stderr.pipe(output, { end: false });
    const entry = { name, child, group, stopSignal, graceMs, output };
    this.children.push(entry);
    child.once("exit", () => {
      if (!this.stopping) {
        if (critical) this.controller.abort(new Error(`${name}が終了しました。${logPath} を確認してください。`));
        else this.log(`[system] ${name}が終了しました。文字表示で続行します（ログ: ${logPath}）`);
      }
    });
    child.once("close", () => output.end());
    child.once("error", () => {
      if (!this.stopping && critical) this.controller.abort(new Error(`${name}を起動できません。実行ファイルとログを確認してください。`));
    });
    await new Promise((resolvePromise, reject) => { child.once("spawn", resolvePromise); child.once("error", reject); });
    this.log(`[system] ${name}を起動しました（ログ: ${logPath}）`);
    return child;
  }
  async stopAll() {
    this.stopping = true;
    const failures = [];
    for (const entry of [...this.children].reverse()) {
      const { child, group, stopSignal, graceMs, name } = entry;
      if (!child.pid || (!group && child.exitCode !== null)) { continue; }
      // PostgreSQL receives SIGINT on its parent for a fast, clean shutdown.
      // Other children use a process group, including the Whisper wrapper's child.
      const send = signal => {
        if (process.platform === "win32" && groupAlive(child.pid, false)) {
          return new Promise(resolvePromise => {
            const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
            killer.once("error", resolvePromise); killer.once("exit", resolvePromise);
          });
        }
        try { process.kill(group ? -child.pid : child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
      };
      try {
        await send(stopSignal);
        const deadline = Date.now() + graceMs;
        while (groupAlive(child.pid, group) && Date.now() < deadline) await delay(50);
        if (groupAlive(child.pid, group)) {
          if (name === "postgres") throw new Error("PostgreSQLの正常終了を確認できませんでした。プロセスを強制終了せず残しています。");
          await send("SIGKILL");
        }
        this.log(`[system] ${name}を停止しました`);
      } catch (error) { failures.push(error); this.log(`[system] 終了処理: ${error.message}`); }
    }
    if (failures.length) throw new Error(failures.map(error => error.message).join("\n"));
  }
}

export async function ensureDatabase(config, supervisor, { connect = databaseReady, open = portOpen } = {}) {
  const { database } = config;
  if (database.target.provider === "neon") {
    await connect(database).catch(() => { throw new Error("Neonに接続できません。ネットワークとDB設定を確認してください。"); });
    supervisor.log("[system] Neonの接続を確認しました（ローカルPostgreSQLは起動しません）");
    return;
  }
  const { host, port } = database.target;
  if (await open(host, port)) {
    await connect(database).catch(() => { throw new Error("起動済みPostgreSQLに接続できません。DB名・ユーザー・パスワードを確認してください。"); });
    supervisor.log("[system] 起動済みPostgreSQLを再利用します（終了時も停止しません）");
    return;
  }
  if (!existsSync(join(config.pgData, "PG_VERSION"))) throw new Error("PostgreSQLが未初期化です。READMEの初回DB準備を行うか、LOCAL_POSTGRES_DATA_DIR を設定してください。");
  const binary = findPostgres(config);
  // postgres performs the version/cluster checks itself and never initializes a DB.
  await supervisor.start("postgres", binary, ["-D", config.pgData, "-h", "127.0.0.1", "-p", String(port)], { tree: false, stopSignal: "SIGINT", graceMs: 30_000, env: { ...config.env, ...(process.platform === "darwin" ? { LC_ALL: "C" } : {}) } });
  await waitReady("PostgreSQL", async () => {
    if (!await open(host, port)) return false;
    // Once listening, authentication/config errors are terminal, not startup delays.
    await connect(database).catch(() => { throw new Error("PostgreSQLの認証に失敗しました。DB名・ユーザー・パスワードを確認してください。"); });
    return true;
  }, supervisor.controller.signal, config.startupTimeoutMs);
}

export async function ensureHttpService(spec, supervisor, { open = portOpen } = {}) {
  const signal = supervisor.controller.signal;
  const url = new URL(spec.origin);
  if (await open(url.hostname, url.port || "80")) {
    // Allow an independently started service to finish loading, but never kill it.
    await waitReady(spec.name, () => spec.ready(spec.origin, signal), signal, supervisor.config.startupTimeoutMs);
    supervisor.log(`[system] 起動済み${spec.name}を再利用します（終了時も停止しません）`);
    return;
  }
  const launch = spec.launch();
  await supervisor.start(spec.name, launch.command, launch.args, launch.options);
  await waitReady(spec.name, () => spec.ready(spec.origin, signal), signal, supervisor.config.startupTimeoutMs);
}

export async function ensureKokoro(config, supervisor, operations = {}) {
  const python = join(config.root, ".local-kokoro/venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  // Setup is explicit. A normal launch never downloads models or packages.
  try {
    await ensureHttpService({
      name: "kokoro", origin: KOKORO_ORIGIN, ready: operations.kokoroReady || kokoroReady,
      launch: () => {
        if (!existsSync(python) || !existsSync(join(config.root, ".local-kokoro/installation.json"))) throw new Error("Kokoroが未準備です。npm run speech:english:setup を実行してください。");
        return { command: python, args: [join(config.root, "scripts/kokoro/server.py")], options: { critical: false } };
      },
    }, supervisor, { open: operations.open || portOpen });
  } catch (error) {
    supervisor.controller.signal.throwIfAborted();
    supervisor.log(`[system] 英語音声を起動できません。文字表示で続行します。npm run speech:english:setup / npm run speech:english を確認してください。`);
  }
}

export async function runSystem(config, controller = new AbortController(), log = console.log, operations = {}) {
  const supervisor = new Supervisor(config, controller, log);
  const open = operations.open || portOpen;
  try {
    const appHost = ["0.0.0.0", "::", "[::]"].includes(config.host) ? "127.0.0.1" : config.host;
    if (await open(appHost, config.port)) throw new Error(`アプリのポート${config.port}は使用中です。既存の起動元で停止するか --port を変更してください。`);
    if (!existsSync(join(config.root, ".local-stt/models/ggml-silero-v6.2.0.bin"))) throw new Error("音声判定モデルが未準備です。npm run mic:setup を実行してください。");
    await ensureDatabase(config, supervisor, { connect: operations.connect, open });
    await ensureHttpService({
      name: "whisper", origin: config.whisperOrigin, ready: operations.whisperReady || whisperReady,
      launch: () => ({ command: process.execPath, args: [join(config.root, "scripts/local-whisper.mjs")] }),
    }, supervisor, { open });
    await ensureHttpService({
      name: "voicevox", origin: config.voicevoxOrigin, ready: operations.voicevoxReady || voicevoxReady,
      launch: () => {
        const binary = findVoicevoxEngine(config);
        return { command: binary, args: ["--host", new URL(config.voicevoxOrigin).hostname, "--port", new URL(config.voicevoxOrigin).port], options: { cwd: dirname(binary) } };
      },
    }, supervisor, { open });
    await ensureKokoro(config, supervisor, operations);
    controller.signal.throwIfAborted();
    await supervisor.start("app", config.appCommand, config.appArgs);
    const origin = `http://${appHost.includes(":") ? `[${appHost}]` : appHost}:${config.port}`;
    await waitReady("アプリ", async () => {
      try {
        const response = await fetch(`${origin}/session`, { redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]) });
        await response.body?.cancel();
        return response.ok;
      } catch { return false; }
    }, controller.signal, config.startupTimeoutMs);
    log(`[system] 準備完了: ${origin}/session （終了: Ctrl+C）`);
    await new Promise(resolvePromise => {
      if (controller.signal.aborted) resolvePromise(); else controller.signal.addEventListener("abort", resolvePromise, { once: true });
    });
    if (controller.signal.reason instanceof Error) throw controller.signal.reason;
  } finally { await supervisor.stopAll(); }
}
