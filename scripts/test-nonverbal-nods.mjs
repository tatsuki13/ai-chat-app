import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const { detectNods, NodDetector, resolveNodParameters, NOD_ALGORITHM_VERSION } = tsLoader()("lib/nonverbal/nod-detector.ts");
const fixture = JSON.parse(readFileSync("tests/fixtures/nonverbal/nod-v1.json", "utf8"));
const context = { runId: "synthetic-run", role: "elder" };
const sample = (pitch,tMs) => ({ tMs,pitch,yaw:0,roll:0,valid:true });
const pulse = fixture.cases.find(c => c.name === "single-down-return").samples;
for (const item of fixture.cases) test(`synthetic nod replay: ${item.name}`, () => {
  const result = detectNods(item.samples, context, fixture.parameters);
  assert.equal(result.events.length,item.expectedBouts);
  if (item.expectedCycles) assert.deepEqual(result.events.map(e => e.cycleCount),item.expectedCycles);
  if (item.expectedStartMs != null) assert.equal(result.events[0].tStartMs,item.expectedStartMs);
  if (item.expectedEndMs != null) assert.equal(result.events[0].tEndMs,item.expectedEndMs);
  for (const event of result.events) {
    assert.equal(event.algorithmVersion,NOD_ALGORITHM_VERSION); assert.equal(event.role,"elder"); assert.equal(event.runId,context.runId);
    assert.equal(event.countUnit,"bout"); assert.ok(event.amplitudeDeg>=6); assert.equal(event.quality.status,"observed");
    assert.equal(event.durationMs,event.tEndMs-event.tStartMs); assert.equal(event.parameters.smoothingMs,0);
  }
});
test("streaming results match offline replay, and finish never invents a return", () => {
  const item=fixture.cases.find(c => c.name==="continuous-nod-bout");
  const detector=new NodDetector(context,fixture.parameters), events=[];
  for(const s of item.samples) events.push(...detector.push(s)); events.push(...detector.finish());
  assert.deepEqual(events,detectNods(item.samples,context,fixture.parameters).events); assert.deepEqual(detector.finish(),[]);
  assert.throws(()=>detector.push(sample(0,9000)),/finished/);
  const partial=pulse.filter(s=>s.tMs<=1300); assert.equal(detectNods(partial,context,fixture.parameters).events.length,0);
});
test("missing data resets smoothing and calibration, rather than bridging a nod", () => {
  const result=detectNods(fixture.cases.find(c=>c.name==="missing-at-peak").samples,context,{smoothingMs:150});
  assert.equal(result.events.length,0); assert.equal(result.diagnostics.invalidSamples,1);
  const index=result.assessments.findIndex(s=>s.reason==="face_missing"); assert.ok(index>=0);
  assert.equal(result.assessments[index].usable,false); assert.equal(result.assessments[index+1].reason,"calibrating");
  const gap=detectNods(fixture.cases.find(c=>c.name==="capture-gap-during-motion").samples,context,fixture.parameters);
  assert.equal(gap.diagnostics.gapCount,1); assert.equal(gap.events.length,0);
});
test("smoothing and reversed pitch sign are configurable and replayable", () => {
  assert.equal(detectNods(pulse,context).events.length,1);
  const reversed=pulse.map(s=>({...s,pitch:-s.pitch}));
  assert.equal(detectNods(reversed,context,{smoothingMs:0,pitchDownSign:-1}).events.length,1);
  assert.equal(detectNods(reversed,context,{smoothingMs:0,pitchDownSign:1}).events.length,0);
});
test("bout grouping is separate from cycle count and respects missing boundaries", () => {
  const close=fixture.cases.find(c=>c.name==="continuous-nod-bout").samples;
  assert.deepEqual(detectNods(close,context,{smoothingMs:0,mergeWindowMs:0}).events.map(e=>e.cycleCount),[1,1]);
  const data=[...pulse.filter(s=>s.tMs<=1600),{...sample(null,1700),valid:false,reason:"tracking_lost"},...[0,0,0,0,0,0,0,3,10,7,3,0,0,0].map((v,i)=>sample(v,1800+i*100))];
  const result=detectNods(data,context,{smoothingMs:0,baselineWindowMs:200,mergeWindowMs:1500});
  assert.deepEqual(result.events.map(e=>e.cycleCount),[1,1]);
});
test("duration limits and return tolerance reject incomplete or too-fast movements", () => {
  const exact=[...Array.from({length:11},(_,i)=>sample(0,i*100)),... [0,3,10,0,0].map((v,i)=>sample(v,1100+i*100))];
  assert.equal(detectNods(exact,context,{smoothingMs:0,minDurationMs:300,maxDurationMs:300}).events.length,1);
  assert.equal(detectNods(exact,context,{smoothingMs:0,minDurationMs:301}).events.length,0);
  assert.equal(detectNods(exact,context,{smoothingMs:0,maxDurationMs:299}).events.length,0);
  const incomplete=[...Array.from({length:11},(_,i)=>sample(0,i*100)),...[0,3,10,5,3,3].map((v,i)=>sample(v,1100+i*100))];
  assert.equal(detectNods(incomplete,context,{smoothingMs:0,returnToleranceDeg:2}).events.length,0);
  assert.equal(detectNods(incomplete,context,{smoothingMs:0,returnToleranceDeg:4}).events.length,1);
});
test("refractory window suppresses redetection during a configured cooldown", () => {
  const data=fixture.cases.find(c=>c.name==="continuous-nod-bout").samples;
  assert.equal(detectNods(data,context,{smoothingMs:0,refractoryMs:1000}).events.length,1);
  assert.equal(detectNods(data,context,{smoothingMs:0,refractoryMs:1000}).events[0].cycleCount,1);
});
test("runs and roles have separate state and deterministic identities", () => {
  const first=detectNods(pulse,context,fixture.parameters), second=detectNods(pulse,{runId:"other",role:"caregiver"},fixture.parameters);
  assert.notEqual(first.events[0].id,second.events[0].id); assert.deepEqual(first,detectNods(pulse,context,fixture.parameters));
  assert.equal(detectNods(pulse.filter(s=>s.tMs<=1300),context,fixture.parameters).events.length,0);
  assert.equal(detectNods(pulse.filter(s=>s.tMs>1300),{...context,runId:"next"},fixture.parameters).events.length,0);
});
test("invalid inputs and misconfigured thresholds fail explicitly", () => {
  for(const config of [{minAmplitudeDeg:NaN},{pitchDownSign:0},{maxDurationMs:10,minDurationMs:20},{onsetDeg:8,minAmplitudeDeg:6},{returnToleranceDeg:6},{typo:1}]) assert.throws(()=>resolveNodParameters(config));
  assert.throws(()=>new NodDetector({runId:"",role:"elder"}));
  assert.throws(()=>detectNods([sample(0,100),sample(0,100)],context));
  assert.throws(()=>detectNods([sample(0,100),sample(0,90)],context));
  assert.throws(()=>detectNods([sample(0,-1)],context));
  const invalid=detectNods(pulse.map(s=>s.tMs===1300?{...s,pitch:NaN}:s),context,fixture.parameters);
  assert.equal(invalid.events.length,0); assert.equal(invalid.diagnostics.invalidSamples,1);
});
test("parameter snapshots on emitted events cannot modify a running detector", () => {
  const detector=new NodDetector(context,{smoothingMs:0,mergeWindowMs:0}); let event;
  for(const s of pulse) { const out=detector.push(s); if(out.length) event=out[0]; }
  event.parameters.minAmplitudeDeg=100; assert.equal(detector.parameters.minAmplitudeDeg,6);
});
test("normalization avoids a false full-turn amplitude at a pitch wrap", () => {
  const data=[...Array.from({length:11},(_,i)=>sample(170,i*100)),...[170,175,179,-179,175,170,170,170].map((v,i)=>sample(v,1100+i*100))];
  assert.equal(detectNods(data,context,{smoothingMs:0,minAmplitudeDeg:30}).events.length,0);
});

