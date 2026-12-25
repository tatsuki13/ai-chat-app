import { mkdir, readFile, writeFile, open } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { CONDITIONS, evaluationPlan, reviewTemplate, scriptFingerprint, summarizeEvaluation } from "./preacp-evaluation.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(import.meta.url);

export function parseEvaluationArgs(args) {
  const values = {}, flags = new Set(), booleans = new Set(["--dry-run", "--worker"]);
  const allowed = new Set(["--out", "--script", "--trials", "--conditions", "--warmups", "--final-attempts", "--sample-ms",
    "--daemon-parallelism", "--condition", "--trial", "--report-id", "--report", "--summarize"]);
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (flags.has(key)) throw new Error("duplicate_evaluation_option");
    flags.add(key);
    if (booleans.has(key)) { values[key] = true; continue; }
    if (!allowed.has(key) || !args[index + 1] || args[index + 1].startsWith("--")) throw new Error("invalid_evaluation_option");
    values[key] = args[++index];
  }
  const integer = (key, fallback, low, high) => {
    const raw = values[key] ?? String(fallback);
    if (!/^\d+$/.test(raw) || Number(raw) < low || Number(raw) > high) throw new Error(`invalid_${key.slice(2)}`);
    return Number(raw);
  };
  const conditions = values["--conditions"]?.split(",") ?? Object.keys(CONDITIONS);
  if (!conditions.length || new Set(conditions).size !== conditions.length || conditions.some(id => !Object.hasOwn(CONDITIONS, id))) throw new Error("invalid_conditions");
  const worker = values["--worker"] === true;
  if (values["--summarize"] && (worker || values["--dry-run"])) throw new Error("invalid_summary_options");
  if (worker && (!Object.hasOwn(CONDITIONS, values["--condition"]) || !values["--report"]
    || !/^[A-Za-z0-9_-]{1,100}$/.test(values["--report-id"] ?? "") || values["--dry-run"])) throw new Error("invalid_worker_options");
  if (!worker && ["--condition", "--trial", "--report", "--report-id"].some(key => flags.has(key))) throw new Error("worker_options_require_worker");
  return {
    worker, dryRun: values["--dry-run"] === true,
    summaryDir: values["--summarize"] ? resolve(values["--summarize"]) : null,
    scriptPath: resolve(values["--script"] ?? join(root, "scripts/fixtures/preacp-evaluation.json")),
    out: resolve(values["--out"] ?? join(root, "logs/preacp-evaluation", `${Date.now()}-${randomUUID().slice(0, 8)}`)),
    trials: integer("--trials", 1, 1, 100), conditions,
    warmups: integer("--warmups", 1, 0, 20), finalAttempts: integer("--final-attempts", 2, 1, 10),
    sampleIntervalMs: integer("--sample-ms", 1000, 100, 60000),
    daemonParallelismDeclared: flags.has("--daemon-parallelism") ? integer("--daemon-parallelism", 1, 1, 2) : null,
    condition: values["--condition"], trial: integer("--trial", 1, 1, 100),
    reportId: values["--report-id"], reportPath: values["--report"] ? resolve(values["--report"]) : undefined,
  };
}

