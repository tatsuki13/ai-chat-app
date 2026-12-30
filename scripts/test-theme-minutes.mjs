import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const originalMode = process.env.ACP_MINUTES_MODE;
afterEach(() => {
  if (originalMode === undefined) delete process.env.ACP_MINUTES_MODE;
  else process.env.ACP_MINUTES_MODE = originalMode;
});
const emptyNarrative = () => ({ currentThought: null, background: null,
  conditions: [], uncertainties: [], tensions: [], confirmationNeeded: [] });
const emptySummary = () => ({ core_values: [], cross_theme_connections: [], undecided_things: [] });

function fixture() {
  process.env.ACP_MINUTES_MODE = "theme";
  const acp = tsLoader()("lib/acp-mvp.ts");
  const themes = acp.RESEARCH_THEMES.map(theme => theme.id);
  const calls = [], rows = new Map();
  let fail = themes[2], invalid = false, saveFailure = false, model = "test-model", inputTextVersion = "raw-text-v1", baselineCalls = 0, respond, baselineResult = { markdown: "baseline", json: {} };
  const load = tsLoader({
    "lib/ai/user-content.ts": { get AI_INPUT_TEXT_VERSION() { return inputTextVersion; } },
    "lib/ai/provider.ts": { describeLlmConfiguration: () => ({ minutes: { model }, localOnly: true }) },
    "lib/llm.ts": {
      generateFinalMinutes: async () => { baselineCalls++; return baselineResult; },
      generateFinalMinutesPart: async input => {
        const id = input.themeId ?? "overall_summary";
        calls.push({ id, input: structuredClone(input) });
        if (id === fail) throw new Error("private dialogue must not be stored as an error");
        if (respond) return { content: respond(input), meta: { source: "ollama", llmSucceeded: true } };
        const content = input.themeId ? { narratives: { [id]: emptyNarrative() } } : { overall_summary: emptySummary() };
        if (invalid && input.themeId) content.narratives[id].currentThought = {
          text: "根拠のない希望", sourceUtteranceIds: ["missing"], sourceAspectIds: [],
        };
        return { content, meta: { source: "ollama", llmSucceeded: true } };
      },
    },
    "lib/server/minute-parts.ts": {
      loadMinutePart: async (session, version, part) => rows.get(`${session}/${version}/${part}`)?.content ?? null,
      saveMinutePart: async input => {
        if (saveFailure) throw new Error("database unavailable");
        rows.set(`${input.sessionId}/${input.inputVersion}/${input.partId}`, structuredClone(input));
        return input.content;
      },
    },
  });
  const context = { sessionId: "s", utterances: [], slotStates: acp.createEmptySlotStates(), subSlotStates: [] };
  const { generateFinalMinutes } = load("lib/ai/final-minutes.ts");
  return { themes, calls, rows, context, run: (ctx = context) => generateFinalMinutes(ctx),
    setFail(value) { fail = value; }, setInvalid() { invalid = true; },
    failSave() { saveFailure = true; }, setModel(value) { model = value; }, baselineCalls: () => baselineCalls,
    setInputTextVersion(value) { inputTextVersion = value; },
    setRespond(fn) { respond = fn; }, setBaselineResult(value) { baselineResult = value; }, acp };
}

test("failed theme preserves five successes; retry generates only the missing theme and summary", async () => {
  const f = fixture();
  await assert.rejects(f.run(), error => error.name === "MinutesIncompleteError" && error.failedParts[0] === f.themes[2]);
  assert.equal(f.calls.length, 6);
  assert.equal([...f.rows.values()].filter(row => row.content).length, 5);
  assert.doesNotMatch(JSON.stringify([...f.rows.values()]), /private dialogue/);
  f.setFail(null);
  const result = await f.run();
  assert.deepEqual(f.calls.slice(6).map(call => call.id), [f.themes[2], "overall_summary"]);
  assert.equal(result.json.acp_minutes_generation.partIds.length, 7);
  assert.equal(result.json.acp_minutes_llm_meta.fallbackUsed, false);
  assert.equal(Object.keys(result.json.acp_minutes.narratives).length, 6);
  // Replaying unchanged input never regenerates a successful part.
  const again = await f.run();
  assert.equal(f.calls.length, 8);
  assert.equal(again.json.acp_minutes_generation.inputVersion, result.json.acp_minutes_generation.inputVersion);
});

test("summary failure reuses all six completed themes on retry", async () => {
  const f = fixture(); f.setFail("overall_summary");
  await assert.rejects(f.run(), error => error.failedParts[0] === "overall_summary");
  f.setFail(null); await f.run();
  assert.deepEqual(f.calls.slice(7).map(call => call.id), ["overall_summary"]);
});

