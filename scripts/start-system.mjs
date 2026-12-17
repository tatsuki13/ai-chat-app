import { fileURLToPath } from "node:url";
import nextEnv from "@next/env";
import { parseOptions, makeConfig, runSystem } from "./system/launcher.mjs";

const { loadEnvConfig } = nextEnv;

const root = fileURLToPath(new URL("..", import.meta.url));
const controller = new AbortController();
let interrupted = false;
const stop = () => { interrupted = true; controller.abort("user-stop"); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
try {
  const mode = process.argv[2] || "dev";
  process.env.NODE_ENV = mode === "start" ? "production" : "development";
  loadEnvConfig(root, mode !== "start");
  const config = makeConfig(root, parseOptions(process.argv.slice(2)));
  await runSystem(config, controller);
} catch (error) {
  if (!interrupted || (error instanceof Error && error.name !== "AbortError")) {
    // Do not print raw connection errors or environment values containing secrets.
    console.error(`[system] ${controller.signal.reason instanceof Error ? controller.signal.reason.message : error.message}`);
    process.exitCode = 1;
  }
} finally {
  process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
}