export async function evaluationMain(args) {
  const options = parseEvaluationArgs(args);
  if (options.summaryDir) {
    const manifest = JSON.parse(await readFile(join(options.summaryDir, "manifest.json"), "utf8"));
    const reference = JSON.parse(await readFile(join(options.summaryDir, "script.json"), "utf8"));
    if (scriptFingerprint(reference) !== manifest.scriptFingerprint) throw new Error("changed_reference_script");
    const reports = [], reviews = [];
    for (const name of manifest.reports) {
      if (!/^[ABCD]-\d{3}(?:\.worker-failure)?\.json$/.test(name)) throw new Error("invalid_report_filename");
      const report = JSON.parse(await readFile(join(options.summaryDir, name), "utf8")); reports.push(report);
      try {
        const review = JSON.parse(await readFile(join(options.summaryDir, name.replace(/\.json$/, ".review.json")), "utf8"));
        if (!Array.isArray(review.facts) || review.facts.length !== reference.expectedFacts.length
          || new Set(review.facts.map(fact => fact.id)).size !== reference.expectedFacts.length
          || review.facts.some(fact => !reference.expectedFacts.some(expected => expected.id === fact.id))) throw new Error("changed_review_reference");
        reviews.push(review);
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const path = join(options.summaryDir, `summary-reviewed-${Date.now()}.json`);
    await writeFile(path, JSON.stringify(summarizeEvaluation(reports, reviews), null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.info(`Reviewed summary: ${path}`); return 0;
  }
  const script = JSON.parse(await readFile(options.scriptPath, "utf8"));
  const plan = evaluationPlan({ script, trials: options.trials, conditions: options.conditions });
  if (options.worker) {
    const { runRealEvaluation } = await import("./preacp-evaluation-runtime.mjs");
    const report = await runRealEvaluation({ ...options, script, root });
    await writeFile(options.reportPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await writeFile(options.reportPath.replace(/\.json$/, "") + ".review.json",
      JSON.stringify(reviewTemplate(script, report), null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return report.success ? 0 : 1;
  }
  await mkdir(dirname(options.out), { recursive: true });
  await mkdir(options.out); // A fresh directory prevents accidental overwrites and mixed runs.
  const manifest = { ...plan, options: { warmups: options.warmups, finalAttempts: options.finalAttempts,
    sampleIntervalMs: options.sampleIntervalMs, daemonParallelismDeclared: options.daemonParallelismDeclared },
    createdAt: new Date().toISOString(), reports: [] };
  const manifestPath = join(options.out, "manifest.json");
  const frozenScript = join(options.out, "script.json");
  await writeFile(frozenScript, JSON.stringify(script, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  if (options.dryRun) { console.info(`Evaluation plan only: ${manifestPath}`); return 0; }
  let child, interrupted = false;
  const interrupt = () => { interrupted = true; child?.kill("SIGINT"); };
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt);
  const reports = []; let saved = false;
  try {
    manifest.status = "running";
    for (const job of plan.jobs) {
      if (interrupted) break;
      const name = `${job.condition}-${String(job.trial).padStart(3, "0")}`;
      const reportPath = join(options.out, `${name}.json`);
      const log = await open(join(options.out, `${name}.log`), "wx", 0o600);
      const reportId = `${randomUUID()}-${job.condition}-${job.trial}`;
      const workerArgs = [cliPath, "--worker", "--condition", job.condition, "--trial", String(job.trial), "--report-id", reportId,
        "--report", reportPath, "--script", frozenScript, "--warmups", String(options.warmups),
        "--final-attempts", String(options.finalAttempts), "--sample-ms", String(options.sampleIntervalMs)];
      if (options.daemonParallelismDeclared !== null) workerArgs.push("--daemon-parallelism", String(options.daemonParallelismDeclared));
      let exitCode;
      try {
        exitCode = await new Promise(resolveExit => {
          child = spawn(process.execPath, workerArgs, { cwd: root, stdio: ["ignore", log.fd, log.fd],
            env: { ...process.env, OPENAI_API_KEY: "", DB_PROVIDER: "local", DB_LOCAL_ONLY: "1", LLM_LOCAL_ONLY: "1" } });
          child.once("error", () => resolveExit(1));
          child.once("close", code => resolveExit(code ?? 1));
        });
      } finally { child = undefined; await log.close(); }
      let report, rawReport, reportName = `${name}.json`;
      try { rawReport = await readFile(reportPath, "utf8"); report = JSON.parse(rawReport); }
      catch {
        report = { reportId, condition: job.condition, trial: job.trial, scriptFingerprint: plan.scriptFingerprint,
          success: false, failure: { stage: "worker", code: interrupted ? "interrupted" : `worker_exit_${exitCode}` } };
        if (rawReport !== undefined) reportName = `${name}.worker-failure.json`;
        await writeFile(join(options.out, reportName), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      }
      reports.push(report); manifest.reports.push(reportName);
      console.info(`${name}: ${report.success ? "completed; semantic review required" : "failed"}`);
      if (report.failure?.stage === "preflight") { manifest.status = "preflight_failed"; break; }
    }
    if (interrupted) manifest.status = "interrupted";
    else if (manifest.status !== "preflight_failed") manifest.status = reports.every(report => report.success) ? "completed_pending_review" : "completed_with_failures";
    manifest.finishedAt = new Date().toISOString();
    const summary = summarizeEvaluation(reports);
    await writeFile(join(options.out, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    saved = true;
    return interrupted ? 130 : reports.length === plan.jobs.length && reports.every(report => report.success) ? 0 : 1;
  } finally {
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
    if (!saved) {
      manifest.status = interrupted ? "interrupted" : "evaluation_failed";
      manifest.finishedAt = new Date().toISOString();
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.chdir(root);
  evaluationMain(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error(error.message); process.exitCode = 1;
  });
}
