import { existsSync, mkdirSync, renameSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism, constants } from "node:os";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
config({ path: join(root, ".env.local"), quiet: true });
config({ path: join(root, ".env"), quiet: true });
const local = join(root, ".local-stt");
const version = "v1.9.6";
const source = join(local, `whisper.cpp-${version.slice(1)}`);
const model = process.env.LOCAL_WHISPER_MODEL || "small";
if (!["tiny", "base", "small", "medium", "large-v3-turbo"].includes(model)) throw new Error("LOCAL_WHISPER_MODEL must be tiny, base, small, medium or large-v3-turbo");
const modelPath = join(local, "models", `ggml-${model}.bin`);
const vadModelPath = join(local, "models", "ggml-silero-v6.2.0.bin");
const binary = join(source, "build", "bin", "whisper-server");
const origin = new URL(process.env.LOCAL_WHISPER_URL || "http://127.0.0.1:8178");
if (origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
    origin.pathname !== "/" || origin.username || origin.password || origin.search || origin.hash) throw new Error("LOCAL_WHISPER_URL must be a loopback HTTP origin");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
}
function download(url, target) {
  mkdirSync(resolve(target, ".."), { recursive: true });
  run("curl", ["--fail", "--location", "--retry", "2", "--output", `${target}.download`, url]);
  renameSync(`${target}.download`, target);
}

if (process.argv.includes("--setup")) {
  mkdirSync(local, { recursive: true });
  const tools = join(local, "tools");
  const cmake = join(tools, "bin", "cmake");
  if (!existsSync(cmake)) {
    run("python3", ["-m", "venv", tools]);
    run(join(tools, "bin", "python3"), ["-m", "pip", "install", "cmake==3.31.6"]);
  }
  if (!existsSync(join(source, "CMakeLists.txt"))) {
    const archive = join(local, `whisper-${version}.tar.gz`);
    download(`https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${version}.tar.gz`, archive);
    run("tar", ["-xzf", archive, "-C", local]);
  }
  run(cmake, ["-S", source, "-B", join(source, "build"), "-DCMAKE_BUILD_TYPE=Release", "-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_SERVER=ON"]);
  run(cmake, ["--build", join(source, "build"), "--config", "Release", "--target", "whisper-server", "-j", String(Math.min(4, availableParallelism()))]);
  if (!existsSync(modelPath)) download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${model}.bin`, modelPath);
  if (!existsSync(vadModelPath)) download("https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin", vadModelPath);
  console.log("準備ができました。npm run mic:local で文字起こしサービスを起動してください。");
} else {
  if (!existsSync(binary) || !existsSync(modelPath) || !existsSync(vadModelPath)) {
    console.error("初回は npm run mic:setup を実行してください（ビルドツールとモデルをダウンロードします）。");
    process.exit(1);
  }
  const child = spawn(binary, ["--host", origin.hostname.replace(/^\[|\]$/g, ""), "--port", origin.port || "80", "--model", modelPath,
    "--vad", "--vad-model", vadModelPath, "--vad-threshold", "0.6",
    "--vad-min-speech-duration-ms", "120", "--vad-min-silence-duration-ms", "200", "--vad-speech-pad-ms", "80", "--suppress-nst",
    "--language", "ja", "--threads", String(Math.min(4, availableParallelism()))], { cwd: source, stdio: "inherit" });
  child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}
