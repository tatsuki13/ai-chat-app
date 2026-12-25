import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const load = tsLoader();
const { NodTrial } = load("lib/nonverbal/nod-trial.ts");
const { detectNods } = load("lib/nonverbal/nod-detector.ts");
const { NodPanel, nodDraft } = load("app/nonverbal-test/nod-panel.tsx");
const fixture = JSON.parse(readFileSync("tests/fixtures/nonverbal/nod-v1.json", "utf8"));
const pulse = fixture.cases.find(c => c.name === "single-down-return").samples;
const observation = (sample, role) => ({role,valid:sample.valid,reason:sample.reason ?? null,face:sample.valid?{x:role==="elder"?.25:.75,y:.5,width:.15,height:.23,pose:{pitch:sample.pitch,yaw:sample.yaw,roll:sample.roll}}:null});
const pair = sample => [observation(sample,"caregiver"),observation(sample,"elder")];
function replay(samples,parameters={smoothingMs:0}) {
  const trial = new NodTrial("test-run", 5000, parameters);
  for(const sample of samples)trial.push(5000+sample.tMs,pair(sample));
  return trial;
}
test("camera adapter uses acquisition times, raw angles and roles to match offline replay",()=>{
  const trial=replay(pulse),out=trial.finish();
  for(const role of ["elder","caregiver"]){
    assert.deepEqual(out.recentEvents.filter(e=>e.role===role),detectNods(pulse,{runId:"test-run",role},{smoothingMs:0}).events);
    assert.equal(out.roles.find(r=>r.role===role).eventCount,1);
  }
  assert.equal(out.recentEvents[0].tStartMs,1100);
});
test("calibration and missing spans never become usable time or a completed nod",()=>{
  const data=fixture.cases.find(c=>c.name==="missing-at-peak").samples;
  const trial=new NodTrial("missing",0,{smoothingMs:0});
  let prior=null,total=0;
  for(const s of data){
    const out=trial.push(s.tMs,pair(s)),current=out.roles[0].assessment;
    if(prior&&prior.usable&&current.usable&&current.tMs-prior.tMs<=250)total+=current.tMs-prior.tMs;
    prior=current;
  }
  const out=trial.finish();assert.equal(out.roles[0].eventCount,0);assert.equal(out.roles[0].usableMs,total);assert.ok(total<data.at(-1).tMs);
});
test("stop flushes completed pending events exactly once and rejects incomplete motion",()=>{
  const completed=replay(pulse.filter(s=>s.tMs<=1600));
  assert.equal(completed.snapshot().recentEvents.length,0);
  assert.equal(completed.finish().roles[0].eventCount,1);assert.equal(completed.finish().roles[0].eventCount,1);
  assert.throws(()=>completed.push(8000,pair(pulse[0])));
  assert.equal(replay(pulse.filter(s=>s.tMs<=1300)).finish().roles[0].eventCount,0);
});
test("reconfirmation and sign changes use independent trials with frozen parameter snapshots",()=>{
  const original=replay(pulse).finish();
  const reversed=pulse.map(s=>({...s,pitch:-s.pitch}));
  const trial=replay(reversed,{smoothingMs:0,pitchDownSign:-1});
  assert.equal(trial.finish().roles[0].eventCount,1);
  assert.equal(original.parameters.pitchDownSign,1);assert.equal(trial.snapshot().parameters.pitchDownSign,-1);
  const fresh=new NodTrial("fresh",0);assert.equal(fresh.snapshot().roles[0].eventCount,0);
  const snapshot=trial.snapshot();snapshot.recentEvents[0].parameters.smoothingMs=999;snapshot.roles[0].eventCount=999;
  assert.equal(trial.snapshot().roles[0].eventCount,1);assert.equal(trial.snapshot().recentEvents[0].parameters.smoothingMs,0);
});
test("retained event rows are bounded while total counts cover the full trial",()=>{
  const trial=new NodTrial("bounded",0,{smoothingMs:0});
  const period=pulse.at(-1).tMs+100;
  for(let repeat=0;repeat<30;repeat++)for(const sample of pulse)trial.push(repeat*period+sample.tMs,pair(sample));
  const out=trial.finish();assert.equal(out.roles[0].eventCount,30);assert.equal(out.roles[1].eventCount,30);assert.equal(out.recentEvents.length,20);
  assert.equal(out.roles[0].cycleCount,30);
});
test("malformed observation sets and frame times fail without reusing a sample",()=>{
  const trial=new NodTrial("valid",0);assert.throws(()=>trial.push(0,[]));assert.throws(()=>trial.push(0,[pair(pulse[0])[0],pair(pulse[0])[0]]));
  trial.push(0,pair(pulse[0]));assert.throws(()=>trial.push(0,pair(pulse[0])));assert.throws(()=>trial.push(NaN,pair(pulse[0])));
  assert.throws(()=>new NodTrial("bad",-1));
});
test("trial display distinguishes stopped results, calibration, event units and locked settings",()=>{
  const trial=replay(pulse).finish();
  const html=renderToStaticMarkup(React.createElement(NodPanel,{trial,draft:nodDraft(trial.parameters),applied:trial.parameters,locked:true,onDraft(){},onApply(){}}));
  assert.ok(html.includes("検出停止・結果を保持"));assert.ok(html.includes("連続動作のまとまり"));assert.ok(html.includes("1.10"));assert.ok(html.includes("1.60"));assert.ok(html.includes("fieldset disabled"));assert.ok(!html.includes("NaN"));
  const fresh=new NodTrial("fresh",0,{mergeWindowMs:0}).snapshot();
  const blank=renderToStaticMarkup(React.createElement(NodPanel,{trial:fresh,draft:nodDraft(fresh.parameters),applied:fresh.parameters,locked:false,onDraft(){},onApply(){}}));
  assert.ok(blank.includes("正面で少し静止"));assert.ok(blank.includes("個別周期"));
});
