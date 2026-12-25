import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {tsLoader} from './test-helpers/load-ts.mjs';
const {SessionRecorder}=tsLoader()('lib/client/nonverbal/session-recorder.ts');
const metrics={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:20,elapsedMs:2000};
const pair=(missing=false)=>['elder','caregiver'].map(role=>({role,valid:!missing,reason:missing?'face_missing':null,face:missing?null:{pose:{pitch:0,yaw:0,roll:0}}}));
async function setup(t,{pending=false}={}){
 const previous=global.performance,fetchBefore=global.fetch,dateBefore=Date.now;let now=1000;const wall=Date.now();const requests=[],states=[],errors=[];let release;
 Date.now=()=>wall+(now-1000);
 Object.defineProperty(global,'performance',{configurable:true,value:{now:()=>now,timeOrigin:wall-1000}});
 global.fetch=async(url,options)=>{
  const body=options.body?JSON.parse(options.body):null;requests.push({url,body,keepalive:options.keepalive});
  if(url.includes('/sessions/'))return Response.json({serverMs:wall+(now-1000),session:{startedAt:new Date(wall-10000).toISOString(),endedAt:null}});
  if(url.endsWith('/chunks')&&pending)await new Promise(resolve=>release=resolve);
  if(url.endsWith('/heartbeat'))return Response.json({serverMs:wall+(now-1000),sessionEnded:false});
  return Response.json({acknowledgements:[]});
 };
 const recorder=await SessionRecorder.start({sessionId:'synthetic',elderOnLeft:true,parameters:{},metrics,notify:s=>states.push(s),fatal:e=>errors.push(e)});
 t.after(async()=>{release?.();await recorder.close();global.fetch=fetchBefore;Date.now=dateBefore;Object.defineProperty(global,'performance',{configurable:true,value:previous});});
 return {recorder,requests,states,errors,setNow:value=>{now=value;},release:()=>release?.()};
}
test('acquisition-time samples and null missing values flush with a final partial chunk',async t=>{
 const env=await setup(t);env.setNow(1100);env.recorder.push(1100,pair(),metrics);env.setNow(1200);env.recorder.push(1200,pair(true),metrics);
 env.recorder.recordEvent({eventType:'question_display',role:null,tEndMs:null,timeMethod:'screen_render',status:'observed',topicId:'topic',topicIndex:0,playbackId:null,promptEventId:null,utteranceId:null},1150);
 await env.recorder.close();
 const chunk=env.requests.find(r=>r.url.endsWith('/chunks'));assert.equal(chunk.body.chunks.length,2);
 assert.deepEqual(chunk.body.chunks[0].samples[1],{t_ms:10200,pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'});
 assert.equal(chunk.body.chunks[0].samples[0].t_ms,10100);assert.equal(chunk.keepalive,true);
 const finish=env.requests.find(r=>r.url.endsWith('/finish'));assert.deepEqual(finish.body.expectedLastSeq,{elder:0,caregiver:0});
 assert.equal(env.states.at(-1).status,'saved');assert.equal(env.states.at(-1).acknowledgedSamples,4);
 const event=env.requests.find(r=>r.url.endsWith('/events')).body.events[0];assert.equal(event.tStartMs,10150);
 assert.ok(env.requests.findIndex(r=>r.url.endsWith('/finish'))>env.requests.findIndex(r=>r.url.endsWith('/events')));
});
test('stop flush is idempotent and stops accepting later frames',async t=>{
 const env=await setup(t);env.setNow(1100);env.recorder.push(1100,pair(),metrics);await env.recorder.close();await env.recorder.close();env.recorder.push(1200,pair(),metrics);
 assert.equal(env.requests.filter(r=>r.url.endsWith('/finish')).length,1);assert.equal(env.requests.filter(r=>r.url.endsWith('/chunks')).length,1);
});
test('network backpressure is bounded and reports unsaved data rather than dropping silently',async t=>{
 const env=await setup(t,{pending:true});
 for(let i=1;i<800;i++){env.setNow(1000+i*100);env.recorder.push(1000+i*100,pair(),metrics);}
 assert.equal(env.errors.length,1);assert.equal(env.states.at(-1).status,'failed');assert.equal(env.states.at(-1).pendingBatches,12);assert.match(env.errors[0],/上限/);
 env.release();await tick();
 assert.equal(env.requests.some(r=>r.url.endsWith('/finish')),false);
});
