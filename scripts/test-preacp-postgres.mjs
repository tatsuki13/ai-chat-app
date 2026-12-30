import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { testDatabaseConfig, verifyTestDatabase } from "./test-helpers/local-postgres.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";

// Refuse ordinary application databases. Only synthetic sessions created below are deleted.
const config = testDatabaseConfig();
await verifyTestDatabase(config);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: config.connectionString, max: 8 }) });
const load = tsLoader({ "lib/prisma.ts": { prisma } });
const store = load("lib/server/shared-dialogue-store.ts");
const acp = load("lib/acp-mvp.ts");
const view = load("lib/ai/shared-dialogue-view.ts");
const oldShared = process.env.ACP_SHARED_CONTEXT, oldMinutes = process.env.ACP_MINUTES_MODE, oldBatch = process.env.ACP_SHARED_BATCH_SIZE;
process.env.ACP_SHARED_CONTEXT = "1"; process.env.ACP_MINUTES_MODE = "theme";
// Existing finalization fixtures intentionally produce one extraction for all four utterances.
process.env.ACP_SHARED_BATCH_SIZE = "8";
after(async () => {
  await prisma.$disconnect();
  if (oldShared === undefined) delete process.env.ACP_SHARED_CONTEXT; else process.env.ACP_SHARED_CONTEXT = oldShared;
  if (oldMinutes === undefined) delete process.env.ACP_MINUTES_MODE; else process.env.ACP_MINUTES_MODE = oldMinutes;
  if (oldBatch === undefined) delete process.env.ACP_SHARED_BATCH_SIZE; else process.env.ACP_SHARED_BATCH_SIZE = oldBatch;
});
const analysisConfig = { promptVersion: "synthetic-pg17-v1", inputTextVersion: "raw-text-v1" };
const slot = mainSlotId => ({ mainSlotId, subSlotId: acp.getSubSlotDefinitions().find(d => d.mainSlotId === mainSlotId).id });
async function fixture(run) {
  const sessionId = `SYNTH-PREACP-PG17-${randomUUID()}`;
  await prisma.session.create({ data: { id: sessionId } });
  try {
    const start = Date.now() - 10000;
    const utterances = [];
    for (const [index, text] of ["何を続けたいですか。", "庭の手入れを続けたいです。", "それはなぜですか。", "気持ちが落ち着くからです。"].entries()) {
      utterances.push(await prisma.sessionUtterance.create({ data: {
        sessionId, speaker: index % 2 ? "elder" : "caregiver", text,
        topicId: index < 2 ? "current_life_values" : "future_life_continuity",
        createdAt: new Date(start + index),
      } }));
    }
    await prisma.slotSubState.create({ data: { sessionId, ...slot("current_life_values"),
      completion: "partial", responseState: "declined", evidenceUtteranceIds: [], canAskAgain: false, isDeferred: true } });
    const ids = utterances.map(row => row.id);
    const information = () => ({ content: "気持ちが落ち着く庭の手入れを続けたい。", subjectSpeaker: "elder",
      relationType: "initial", previousRevisionId: null,
      slotAssignments: [slot("current_life_values"), slot("future_life_continuity")],
      evidencePairs: [[0, 1], [2, 3]].map(([from, to]) => ({ contextUtteranceIds: [ids[from]],
        evidenceUtteranceIds: [ids[to]], startUtteranceId: ids[from], endUtteranceId: ids[to] })) });
    await run({ sessionId, ids, utterances, information });
  } finally { await prisma.session.delete({ where: { id: sessionId } }); }
}
const save = async (f, information = [f.information()]) => store.saveSharedDialogueAnalysis({
  ...await store.captureSharedDialogueInput(f.sessionId), analysisConfig, information,
});
async function context(f) {
  const captured = await store.captureSharedDialogueInput(f.sessionId);
  return { sessionId: f.sessionId, slotStates: acp.createEmptySlotStates(), subSlotStates: [],
    utterances: captured.sources.map(row => ({ id: row.id, speaker: row.speaker, text: row.text,
      topic_id: row.topicId, created_at: row.createdAt })),
    sharedDialogue: view.sharedMemoryFromSnapshot(await store.readSharedDialogueSnapshot(f.sessionId), captured.sources) };
}

