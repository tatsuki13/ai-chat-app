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
  const label = profile === "openai" ? "OpenAI" : "Gemma26";
  if (profile === "openai") {
    if (!process.env.OPENAI_API_KEY?.trim()) throw new Error("OPENAI_API_KEY is not configured");
    Object.assign(process.env, {
      LLM_PROVIDER: "openai",
      LLM_DIALOGUE_PROVIDER: "openai",
      LLM_MINUTES_PROVIDER: "openai",
      LLM_LOCAL_ONLY: "0",
      OPENAI_DIALOGUE_MODEL: "gpt-6.1-terra",
      OPENAI_MINUTES_MODEL: "gpt-6.1-terra",
    });
  } else {
    configureLocalLlm(profile);
  }
  const { resolveDatabaseConfig } = load("lib/db-config.ts");
  const { describeLlmConfiguration, inspectLocalLlmModels } = load("lib/ai/provider.ts");
  const database = resolveDatabaseConfig("app").target;
  // Verify installed local weights before starting any application or audio service.
  if (profile !== "openai") await pinLocalModels(inspectLocalLlmModels);
  log(`[${label} startup]`, { profile, database, llm: describeLlmConfiguration() });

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
    console.error(`[${process.argv[2] === "openai" ? "OpenAI" : "Gemma26"} startup] ${error.message}`);
    process.exitCode = 1;
  }
}
