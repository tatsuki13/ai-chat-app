import test from "node:test";
import assert from "node:assert/strict";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const {observationIntervalsFromSamples}=tsLoader()("lib/nonverbal/observation-intervals.ts");
const context={runId:"r",role:"elder"};
const sample=(tMs,extra={})=>({tMs,pitch:0,yaw:0,roll:0,valid:true,...extra});
const assess=(tMs,usable,reason=null)=>({tMs,usable,reason,phase:usable?"idle":"calibrating"});
test("coverage uses adjacent observations and never extrapolates the last sample",()=>{
  const out=observationIntervalsFromSamples([sample(0),sample(100),sample(200)],context);
  assert.deepEqual(out.camera,[{...context,startMs:0,endMs:200,usable:true,reason:null}]);assert.equal(out.detection,null);
  assert.deepEqual(observationIntervalsFromSamples([sample(0)],context).camera,[]);
});
test("a missing sample breaks both neighboring intervals",()=>{
  const out=observationIntervalsFromSamples([sample(0),sample(100,{pitch:null,yaw:null,roll:null,valid:false,reason:"face_missing"}),sample(200),sample(300)],context);
  assert.deepEqual(out.camera,[{...context,startMs:0,endMs:200,usable:false,reason:"face_missing"},{...context,startMs:200,endMs:300,usable:true,reason:null}]);
});
test("a long acquisition gap is entirely unobservable even with valid endpoints",()=>{
  const out=observationIntervalsFromSamples([sample(0),sample(100),sample(1000),sample(1100)],context);
  assert.equal(out.camera[1].startMs,100);assert.equal(out.camera[1].endMs,1000);assert.equal(out.camera[1].reason,"frame_gap");assert.equal(out.camera[1].usable,false);
});
test("camera visibility and calibrated detection time are distinct",()=>{
  const samples=[0,100,200,300].map(t=>sample(t));
  const out=observationIntervalsFromSamples(samples,context,{assessments:[assess(0,false,"calibrating"),assess(100,false,"calibrating"),assess(200,true),assess(300,true)]});
  assert.equal(out.camera.length,1);assert.equal(out.camera[0].usable,true);
  assert.deepEqual(out.detection,[{...context,startMs:0,endMs:200,usable:false,reason:"calibrating"},{...context,startMs:200,endMs:300,usable:true,reason:null}]);
});
test("a detector-excluded rotation is not counted as usable detection time",()=>{
  const out=observationIntervalsFromSamples([sample(0),sample(100,{yaw:48}),sample(200)],context,{assessments:[assess(0,true),assess(100,false,"large_rotation"),assess(200,true)]});
  assert.equal(out.camera[0].usable,true);assert.equal(out.detection[0].usable,false);assert.equal(out.detection[0].reason,"large_rotation");
});
test("assessment provenance, sample order and run/role must match",()=>{
  assert.throws(()=>observationIntervalsFromSamples([sample(0)],context,{assessments:[]}));
  assert.throws(()=>observationIntervalsFromSamples([sample(0)],context,{assessments:[assess(1,true)]}));
  assert.throws(()=>observationIntervalsFromSamples([sample(100),sample(0)],context));
  assert.throws(()=>observationIntervalsFromSamples([],{runId:"",role:"elder"}));
  assert.throws(()=>observationIntervalsFromSamples([],context,{maxSampleGapMs:0}));
});
