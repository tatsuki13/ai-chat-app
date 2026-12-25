import test from "node:test";
import assert from "node:assert/strict";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const {analyzePresentationResponses}=tsLoader()("lib/nonverbal/responses.ts");
const kinds=["speech_start","backchannel","substantive_response","nod"];
const presentation=(extra={})=>({id:"prompt",kind:"question",mode:"ai_audio",startMs:1000,endMs:3000,status:"completed",timeMethod:"audio_ended_proxy",...extra});
const reaction=(id,kind,startMs,extra={})=>({id,kind,startMs,role:"elder",timingQuality:"captured",...(kind==="nod"?{countUnit:"cycle",endMs:startMs+200}:{}),...extra});
const base=()=>({window:{startMs:0,endMs:30000},presentations:[presentation()],reactions:[],availability:["elder","caregiver"].flatMap(role=>kinds.map(kind=>({role,kind,startMs:0,endMs:30000,observable:true}))),nodCountUnit:"cycle"});
const cell=(input,kind="nod",role="elder",index=0)=>analyzePresentationResponses(input).presentations[index].roles.find(r=>r.role===role).reactions.find(r=>r.kind===kind);
test("audio latency starts at actual playback-end proxy, with during-presentation reactions separate",()=>{
  const input=base();input.reactions=[reaction("during","backchannel",2500),reaction("speech","speech_start",3500),reaction("answer","substantive_response",4500),reaction("nod","nod",3200)];
  assert.equal(cell(input,"speech_start").after.latencyMs,500);assert.equal(cell(input,"substantive_response").after.latencyMs,1500);assert.equal(cell(input).after.latencyMs,200);
  const ack=cell(input,"backchannel");assert.equal(ack.firstObservedDuring.latencyMs,-500);assert.equal(ack.firstObservedDuring.status,"during_presentation");assert.equal(ack.after.status,"no_response");
});
test("screen prompts use display time and human prompts use annotated utterance end",()=>{
  const input=base();input.presentations=[presentation({mode:"screen",startMs:5000,endMs:null,timeMethod:"screen_render"}),presentation({id:"human",mode:"human",endMs:2000,timeMethod:"annotated_utterance_end"})];input.reactions=[reaction("speech","speech_start",5000),reaction("earlier","speech_start",2300)];
  assert.equal(cell(input,"speech_start").after.latencyMs,0);assert.equal(cell(input,"speech_start","elder",1).after.latencyMs,300);
});
test("microphone unavailability is not participant silence or a known first-response delay",()=>{
  const input=base();input.availability.push({role:"elder",kind:"speech_start",startMs:1000,endMs:3800,observable:false});input.reactions=[reaction("speech","speech_start",4000),reaction("nod","nod",3200)];
  const speech=cell(input,"speech_start");assert.equal(speech.after.status,"partially_observed");assert.equal(speech.after.latencyMs,null);assert.equal(speech.after.firstObserved.latencyMs,1000);assert.equal(speech.after.observableMs,14200);
  assert.equal(cell(input).after.status,"within_window");assert.equal(cell(input).after.latencyMs,200);
});
test("a reaction in an unavailable interval is excluded from observed candidates",()=>{
  const input=base();input.availability.push({role:"elder",kind:"speech_start",startMs:3000,endMs:6000,observable:false});input.reactions=[reaction("unrecorded","speech_start",4000)];
  const out=cell(input,"speech_start");assert.equal(out.after.firstObserved,null);assert.equal(out.after.status,"partially_observed");
});
test("zero coverage, partial coverage and no reaction with full coverage differ",()=>{
  const input=base();assert.equal(cell(input).after.status,"no_response");input.availability=[];assert.equal(cell(input).after.status,"unobservable");
  input.availability=[{role:"elder",kind:"nod",startMs:10000,endMs:18000,observable:true}];assert.equal(cell(input).after.status,"partially_observed");assert.equal(cell(input).after.latencyMs,null);
});
test("a shortened session is censored rather than counted as a complete no-response window",()=>{
  const input=base();input.window.endMs=8000;const out=cell(input);assert.equal(out.after.status,"partially_observed");assert.equal(out.after.observableMs,5000);assert.ok(Math.abs(out.after.observationCoveragePercent-100/3)<1e-9);
});
test("the right boundary of the reaction window is exclusive",()=>{
  const input=base();input.reactions=[reaction("at-end","speech_start",18000)];assert.equal(cell(input,"speech_start").after.status,"no_response");
  input.reactions=[reaction("before-end","speech_start",17999)];assert.equal(cell(input,"speech_start").after.latencyMs,14999);
  input.reactionWindowMs=1000;assert.equal(cell(input,"speech_start").after.status,"no_response");
});
test("failed, cancelled or incorrectly timed presentations are not evaluated",()=>{
  for(const extra of [{status:"failed"},{status:"cancelled"},{endMs:null},{timeMethod:"unknown"},{startMs:null}]){const input=base();input.presentations=[presentation(extra)];assert.equal(cell(input).after.status,"not_evaluable");}
  const input=base();input.presentations=[presentation({startMs:31000,endMs:32000})];assert.equal(cell(input).after.status,"not_evaluable");
});
test("overlapping prompts retain separate temporal candidates and explicit annotations",()=>{
  const input=base();input.presentations=[presentation({mode:"screen",startMs:1000,endMs:null,timeMethod:"screen_render"}),presentation({id:"second",mode:"screen",startMs:2000,endMs:null,timeMethod:"screen_render"})];input.reactions=[reaction("speech","speech_start",3000)];
  let out=analyzePresentationResponses(input);assert.deepEqual(out.presentations[0].overlappingPresentationIds,["second"]);assert.equal(cell(input,"speech_start").after.firstObserved.association,"temporal_candidate");assert.equal(cell(input,"speech_start","elder",1).after.latencyMs,1000);
  input.reactions[0].relatedPromptId="second";assert.equal(cell(input,"speech_start").after.status,"no_response");assert.equal(cell(input,"speech_start","elder",1).after.firstObserved.association,"explicit_annotation");
});
test("unknown ASR timing requires annotation and never substitutes a finalized timestamp",()=>{
  const input=base();input.reactions=[reaction("asr-finalized","speech_start",10000,{timingQuality:"estimated"})];const out=cell(input,"speech_start");assert.equal(out.after.status,"needs_annotation");assert.equal(out.after.latencyMs,null);assert.deepEqual(out.after.unresolvedEventIds,["asr-finalized"]);
});
test("classification availability is separate from audio availability",()=>{
  const input=base();input.availability=input.availability.filter(a=>a.kind!=="substantive_response"&&a.kind!=="backchannel");input.reactions=[reaction("speech","speech_start",4000)];
  assert.equal(cell(input,"speech_start").after.latencyMs,1000);assert.equal(cell(input,"backchannel").after.status,"unobservable");assert.equal(cell(input,"substantive_response").after.status,"unobservable");
});
test("invalid metadata, duplicate prompts and inconsistent count units are rejected",()=>{
  let input=base();input.reactionWindowMs=0;assert.throws(()=>analyzePresentationResponses(input));
  input=base();input.presentations.push(presentation());assert.throws(()=>analyzePresentationResponses(input));
  input=base();input.reactions=[reaction("wrong-unit","nod",3200,{countUnit:"bout"})];assert.throws(()=>analyzePresentationResponses(input),/mixed/);
  input=base();input.presentations=[presentation({startMs:5000,endMs:1000})];assert.throws(()=>analyzePresentationResponses(input));
});
