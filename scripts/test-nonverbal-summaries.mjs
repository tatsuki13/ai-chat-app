import test from "node:test";
import assert from "node:assert/strict";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const load=tsLoader();
const {normalizeIntervals,intersectIntervals,subtractIntervals,intervalDurationMs,containsTime,coversInterval}=load("lib/nonverbal/intervals.ts");
const {summarizeListeningNods}=load("lib/nonverbal/summaries.ts");
const interval=(startMs,endMs)=>({startMs,endMs});
const speech=(id,speaker,startMs,endMs,extra={})=>({id,speaker,startMs,endMs,kind:"substantive",timingQuality:"captured",...extra});
const observed=(startMs,endMs,extra={})=>({...interval(startMs,endMs),runId:"run",role:"caregiver",usable:true,...extra});
const nod=(id,tStartMs,tEndMs,extra={})=>({id,runId:"run",role:"caregiver",tStartMs,tEndMs,countUnit:"cycle",...extra});
const base=()=>({window:interval(0,10000),utterances:[speech("u","elder",0,10000)],observations:[observed(0,10000)],nods:[],audioUnavailable:[],countUnit:"cycle"});
const caregiver=result=>result.session.find(s=>s.role==="caregiver");
test("interval union, subtraction and half-open boundaries do not double count",()=>{
  assert.deepEqual(normalizeIntervals([interval(5,10),interval(0,6),interval(10,12)]),[interval(0,12)]);
  assert.deepEqual(subtractIntervals([interval(0,10)],[interval(2,4),interval(3,7)]),[interval(0,2),interval(7,10)]);
  assert.deepEqual(intersectIntervals([interval(0,5)],[interval(5,10)]),[]);
  assert.equal(containsTime([interval(0,5)],0),true);assert.equal(containsTime([interval(0,5)],5),false);
  assert.equal(coversInterval([interval(0,3),interval(4,6)],interval(2,5)),false);
  assert.throws(()=>normalizeIntervals([interval(3,2)]));assert.throws(()=>normalizeIntervals([interval(-1,2)]));
});
test("interval algebra agrees with independent unit-bin sets",()=>{
  let seed=117;const random=()=>{seed=(seed*1664525+1013904223)>>>0;return seed;};
  const bins=data=>new Set(Array.from({length:40},(_,i)=>i).filter(i=>data.some(x=>x.startMs<=i+.5&&i+.5<x.endMs)));
  for(let attempt=0;attempt<100;attempt++){
    const make=()=>Array.from({length:random()%6},()=>{const start=random()%25;return interval(start,start+random()%10);});const a=make(),b=make(),aa=bins(a),bb=bins(b);
    assert.deepEqual(bins(normalizeIntervals(a)),aa);
    assert.deepEqual(bins(intersectIntervals(a,b)),new Set([...aa].filter(i=>bb.has(i))));
    assert.deepEqual(bins(subtractIntervals(a,b)),new Set([...aa].filter(i=>!bb.has(i))));
  }
});
test("listener denominator excludes own substantive speech, unknown speaker, microphone pause and missing pose",()=>{
  const input=base();input.utterances.push(speech("own","caregiver",4000,6000),speech("ack","caregiver",2000,2200,{kind:"backchannel"}),speech("unknown","unknown",7000,8000));
  input.audioUnavailable=[interval(9000,10000)];input.observations=[observed(0,3000),observed(3000,3500,{usable:false}),observed(3500,5000),observed(6000,10000)];
  input.nods=[nod("a",1000,1200),nod("missing",3000,3200),nod("own-main",4000,4200),nod("b",6000,6200),nod("c",8500,8700),nod("muted",9000,9200),nod("boundary",10000,10200)];
  const out=caregiver(summarizeListeningNods(input));
  assert.equal(out.candidateListenerMs,6000);assert.equal(out.validListenerMs,5500);assert.equal(out.nodCount,3);
  assert.ok(Math.abs(out.nodsPerMinute-3*60000/5500)<1e-9);assert.ok(Math.abs(out.coveragePercent-5500/6000*100)<1e-9);
  assert.deepEqual(out.countedEventIds,["a","b","c"]);assert.deepEqual(out.backchannelUtteranceIds,["ack"]);
});
test("a short backchannel stays listener time but simultaneous substantive speech does not",()=>{
  const input=base();input.utterances.push(speech("ack","caregiver",1000,2000,{kind:"backchannel"}));input.nods=[nod("a",1500,1700)];
  assert.equal(caregiver(summarizeListeningNods(input)).validListenerMs,10000);assert.equal(caregiver(summarizeListeningNods(input)).nodCount,1);
  input.utterances[1].kind="substantive";
  assert.equal(caregiver(summarizeListeningNods(input)).validListenerMs,9000);assert.equal(caregiver(summarizeListeningNods(input)).nodCount,0);
});
test("zero observations differ from zero nods and zero candidate listening time",()=>{
  const input=base();let out=caregiver(summarizeListeningNods(input));assert.equal(out.nodsPerMinute,0);assert.equal(out.coveragePercent,100);
  input.observations=[];out=caregiver(summarizeListeningNods(input));assert.equal(out.nodsPerMinute,null);assert.equal(out.coveragePercent,0);assert.equal(out.quality.status,"unobservable");
  input.utterances=[];out=caregiver(summarizeListeningNods(input));assert.equal(out.nodsPerMinute,null);assert.equal(out.coveragePercent,null);assert.equal(out.quality.status,"no_listener_time");
});
test("duplicates of time spans are unioned rather than added",()=>{
  const input=base();input.utterances.push(speech("duplicate-span","elder",0,6000));input.observations.push(observed(1000,9000));
  const out=caregiver(summarizeListeningNods(input));assert.equal(out.candidateListenerMs,10000);assert.equal(out.validListenerMs,10000);
});
test("an event that crosses unobservable pose time is excluded even if its start was observed",()=>{
  const input=base();input.observations.push(observed(3000,3500,{usable:false}));input.nods=[nod("crosses-gap",2800,3600)];
  const out=caregiver(summarizeListeningNods(input));assert.equal(out.nodCount,0);assert.equal(out.excludedNods[0].reason,"event_not_fully_observed");
});
test("topic boundaries count starts once and do not clip the required observation span",()=>{
  const input=base();input.topics=[{id:"t1",topicId:"first",topicIndex:0,...interval(0,5000)},{id:"t2",topicId:"second",topicIndex:1,...interval(5000,10000)}];
  input.nods=[nod("spans",4500,5500),nod("boundary",5000,5200)];
  const out=summarizeListeningNods(input);assert.equal(caregiver(out).nodCount,2);
  const first=out.byTopic[0].summaries.find(s=>s.role==="caregiver"),second=out.byTopic[1].summaries.find(s=>s.role==="caregiver");
  assert.equal(first.nodCount,1);assert.deepEqual(first.countedEventIds,["spans"]);assert.deepEqual(second.countedEventIds,["boundary"]);
});
test("revisited themes aggregate disjoint intervals with the correct denominator",()=>{
  const input=base();input.topics=[{id:"t1",topicId:"repeat",topicIndex:0,...interval(0,2000)},{id:"t2",topicId:"other",topicIndex:1,...interval(2000,6000)},{id:"t3",topicId:"repeat",topicIndex:2,...interval(6000,10000)}];input.nods=[nod("a",1000,1200),nod("b",7000,7200)];
  const out=summarizeListeningNods(input).byTopic.find(t=>t.topicId==="repeat");assert.deepEqual(out.topicIndices,[0,2]);const role=out.summaries.find(s=>s.role==="caregiver");assert.equal(role.validListenerMs,6000);assert.equal(role.nodCount,2);assert.equal(role.nodsPerMinute,20);
});
test("unknown timing withholds headline metrics rather than treating ASR finalization as speech time",()=>{
  const input=base();input.utterances.push(speech("needs-time","caregiver",null,null,{timingQuality:"unknown"}));input.nods=[nod("a",1000,1200)];
  const out=caregiver(summarizeListeningNods(input));assert.equal(out.quality.status,"needs_annotation");assert.equal(out.nodsPerMinute,null);assert.equal(out.nodCount,null);assert.equal(out.coveragePercent,null);assert.equal(out.provisionalNodCount,1);assert.deepEqual(out.quality.unresolvedUtteranceIds,["needs-time"]);
});
test("unclassified but trustworthy speech intervals are excluded without guessing their kind",()=>{
  const input=base();input.utterances.push(speech("kind-unknown","caregiver",3000,5000,{kind:"unknown"}));const out=caregiver(summarizeListeningNods(input));assert.equal(out.candidateListenerMs,8000);assert.equal(out.quality.status,"ready");
});
test("reconnected runs do not bridge a gap, and overlapping valid runs are flagged",()=>{
  const input=base();input.observations=[observed(0,4000),observed(5000,10000,{runId:"reconnected"})];input.nods=[nod("in-gap",4500,4700),nod("after",6000,6200,{runId:"reconnected"})];
  let out=caregiver(summarizeListeningNods(input));assert.equal(out.validListenerMs,9000);assert.equal(out.nodCount,1);assert.deepEqual(out.countedEventIds,["after"]);
  input.observations.push(observed(3000,6000,{runId:"overlap"}));out=caregiver(summarizeListeningNods(input));assert.equal(out.nodsPerMinute,null);assert.equal(out.quality.status,"needs_annotation");assert.ok(out.quality.overlappingRunIds.length>0);
});
test("invalid data, duplicated events and mixed count units are rejected",()=>{
  let input=base();input.nods=[nod("a",1000,1200),nod("a",2000,2200)];assert.throws(()=>summarizeListeningNods(input),/duplicate/);
  input=base();input.nods=[nod("a",1000,1200,{countUnit:"bout"})];assert.throws(()=>summarizeListeningNods(input),/mixed/);
  input=base();input.observations=[observed(1,0)];assert.throws(()=>summarizeListeningNods(input));
  input=base();input.topics=[{id:"a",topicId:"a",topicIndex:0,...interval(0,6000)},{id:"b",topicId:"b",topicIndex:1,...interval(5000,7000)}];assert.throws(()=>summarizeListeningNods(input),/overlap/);
});
