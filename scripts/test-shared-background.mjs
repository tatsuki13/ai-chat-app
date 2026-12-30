import assert from "node:assert/strict";
import { before, beforeEach, after, test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { sharedDialogueDatabase } from "./test-helpers/shared-dialogue-db.mjs";

const envKeys = ["ACP_SHARED_CONTEXT", "ACP_SHARED_BATCH_SIZE", "ACP_SHARED_MAX_BATCHES", "ACP_SHARED_CONTEXT_COUNT", "ACP_SHARED_MAX_INPUT_CHARS", "ACP_SHARED_WAIT_MS"];
const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
let database;
before(async () => { database = await sharedDialogueDatabase(); });
beforeEach(async () => {
  await database.reset();
  Object.assign(process.env, { ACP_SHARED_CONTEXT: "1", ACP_SHARED_BATCH_SIZE: "2", ACP_SHARED_MAX_BATCHES: "1", ACP_SHARED_CONTEXT_COUNT: "2" });
  delete process.env.ACP_SHARED_WAIT_MS;
});
after(async () => {
  await database?.close();
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key];
  }
});

function worker() {
  const calls = []; let respond;
  const load = tsLoader({
    "lib/prisma.ts": { prisma: database.prisma },
    "lib/ai/provider.ts": { describeLlmConfiguration: () => ({ dialogue: { model: "mock" } }), withLlmTrace: (_, run) => run() },
    "lib/ai/shared-dialogue-extraction.ts": { SHARED_EXTRACTION_PROMPT_VERSION: "worker-test-v1",
      extractSharedDialogueInformation: async input => {
        calls.push(structuredClone(input));
        if (respond) await respond(input, calls.length);
        return { information: [], unmatchedUtteranceIds: input.targetUtteranceIds };
      } },
  });
  const background = load("lib/server/shared-dialogue-background.ts");
  return { ...background, calls, respond(fn) { respond = fn; },
    run: () => background.runSharedAnalysis("s"), load };
}

test("durable pending signal shares the utterance transaction and rolls back on failure", async () => {
  const w = worker();
  await assert.rejects(database.prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe(`INSERT INTO utterances (id, session_id, speaker, text) VALUES ('new', 's', 'elder', '追加')`);
    await w.markSharedAnalysisPending("s", tx);
    throw new Error("rollback");
  }));
  assert.equal(await database.prisma.sharedAnalysisJob.count(), 0);
  assert.equal((await database.db.query(`SELECT id FROM utterances WHERE id = 'new'`)).rows.length, 0);
  await database.prisma.$transaction(tx => w.markSharedAnalysisPending("s", tx));
  await database.prisma.$transaction(tx => w.markSharedAnalysisPending("s", tx));
  assert.equal((await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } })).requestedGeneration, 2);
});

test("incremental batches resume from the durable cursor with bounded preceding context", async () => {
  const w = worker();
  assert.equal((await w.run()).outcome, "pending");
  assert.equal((await database.store.readSharedDialogueSnapshot("s")).version.processedThroughUtteranceId, "u2");
  assert.equal((await w.run()).outcome, "pending");
  assert.equal((await w.run()).outcome, "ready");
  assert.deepEqual(w.calls.map(call => call.targetUtteranceIds), [["u1", "u2"], ["u3", "u4"], ["u5"]]);
  assert.deepEqual(w.calls[2].sources.map(source => source.id), ["u3", "u4", "u5"]);
  assert.equal(w.calls[2].sources[0].ordinal, 0);
  const job = await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } });
  assert.equal(job.status, "ready"); assert.equal(job.leaseOwner, null);
  assert.equal((await w.run()).outcome, "ready"); assert.equal(w.calls.length, 3);
});