test("dialogue edits, slots and model configuration each invalidate checkpoints", async () => {
  const f = fixture(); f.setFail(null);
  const a = await f.run();
  f.context.utterances.push({ id: "new", speaker: "elder", text: "変更", topic_id: f.themes[0] });
  const b = await f.run();
  f.context.slotStates[0].summary = "更新された情報";
  const c = await f.run();
  f.setModel("changed-model");
  const d = await f.run();
  assert.equal(new Set([a, b, c, d].map(r => r.json.acp_minutes_generation.inputVersion)).size, 4);
  assert.equal(f.calls.length, 28);
});

test("session boundaries isolate checkpoints", async () => {
  const f = fixture(); f.setFail(null); await f.run();
  await f.run({ ...f.context, sessionId: "other" });
  assert.equal(f.calls.length, 14);
});

test("raw-text minutes do not reuse checkpoints created for masked inputs", async () => {
  const f = fixture(); f.setFail(null); f.setInputTextVersion("masked-v1");
  const masked = await f.run();
  assert.equal(f.calls.length, 7);
  f.setInputTextVersion("raw-text-v1");
  const raw = await f.run();
  assert.notEqual(raw.json.acp_minutes_generation.inputVersion, masked.json.acp_minutes_generation.inputVersion);
  assert.equal(f.calls.length, 14);
  await f.run();
  assert.equal(f.calls.length, 14);
});

test("read-time default-state timestamps do not invalidate unchanged input", async () => {
  const f = fixture(); f.setFail(null);
  f.context.subSlotStates = f.acp.createEmptySubSlotStates();
  const a = await f.run();
  f.context.subSlotStates = f.context.subSlotStates.map(state => ({ ...state, updatedAt: "2099-01-01T00:00:00.000Z" }));
  f.context.slotStates = f.context.slotStates.map(state => ({ ...state, updated_at: "2099-01-01T00:00:00.000Z" }));
  const b = await f.run();
  assert.equal(a.json.acp_minutes_generation.inputVersion, b.json.acp_minutes_generation.inputVersion);
  assert.equal(f.calls.length, 7);
});

test("grounded theme text survives rendering; summary receives only evidence used by completed narratives", async () => {
  const f = fixture(); f.setFail(null);
  f.context.utterances = [
    { id: "u1", speaker: "elder", text: "庭の花を育てることが毎日の楽しみです。", topic_id: f.themes[0] },
    { id: "u2", speaker: "elder", text: "近所への散歩もしています。", topic_id: f.themes[0] },
  ];
  f.context.subSlotStates = f.acp.createEmptySubSlotStates();
  Object.assign(f.context.subSlotStates[0], { completion: "complete", responseState: "answered",
    reasonCode: null, evidenceUtteranceIds: ["u1", "u2"], isDeferred: false });
  const text = "日々の楽しみとして花の世話を大切にしている。";
  f.setRespond(input => input.themeId ? { narratives: { [input.themeId]: { ...emptyNarrative(),
    ...(input.themeId === f.themes[0] ? { currentThought: { text, sourceUtteranceIds: ["u1"], sourceAspectIds: ["valued_routine"] } } : {}),
  } } } : { overall_summary: emptySummary() });
  const result = await f.run();
  assert.ok(result.markdown.includes(text));
  const summaryInput = f.calls.find(call => call.id === "overall_summary").input.minutes.json.acp_minutes_llm_input;
  assert.deepEqual(summaryInput.themes.flatMap(theme => theme.aspects.flatMap(aspect => aspect.evidence.map(e => e.sourceUtteranceId))), ["u1"]);
  assert.equal(result.json.acp_minutes.narratives[f.themes[0]].currentThought.text, text);
});

test("unknown evidence is rejected and never saved as a successful part", async () => {
  const f = fixture(); f.setFail(null); f.setInvalid();
  await assert.rejects(f.run(), error => error.failedParts.length === 6);
  assert.equal([...f.rows.values()].filter(row => row.content).length, 0);
  assert.ok(!f.calls.some(call => call.id === "overall_summary"));
});

test("checkpoint save failure aborts immediately rather than returning complete minutes", async () => {
  const f = fixture(); f.setFail(null); f.failSave();
  await assert.rejects(f.run(), /database unavailable/);
  assert.equal(f.calls.length, 1);
});

test("baseline comparison mode bypasses all split calls and storage", async () => {
  const f = fixture(); process.env.ACP_MINUTES_MODE = "single";
  assert.equal((await f.run()).markdown, "baseline");
  assert.equal(f.baselineCalls(), 1); assert.equal(f.calls.length, 0); assert.equal(f.rows.size, 0);
  process.env.ACP_MINUTES_MODE = "typo";
  await assert.rejects(f.run(), /ACP_MINUTES_MODE/);
});