test("PG17 preserves paired ranges, cross-theme assignments, history and independent refusal states", async () => fixture(async f => {
  const before = await prisma.slotSubState.findMany({ where: { sessionId: f.sessionId } });
  await save(f);
  const first = await store.readSharedDialogueSnapshot(f.sessionId);
  assert.equal(first.current[0].evidencePairs.length, 2);
  assert.deepEqual(first.current[0].evidencePairs.map(p => p.evidence[0].id), [f.ids[1], f.ids[3]]);
  assert.deepEqual(first.current[0].evidencePairs[0].dialogue.map(s => s.id), f.ids.slice(0, 2));
  assert.equal(first.current[0].slotAssignments.length, 2);
  await save(f, [{ ...f.information(), content: "庭の手入れでは手助けを希望する。", relationType: "changes",
    previousRevisionId: first.current[0].id }]);
  const current = await store.readSharedDialogueSnapshot(f.sessionId);
  assert.equal(current.version.revision, 2); assert.equal(current.history.length, 2);
  assert.equal(current.current[0].previousRevisionId, first.current[0].id);
  assert.deepEqual(await prisma.slotSubState.findMany({ where: { sessionId: f.sessionId } }), before);
  await prisma.sessionUtterance.update({ where: { id: f.ids[1] }, data: { text: "現在は希望を保留しています。" } });
  const archived = await store.readSharedDialogueSnapshot(f.sessionId, 1);
  assert.equal(archived.current[0].evidencePairs[0].evidence[0].text, f.utterances[1].text);
  const live = await context(f);
  assert.equal(live.sharedDialogue.sourceChanged, true);
  assert.equal(live.sharedDialogue.information.length, 0);
  assert.equal(live.sharedDialogue.pendingUtterances.length, 4);
}));