test("real extraction leaves omitted decisions unprocessed and recovers on explicit no-change decisions", async () => {
  const actualProvider = tsLoader()("lib/ai/provider.ts");
  let omit = true, calls = 0;
  const load = tsLoader({
    "lib/prisma.ts": { prisma: database.prisma },
    "lib/ai/provider.ts": { ...actualProvider,
      describeLlmConfiguration: () => ({ dialogue: { model: "mock" } }),
      withLlmTrace: (_, run) => run(), logLlmValidation() {},
      generateLlm: async request => {
        calls++;
        const payload = JSON.parse(request.messages[1].content);
        return { content: JSON.stringify({ information: [], decisionsByUtteranceId: omit ? {}
          : Object.fromEntries(payload.targetUtteranceIds.map(id => [id, "no_new_information"])) }), callId: "mock" };
      },
    },
  });
  const background = load("lib/server/shared-dialogue-background.ts");
  const failed = await background.runSharedAnalysis("s");
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.error, "shared_extraction_invalid_schema");
  assert.equal(await database.store.readSharedDialogueSnapshot("s"), null);
  assert.equal((await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } })).status, "failed");

  omit = false;
  await background.ensureSharedDialogueCurrent("s");
  const snapshot = await database.store.readSharedDialogueSnapshot("s");
  assert.equal(snapshot.version.sourceCount, 5);
  assert.equal(snapshot.version.processedThroughUtteranceId, "u5");
  assert.deepEqual(snapshot.current, []);
  const job = await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } });
  assert.equal(job.status, "ready"); assert.equal(job.lastError, null);
  const before = calls, revisions = await database.prisma.sharedDialogueVersion.count();
  assert.equal((await background.runSharedAnalysis("s")).outcome, "ready");
  assert.equal(calls, before);
  assert.equal(await database.prisma.sharedDialogueVersion.count(), revisions);
});

test("minutes preparation resumes bounded analysis until every saved utterance is processed", async () => {
  const w = worker();
  await w.ensureSharedDialogueCurrent("s");
  assert.deepEqual(w.calls.map(call => call.targetUtteranceIds), [["u1", "u2"], ["u3", "u4"], ["u5"]]);
  assert.equal((await database.store.readSharedDialogueSnapshot("s")).version.sourceCount, 5);
  assert.equal((await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } })).status, "ready");
});

test("old masked analysis is rebuilt from the first original utterance even with an unchanged cursor", async () => {
  process.env.ACP_SHARED_MAX_BATCHES = "8";
  const w = worker();
  assert.equal((await w.run()).outcome, "ready");
  const old = await database.store.readSharedDialogueSnapshot("s");
  const { inputTextVersion: _oldVersion, ...legacyConfig } = old.version.analysisConfig;
  await database.prisma.sharedDialogueVersion.update({ where: { id: old.version.id }, data: { analysisConfig: legacyConfig } });
  const calls = w.calls.length;
  process.env.ACP_SHARED_MAX_BATCHES = "1";
  assert.equal((await w.run()).outcome, "pending");
  assert.deepEqual(w.calls[calls].targetUtteranceIds, ["u1", "u2"]);
  const rebuilding = await database.store.readSharedDialogueSnapshot("s");
  assert.equal(rebuilding.version.sourceCount, 2);
  assert.equal(rebuilding.version.analysisConfig.inputTextVersion, "raw-text-v1");
  assert.equal(rebuilding.version.analysisConfig.rebuild.complete, false);
  await w.ensureSharedDialogueCurrent("s");
  assert.equal((await database.store.readSharedDialogueSnapshot("s")).version.sourceCount, 5);
  assert.equal((await database.store.readSharedDialogueSnapshot("s", old.version.revision)).version.id, old.version.id);
});

test("minutes preparation stops on real analysis failure without advancing the cursor", async () => {
  const w = worker();
  w.respond(() => { throw new Error("inference failed"); });
  await assert.rejects(w.ensureSharedDialogueCurrent("s"), error => error.code === "shared_analysis_failed");
  assert.equal(w.calls.length, 1);
  assert.equal(await database.store.readSharedDialogueSnapshot("s"), null);
});

test("minutes preparation respects its wait budget while analysis remains incomplete", async () => {
  process.env.ACP_SHARED_WAIT_MS = "100";
  const w = worker();
  w.respond(() => new Promise(resolve => setTimeout(resolve, 110)));
  await assert.rejects(w.ensureSharedDialogueCurrent("s"), error => error.code === "shared_analysis_wait_timeout");
  assert.equal(w.calls.length, 1);
  assert.equal((await database.store.readSharedDialogueSnapshot("s")).version.sourceCount, 2);
});

test("disabled shared mode does not enqueue or infer", async () => {
  process.env.ACP_SHARED_CONTEXT = "0";
  const w = worker();
  await database.prisma.$transaction(tx => w.markSharedAnalysisPending("s", tx));
  assert.equal((await w.run()).outcome, "disabled");
  assert.equal(w.calls.length, 0); assert.equal(await database.prisma.sharedAnalysisJob.count(), 0);
});