test("a zero grouping window also separates touching cycles", () => {
  const data=[...Array.from({length:11},(_,i)=>sample(0,i*100)),...[0,3,10,0,3,10,0,0,0].map((v,i)=>sample(v,1100+i*100))];
  const result=detectNods(data,context,{smoothingMs:0,mergeWindowMs:0,refractoryMs:0});
  assert.deepEqual(result.events.map(e=>e.cycleCount),[1,1]);
  assert.ok(result.events.every(e=>e.countUnit==="cycle"));
});
test("a missing observation does not bypass a configured refractory window", () => {
  const data=[...pulse.filter(s=>s.tMs<=1600),{...sample(null,1700),valid:false},...[0,0,0,0,3,10,7,3,0,0].map((v,i)=>sample(v,1800+i*100))];
  const result=detectNods(data,context,{smoothingMs:0,baselineWindowMs:200,refractoryMs:1000});
  assert.equal(result.events.length,1); assert.equal(result.events[0].cycleCount,1);
});
test("saved JSON samples preserve invalidity, timing and run/role provenance", () => {
  const {replayNods,decodeHeadPoseSamples}=tsLoader()("lib/nonverbal/nod-replay.ts");
  const saved={run_id:context.runId,role:context.role,parameters:fixture.parameters,samples:pulse.map(({tMs,...rest})=>({...rest,t_ms:tMs}))};
  assert.deepEqual(replayNods(saved,context).events,detectNods(pulse,context,fixture.parameters).events);
  assert.throws(()=>replayNods(saved,{...context,role:"caregiver"}),/does not match/);
  assert.throws(()=>decodeHeadPoseSamples([{...sample(0,0),valid:"true"}]));
  assert.throws(()=>decodeHeadPoseSamples([{...sample(0,0),t_ms:100}]));
  assert.throws(()=>decodeHeadPoseSamples([{...sample(null,0),valid:true}]));
  assert.equal(decodeHeadPoseSamples([{...sample(null,0),yaw:null,roll:null,valid:false,reason:"face_missing"}])[0].valid,false);
  assert.throws(()=>replayNods({...saved,parameters:null},context),/parameters must be an object/);
});

test("the offline command emits parseable event JSON and rejects incomplete commands", () => {
  const command=["scripts/replay-nonverbal-nods.mjs","--input","tests/fixtures/nonverbal/nod-v1.json","--case","single-down-return","--run-id","cli-synthetic","--role","elder"];
  const result=spawnSync(process.execPath,command,{encoding:"utf8"}); assert.equal(result.status,0,result.stderr);
  const json=JSON.parse(result.stdout); assert.equal(json.events.length,1); assert.equal(json.events[0].tStartMs,1100); assert.equal(json.events[0].runId,"cli-synthetic");
  const invalid=spawnSync(process.execPath,["scripts/replay-nonverbal-nods.mjs","--input","tests/fixtures/nonverbal/nod-v1.json"],{encoding:"utf8"});
  assert.equal(invalid.status,1); assert.equal(invalid.stdout,""); assert.match(invalid.stderr,/--run-id/);
});