test("PG17 session locks serialize competing versions and exact retries are idempotent", async () => fixture(async f => {
  const captured = await store.captureSharedDialogueInput(f.sessionId);
  const inputs = ["left", "right"].map(writer => ({ ...captured,
    analysisConfig: { ...analysisConfig, writer }, information: [f.information()] }));
  const results = await Promise.allSettled(inputs.map(input => store.saveSharedDialogueAnalysis(input)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.code, "shared_revision_conflict");
  const winner = results.findIndex(r => r.status === "fulfilled");
  assert.equal((await store.saveSharedDialogueAnalysis(inputs[winner])).replayed, true);
  assert.equal(await prisma.sharedDialogueVersion.count({ where: { sessionId: f.sessionId } }), 1);
}));

test("PG17 rejects changed sources atomically without advancing the analysis cursor", async () => fixture(async f => {
  const captured = await store.captureSharedDialogueInput(f.sessionId);
  await prisma.sessionUtterance.update({ where: { id: f.ids[1] }, data: { text: "訂正した発言です。" } });
  await assert.rejects(store.saveSharedDialogueAnalysis({ ...captured, analysisConfig, information: [f.information()] }),
    error => error.code === "shared_sources_changed");
  assert.equal(await prisma.sharedDialogueVersion.count({ where: { sessionId: f.sessionId } }), 0);
}));

test("PG17 durable background failures release ownership and a fresh worker resumes without changing questions", async () => fixture(async f => {
  let fail = true;
  const mocks = {
    "lib/prisma.ts": { prisma },
    "lib/ai/provider.ts": { describeLlmConfiguration: () => ({ dialogue: { model: "synthetic" } }), withLlmTrace: (_trace, run) => run() },
    "lib/ai/shared-dialogue-extraction.ts": { SHARED_EXTRACTION_PROMPT_VERSION: "pg17-background",
      extractSharedDialogueInformation: async () => { if (fail) throw Error("synthetic failure"); return { information: [f.information()] }; } },
  };
  const before = await prisma.slotSubState.findMany({ where: { sessionId: f.sessionId } });
  const background = tsLoader(mocks)("lib/server/shared-dialogue-background.ts");
  await prisma.$transaction(tx => background.markSharedAnalysisPending(f.sessionId, tx));
  assert.equal((await background.runSharedAnalysis(f.sessionId)).outcome, "failed");
  assert.equal(await prisma.sharedDialogueVersion.count({ where: { sessionId: f.sessionId } }), 0);
  const failed = await prisma.sharedAnalysisJob.findUniqueOrThrow({ where: { sessionId: f.sessionId } });
  assert.equal(failed.status, "failed"); assert.equal(failed.leaseOwner, null);
  fail = false;
  assert.equal((await tsLoader(mocks)("lib/server/shared-dialogue-background.ts").runSharedAnalysis(f.sessionId)).outcome, "ready");
  const ready = await prisma.sharedAnalysisJob.findUniqueOrThrow({ where: { sessionId: f.sessionId } });
  assert.equal(ready.attempts, 2); assert.equal(ready.leaseOwner, null);
  assert.equal((await context(f)).sharedDialogue.pendingUtterances.length, 0);
  assert.deepEqual(await prisma.slotSubState.findMany({ where: { sessionId: f.sessionId } }), before);
}));

test("PG17 immutable checkpoints survive competing writes and a new module instance", async () => fixture(async f => {
  const parts = load("lib/server/minute-parts.ts");
  const key = { sessionId: f.sessionId, inputVersion: "synthetic-version", partId: "current_life_values" };
  const calls = [
    parts.saveMinutePart({ ...key, content: { value: "first" } }),
    parts.saveMinutePart({ ...key, content: { value: "second" } }),
    parts.saveMinutePart({ ...key, error: "synthetic failure" }),
  ];
  await Promise.all(calls);
  const saved = await parts.loadMinutePart(f.sessionId, key.inputVersion, key.partId);
  assert.ok(["first", "second"].includes(saved.value));
  await parts.saveMinutePart({ ...key, error: "late failure" });
  const restarted = tsLoader({ "lib/prisma.ts": { prisma } })("lib/server/minute-parts.ts");
  assert.deepEqual(await restarted.loadMinutePart(f.sessionId, key.inputVersion, key.partId), saved);
  assert.equal(await prisma.minutePart.count({ where: { sessionId: f.sessionId } }), 1);
}));

test("PG17 finalization API retries only a failed theme, preserves the open session and saves an idempotent result", async () => fixture(async f => {
  const before = await prisma.slotSubState.findMany({ where: { sessionId: f.sessionId } });
  const calls = [], failedTheme = acp.DISCUSSION_TOPICS[2].id;
  let fail = true;
  const mocks = {
    "lib/prisma.ts": { prisma },
    "lib/ai/provider.ts": {
      describeLlmConfiguration: () => ({ localOnly: true, dialogue: { model: "synthetic" }, minutes: { model: "synthetic" } }),
      getLocalLlmSessionProfile: () => null, withLlmTrace: (_trace, run) => run(),
    },
    "lib/ai/shared-dialogue-extraction.ts": { SHARED_EXTRACTION_PROMPT_VERSION: "pg17-finalization",
      extractSharedDialogueInformation: async () => ({ information: [f.information()] }) },
    "lib/llm.ts": {
      generateFinalMinutes: () => assert.fail("must use theme generation"),
      generateFinalMinutesPart: async request => {
        const key = request.themeId ?? "overall_summary"; calls.push(key);
        if (fail && key === failedTheme) throw Error("synthetic failure");
        const currentThought = ["current_life_values", "future_life_continuity"].includes(key)
          ? { text: "庭の手入れを続けたいと話している。", sourceUtteranceIds: [f.ids[1]], sourceAspectIds: [] } : null;
        return { content: request.themeId ? { narratives: { [key]: { currentThought,
          background: null, conditions: [], uncertainties: [], tensions: [], confirmationNeeded: [] } } }
          : { overall_summary: { core_values: [], cross_theme_connections: [], undecided_things: [] } },
          meta: { source: "ollama", llmSucceeded: true } };
      },
    },
  };
  const firstLoader = tsLoader(mocks);
  assert.equal((await firstLoader("lib/server/shared-dialogue-background.ts").runSharedAnalysis(f.sessionId)).outcome, "ready");
  const request = (loader, requestId) => loader("app/api/ai/final-minutes/route.ts").POST(new Request("http://localhost/api/ai/final-minutes", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: f.sessionId, request_id: requestId, finalize: true }),
  }));
  const failedId = randomUUID();
  const failed = await request(firstLoader, failedId);
  assert.equal(failed.status, 503); assert.equal((await failed.json()).retryable, true);
  assert.equal((await prisma.aIActionEvent.findUniqueOrThrow({ where: { id: failedId } })).result, "failed");
  assert.equal(calls.length, 6); assert.ok(!calls.includes("overall_summary"));
  assert.equal(await prisma.minutePart.count({ where: { sessionId: f.sessionId, status: "succeeded" } }), 5);
  assert.equal(await prisma.finalMinute.count({ where: { sessionId: f.sessionId } }), 0);
  assert.equal((await prisma.session.findUniqueOrThrow({ where: { id: f.sessionId } })).endedAt, null);
  fail = false;
  const completedId = randomUUID(), restarted = tsLoader(mocks);
  const completed = await request(restarted, completedId);
  assert.equal(completed.status, 200);
  const response = await completed.json();
  const result = { json: response.final_minutes.json };
  assert.equal(response.slot_update_outcome, "not_updated_shared_context");
  const stored = await prisma.finalMinute.findUniqueOrThrow({ where: { id: response.final_minutes.id } });
  assert.equal(stored.markdown, response.final_minutes.markdown);
  assert.ok((await prisma.session.findUniqueOrThrow({ where: { id: f.sessionId } })).endedAt instanceof Date);
  assert.deepEqual(calls.slice(6), [failedTheme, "overall_summary"]);
  assert.equal(result.json.shared_dialogue.version.revision, 1);
  const parts = await prisma.minutePart.findMany({ where: { sessionId: f.sessionId } });
  assert.equal(parts.length, 7); assert.ok(parts.every(p => p.status === "succeeded"));
  assert.ok(parts.every(p => p.inputVersion === result.json.acp_minutes_generation.inputVersion));
  const savedContext = await restarted("lib/acp-store.ts").getSessionContext(f.sessionId);
  await tsLoader(mocks)("lib/ai/final-minutes.ts").generateFinalMinutes({ ...savedContext,
    sessionId: f.sessionId, participantCode: savedContext.session.participantCode });
  assert.equal(calls.length, 8);
  const replay = await request(restarted, completedId);
  assert.equal(replay.status, 200); assert.equal((await replay.json()).idempotent_replay, true);
  assert.equal(await prisma.finalMinute.count({ where: { sessionId: f.sessionId } }), 1);
  assert.deepEqual(await prisma.slotSubState.findMany({ where: { sessionId: f.sessionId } }), before);
}));