test("single-theme model request scopes input and output, rejects schema and unsafe content", async t => {
  const real = tsLoader();
  const acp = real("lib/acp-mvp.ts");
  const provider = real("lib/ai/provider.ts");
  const calls = [];
  let response;
  t.mock.method(console, "info", () => {}); t.mock.method(console, "warn", () => {});
  const load = tsLoader({ "lib/ai/provider.ts": { ...provider,
    generateLlm: async input => { calls.push(input); return { content: JSON.stringify(response), provider: "ollama", callId: "test" }; },
  } });
  const generate = load("lib/llm.ts").generateFinalMinutesPart;
  const minutes = acp.buildFallbackMinutes([], acp.createEmptySlotStates());
  const themeId = "current_life_values";
  response = { narratives: { [themeId]: emptyNarrative() } };
  await generate({ minutes, themeId, endOfLifeMentioned: false });
  assert.deepEqual(calls[0].format.json_schema.schema.properties.narratives.required, [themeId]);
  assert.deepEqual(JSON.parse(calls[0].messages[1].content).acp_minutes_input.themes, []);
  assert.doesNotMatch(calls[0].messages[0].content, /Return exactly this top-level/);
  response = { overall_summary: emptySummary() };
  await assert.rejects(generate({ minutes, themeId, endOfLifeMentioned: false }));
  response = { narratives: { [themeId]: { ...emptyNarrative(), currentThought: {
    text: "服薬の量を減らしてください。", sourceUtteranceIds: ["u1"], sourceAspectIds: [],
  } } } };
  await assert.rejects(generate({ minutes, themeId, endOfLifeMentioned: false }));
});

test('validation retry is bounded and a summary-only retry keeps the six successful themes',async()=>{
 const f=fixture();f.setFail(null);let summaries=0;
 f.setRespond(input=>input.themeId?{narratives:{[input.themeId]:emptyNarrative()}}:++summaries===1
  ?{overall_summary:{...emptySummary(),undecided_things:[{text:'未決定',sourceUtteranceIds:['typo'],sourceAspectIds:[]}]}}
  :{overall_summary:emptySummary()});
 await f.run();assert.equal(summaries,2);assert.equal(f.calls.filter(c=>c.id!=='overall_summary').length,6);
 const bad=fixture();bad.setFail(null);bad.setInvalid();await assert.rejects(bad.run(),e=>e.failedParts.length===6);
 assert.equal(bad.calls.length,12);assert.equal([...bad.rows.values()].some(r=>r.content),false);
});

test("single mode never finalizes a failed or fallback-only generated record and logs safe diagnostics",async t=>{
 const f=fixture();process.env.ACP_MINUTES_MODE="single";
 const logs=[];t.mock.method(console,"warn",(...args)=>logs.push(args));
 f.setBaselineResult({markdown:"private-participant-marker",json:{acp_minutes_llm_meta:{source:"error",llmSucceeded:false,fallbackUsed:true,callId:"single-call",errorCode:"output_limit",validationIssues:[{path:"narratives.selfhood.conditions[0]",rule:"unknown_evidence"}]}}});
 await assert.rejects(f.run(),e=>e.name==="MinutesIncompleteError"&&e.failedParts[0]==="single");
 assert.equal(f.rows.size,0);assert.equal(logs[0][1].callId,"single-call");assert.equal(logs[0][1].partId,"single");
 assert.equal(logs[0][1].errorCode,"output_limit");assert.equal(logs[0][1].issues[0].rule,"unknown_evidence");
 assert.doesNotMatch(JSON.stringify(logs),/private-participant-marker/);
});

test("summary generation uses its measured purpose budget and disables provider retries",async()=>{
 const real=tsLoader(),provider=real("lib/ai/provider.ts"),acp=real("lib/acp-mvp.ts");let request;
 const load=tsLoader({"lib/ai/provider.ts":{...provider,describeLlmConfiguration:()=>({minutes:{summaryMaxOutputTokens:1536,themeMaxOutputTokens:2048}}),generateLlm:async input=>{request=input;return{provider:"ollama",callId:"summary-test",content:JSON.stringify(input.format.json_schema.schema.properties.narratives?{narratives:{current_life_values:emptyNarrative()}}:{overall_summary:emptySummary()})}}}});
 await load("lib/llm.ts").generateFinalMinutesPart({minutes:acp.buildFallbackMinutes([],acp.createEmptySlotStates()),narratives:{},endOfLifeMentioned:false});
 assert.equal(request.maxOutputTokens,1536);assert.equal(request.disableRetries,true);assert.doesNotMatch(request.messages[0].content,/currentThought:/);
 await load("lib/llm.ts").generateFinalMinutesPart({minutes:acp.buildFallbackMinutes([],acp.createEmptySlotStates()),themeId:"current_life_values",endOfLifeMentioned:false});assert.equal(request.maxOutputTokens,2048);
});