test("an active lease rejects duplicate work and an expired lease can be reclaimed", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8";
  const w = worker();
  await database.prisma.sharedAnalysisJob.create({ data: { sessionId: "s", leaseOwner: "other", leaseExpiresAt: new Date(Date.now() + 60000), status: "running" } });
  assert.equal((await w.run()).outcome, "busy"); assert.equal(w.calls.length, 0);
  await database.prisma.sharedAnalysisJob.update({ where: { sessionId: "s" }, data: { leaseExpiresAt: new Date(0) } });
  assert.equal((await w.run()).outcome, "ready"); assert.equal(w.calls.length, 1);
});

test("parallel triggers share one inference owner", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8";
  const w = worker(); let started, release;
  const ready = new Promise(resolve => { started = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  w.respond(async () => { started(); await gate; });
  const running = w.run(); await ready;
  assert.equal((await w.run()).outcome, "busy");
  release(); assert.equal((await running).outcome, "ready"); assert.equal(w.calls.length, 1);
});

test("inference failure never advances a cursor and can be retried without raw error disclosure", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8";
  const w = worker(); w.respond(() => { throw new Error("private-participant-text"); });
  const failed = await w.run(); assert.equal(failed.outcome, "failed");
  assert.equal(await database.store.readSharedDialogueSnapshot("s"), null);
  const job = await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } });
  assert.equal(job.lastError, "shared_analysis_failed"); assert.equal(job.leaseOwner, null);
  w.respond(null); assert.equal((await w.run()).outcome, "ready");
  assert.equal(w.calls.length, 2); assert.deepEqual(w.calls[0].targetUtteranceIds, w.calls[1].targetUtteranceIds);
});

test("a worker that loses its lease cannot commit or overwrite the replacement job", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8";
  const w = worker();
  w.respond(async () => database.prisma.sharedAnalysisJob.update({ where: { sessionId: "s" },
    data: { leaseOwner: "replacement", leaseExpiresAt: new Date(Date.now() + 60000), status: "running" } }));
  const result = await w.run(); assert.equal(result.error, "shared_analysis_lease_lost");
  assert.equal(await database.store.readSharedDialogueSnapshot("s"), null);
  const job = await database.prisma.sharedAnalysisJob.findUnique({ where: { sessionId: "s" } });
  assert.equal(job.leaseOwner, "replacement"); assert.equal(job.status, "running");
});

test("an edit during inference rejects stale extraction; the next run reanalyses current text", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8";
  const w = worker();
  w.respond(async (_, count) => { if (count === 1) await database.db.exec(`UPDATE utterances SET text='変更後', updated_at='2026-01-02' WHERE id='u2'`); });
  assert.equal((await w.run()).error, "shared_sources_changed");
  assert.equal(await database.store.readSharedDialogueSnapshot("s"), null);
  assert.equal((await w.run()).outcome, "ready");
  assert.equal(w.calls[1].sources.find(source => source.id === "u2").text, "変更後");
});

test("a write during inference remains pending and is analysed before marking ready", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8"; process.env.ACP_SHARED_MAX_BATCHES = "3";
  const w = worker();
  w.respond(async (_, count) => {
    if (count !== 1) return;
    await database.prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(`INSERT INTO utterances (id, session_id, speaker, text, created_at, updated_at)
        VALUES ('u6', 's', 'elder', '新しい希望', '2026-01-01T00:00:06', '2026-01-01T00:00:06')`);
      await w.markSharedAnalysisPending("s", tx);
    });
  });
  assert.equal((await w.run()).outcome, "ready");
  assert.deepEqual(w.calls.map(call => call.targetUtteranceIds), [["u1", "u2", "u3", "u4", "u5"], ["u6"]]);
  assert.equal((await database.store.readSharedDialogueSnapshot("s")).version.processedThroughUtteranceId, "u6");
});

test("changed source history forces a complete reanalysis instead of moving an old cursor", async () => {
  process.env.ACP_SHARED_BATCH_SIZE = "8";
  const w = worker(); await w.run();
  await database.db.exec(`DELETE FROM utterances WHERE id='u2'`);
  await w.run();
  assert.deepEqual(w.calls[1].targetUtteranceIds, ["u1", "u3", "u4", "u5"]);
  const previous = await database.store.readSharedDialogueSnapshot("s", 1);
  assert.equal(previous.sources.find(source => source.id === "u2").text, "庭の手入れです。");
});

