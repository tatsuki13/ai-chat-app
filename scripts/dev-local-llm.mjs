import nextEnv from "@next/env";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { configureLocalLlm, pinLocalModels } from "./local-llm-profiles.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

export async function launchLocalLlm(profile = "gemma26", args = [], {
  loadEnvironment = () => nextEnv.loadEnvConfig(root, true),
  load = tsLoader(), spawnChild = spawn, signals = process, log = console.info,
} = {}) {
  loadEnvironment();
  configureLocalLlm(profile);
  const { resolveDatabaseConfig } = load("lib/db-config.ts");
  const { describeLlmConfiguration, inspectLocalLlmModels, getOllamaInferenceState } = load("lib/ai/provider.ts");
  const database = resolveDatabaseConfig("app").target;
  // Verify installed local weights before starting any application or audio service.
  await pinLocalModels(inspectLocalLlmModels);
  log("[Gemma26 startup]", { profile, database, llm: describeLlmConfiguration(), inference: getOllamaInferenceState?.() });

  const hasPort = args.some(arg => arg === "--port" || arg.startsWith("--port=") || arg === "-p");
  const child = spawnChild(process.execPath, [fileURLToPath(new URL("./start-system.mjs", import.meta.url)), "dev", "--webpack",
    ...args, "--hostname", "127.0.0.1", ...(hasPort ? [] : ["--port", "3000"])], {
    cwd: root, stdio: "inherit", env: { ...process.env },
  });
  return await new Promise((resolveExit, reject) => {
    const onInterrupt = () => child.kill("SIGINT");
    const onTerminate = () => child.kill("SIGTERM");
    const cleanup = () => {
      signals.removeListener("SIGINT", onInterrupt);
      signals.removeListener("SIGTERM", onTerminate);
    };
    signals.once("SIGINT", onInterrupt);
    signals.once("SIGTERM", onTerminate);
    child.once("error", error => { cleanup(); reject(error); });
    child.once("exit", code => { cleanup(); resolveExit(code ?? 1); });
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.chdir(root);
  try {
    const [profile = "gemma26", ...args] = process.argv.slice(2);
    process.exitCode = await launchLocalLlm(profile, args);
  } catch (error) {
    console.error(`[Gemma26 startup] ${error.message}`);
    process.exitCode = 1;
  }
}
