import nextEnv from "@next/env";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { configureLocalLlm, pinLocalModels } from "./local-llm-profiles.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const [profile = "custom", ...args] = process.argv.slice(2);
nextEnv.loadEnvConfig(process.cwd(), true);
configureLocalLlm(profile);
const load = tsLoader();
const { resolveDatabaseConfig } = load("lib/db-config.ts");
const { describeLlmConfiguration, inspectLocalLlmModels } = load("lib/ai/provider.ts");
const database = resolveDatabaseConfig("app").target;
await pinLocalModels(inspectLocalLlmModels);
console.info("[local evaluation startup]", { profile, database, llm: describeLlmConfiguration() });

const require = createRequire(import.meta.url);
const hasPort = args.some(arg => arg === "--port" || arg.startsWith("--port=") || arg === "-p");
const child = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "dev", "--webpack",
  ...args, "--hostname", "127.0.0.1", ...(hasPort ? [] : ["--port", "3000"])], { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
child.once("exit", code => { process.exitCode = code ?? 1; });