test("empty dialogue reaches ready without an inference call", async () => {
  const w = worker(); await database.db.exec(`DELETE FROM utterances WHERE session_id='s'`);
  assert.equal((await w.run()).outcome, "ready"); assert.equal(w.calls.length, 0);
  assert.equal((await database.store.readSharedDialogueSnapshot("s")).version.sourceCount, 0);
});

test('edited and configuration-changed reanalysis checkpoint bounded prefixes and hide incomplete rebuilds',async()=>{
 process.env.ACP_SHARED_BATCH_SIZE='8';const w=worker();assert.equal((await w.run()).outcome,'ready');
 await database.db.exec("UPDATE utterances SET text='あとから変更した希望', updated_at='2026-02-01' WHERE id='u2'");
 process.env.ACP_SHARED_BATCH_SIZE='2';
 assert.equal((await w.run()).outcome,'pending');
 let partial=await database.store.readSharedDialogueSnapshot('s');assert.equal(partial.version.sourceCount,2);assert.equal(partial.version.analysisConfig.rebuild.complete,false);assert.equal(partial.usableInformation.length,0);
 const view=w.load('lib/ai/shared-dialogue-view.ts').sharedMemoryFromSnapshot(partial,(await database.store.captureSharedDialogueInput('s')).sources);
 assert.equal(view.sourceChanged,true);assert.equal(view.pendingUtterances.length,5);
 assert.equal((await w.run()).outcome,'pending');assert.equal((await w.run()).outcome,'ready');
 const full=await database.store.readSharedDialogueSnapshot('s');assert.equal(full.version.sourceCount,5);assert.equal(full.version.analysisConfig.rebuild.complete,true);
 assert.deepEqual(w.calls.slice(1).map(c=>c.targetUtteranceIds),[['u1','u2'],['u3','u4'],['u5']]);
 const n=await database.prisma.sharedDialogueVersion.count();assert.equal((await w.run()).outcome,'ready');assert.equal(await database.prisma.sharedDialogueVersion.count(),n);
 // Configuration-only rebuild must also split instead of publishing old/new information together.
 process.env.ACP_SHARED_CONTEXT_COUNT='3';assert.equal((await w.run()).outcome,'pending');partial=await database.store.readSharedDialogueSnapshot('s');assert.equal(partial.version.sourceCount,2);assert.equal(partial.version.analysisConfig.rebuild.complete,false);
});

test('output-budget failures halve the target batch in the use case and never advance a failed range',async()=>{
 const w=worker();const {SharedDialogueError}=w.load('lib/ai/shared-dialogue.ts');
 w.respond(input=>{if(input.targetUtteranceIds.length>1)throw new SharedDialogueError('shared_output_limit')});
 assert.equal((await w.run()).outcome,'pending');assert.deepEqual(w.calls.map(c=>c.targetUtteranceIds),[['u1','u2'],['u1']]);
 assert.equal((await database.store.readSharedDialogueSnapshot('s')).version.sourceCount,1);
 w.respond(()=>{throw new SharedDialogueError('shared_input_budget_exceeded')});
 const before=await database.prisma.sharedDialogueVersion.count();assert.equal((await w.run()).outcome,'failed');assert.equal(await database.prisma.sharedDialogueVersion.count(),before);
 assert.equal((await database.store.readSharedDialogueSnapshot('s')).version.sourceCount,1);
});

test('exhausted multi-target validation narrows the batch and stores only the successful prefix',async()=>{
 process.env.ACP_SHARED_BATCH_SIZE='4';const w=worker();const {SharedDialogueError}=w.load('lib/ai/shared-dialogue.ts');
 w.respond(input=>{if(input.targetUtteranceIds.length>1)throw new SharedDialogueError('shared_extraction_incomplete_coverage')});
 assert.equal((await w.run()).outcome,'pending');assert.deepEqual(w.calls.map(c=>c.targetUtteranceIds.length),[4,2,1]);
 assert.equal((await database.store.readSharedDialogueSnapshot('s')).version.sourceCount,1);
});
