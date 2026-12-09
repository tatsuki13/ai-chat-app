import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const children = new Set();
let stopping = false;

function stop(exitCode, signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  for (const child of children) child.kill(signal);
}

function start(name, args) {
  const child = spawn(process.execPath, args, {
    // Let this launcher forward Ctrl+C once to each service.
    detached: process.platform !== "win32",
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.add(child);
  child.once("error", (error) => {
    children.delete(child);
    console.error(`${name}: ${error.message}`);
    stop(1);
  });
  child.once("exit", (code, signal) => {
    children.delete(child);
    stop(code ?? 128 + constants.signals[signal]);
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => stop(128 + constants.signals[signal], signal));
}

start("Next.js", [require.resolve("next/dist/bin/next"), "dev", ...process.argv.slice(2)]);
start("Whisper", [fileURLToPath(new URL("./local-whisper.mjs", import.meta.url))]);