test("PG17 small batches resume, rebuild privately after an edit and keep archived evidence immutable",async()=>fixture(async f=>{
 const batch=process.env.ACP_SHARED_BATCH_SIZE,max=process.env.ACP_SHARED_MAX_BATCHES;
 process.env.ACP_SHARED_BATCH_SIZE="2";process.env.ACP_SHARED_MAX_BATCHES="1";
 try{
  const before=await prisma.slotSubState.findMany({where:{sessionId:f.sessionId}});let calls=0;
  const mocks={"lib/prisma.ts":{prisma},"lib/ai/provider.ts":{describeLlmConfiguration:()=>({dialogue:{model:"synthetic"}}),withLlmTrace:(_,run)=>run()},
   "lib/ai/shared-dialogue-extraction.ts":{SHARED_EXTRACTION_PROMPT_VERSION:"pg17-small-batches",extractSharedDialogueInformation:async input=>{
    calls++;const initial=input.targetUtteranceIds.includes(f.ids[1]);const info=f.information();
    info.content=input.sources.find(u=>u.id===f.ids[1]).text+(initial?"":input.sources.find(u=>u.id===f.ids[3]).text);
    if(initial)info.evidencePairs=info.evidencePairs.slice(0,1);else{info.relationType="supplements";info.previousRevisionId=input.existingInformation[0].id;}
    return{information:[info],unmatchedUtteranceIds:[]};}}};
  const worker=tsLoader(mocks)("lib/server/shared-dialogue-background.ts");
  assert.equal((await worker.runSharedAnalysis(f.sessionId)).outcome,"pending");
  let snapshot=await store.readSharedDialogueSnapshot(f.sessionId);assert.equal(snapshot.version.sourceCount,2);assert.equal(snapshot.current.length,1);
  assert.equal((await worker.runSharedAnalysis(f.sessionId)).outcome,"ready");snapshot=await store.readSharedDialogueSnapshot(f.sessionId);
  const oldRevision=snapshot.version.revision;assert.equal(snapshot.version.sourceCount,4);assert.equal(snapshot.current.length,1);assert.equal(snapshot.history.length,2);
  assert.equal((await worker.runSharedAnalysis(f.sessionId)).outcome,"ready");assert.equal(calls,2);
  await prisma.sessionUtterance.update({where:{id:f.ids[1]},data:{text:"庭の手入れを無理なく続けたいです。"}});
  assert.equal((await worker.runSharedAnalysis(f.sessionId)).outcome,"pending");snapshot=await store.readSharedDialogueSnapshot(f.sessionId);
  assert.equal(snapshot.version.analysisConfig.rebuild.complete,false);assert.equal(snapshot.usableInformation.length,0);
  const pending=await context(f);assert.equal(pending.sharedDialogue.sourceChanged,true);assert.equal(pending.sharedDialogue.pendingUtterances.length,4);
  assert.equal((await worker.runSharedAnalysis(f.sessionId)).outcome,"ready");snapshot=await store.readSharedDialogueSnapshot(f.sessionId);
  assert.equal(snapshot.version.analysisConfig.rebuild.complete,true);assert.equal(snapshot.current.length,1);assert.match(snapshot.current[0].content,/無理なく/);
  const archived=await store.readSharedDialogueSnapshot(f.sessionId,oldRevision);assert.equal(archived.sources[1].text,"庭の手入れを続けたいです。");
  assert.deepEqual(await prisma.slotSubState.findMany({where:{sessionId:f.sessionId}}),before);
 }finally{process.env.ACP_SHARED_BATCH_SIZE=batch;if(max===undefined)delete process.env.ACP_SHARED_MAX_BATCHES;else process.env.ACP_SHARED_MAX_BATCHES=max;}
}));
