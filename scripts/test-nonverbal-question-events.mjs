import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tsLoader } from './test-helpers/load-ts.mjs';

// Exercise the real screen publisher, recorder, protocol and store together.
// Only the transport and database adapter are replaced; no existing data is used.
function fixture() {
 const rows=new Map(),writes=[];
 const tx={
  $queryRaw:async()=>[],
  nonverbalRun:{findUnique:async()=>({id:'run',sessionId:'session',status:'running',tStartMs:0,lastHeartbeatAt:new Date()})},
  session:{findUnique:async()=>({id:'session',startedAt:new Date(Date.now()-10000)})},
  nonverbalEvent:{findUnique:async({where})=>rows.get(where.id)??null,create:async({data})=>{
   assert.equal('questionId' in data,false,'question identity belongs in JSON metadata');
   rows.set(data.id,data);writes.push(data);return data;
  }},
 };
 const load=tsLoader({
  'lib/server/nonverbal/guard.ts':{assertLocalNonverbalDatabase(){}},
  'lib/server/nonverbal/prisma.ts':{nonverbalPrisma:{$transaction:async run=>run(tx)}},
 });
 return{rows,writes,load,save:load('lib/server/nonverbal/store.ts').saveEvents};
}
const metrics={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:20,elapsedMs:2000};
for(const audio of [false,true])test(`generated question events save through the recorder with audio ${audio?'enabled':'disabled'}`,async()=>{
 const f=fixture(),previous=globalThis.fetch,states=[],errors=[],batches=[];
 let recorder;
 globalThis.fetch=async(url,options)=>{
  const body=options.body?JSON.parse(options.body):null;
  if(url.includes('/sessions/'))return Response.json({serverMs:Date.now(),session:{startedAt:new Date(Date.now()-10000).toISOString(),endedAt:null}});
  if(url.endsWith('/events')){
   batches.push(body);
   try{return Response.json(await f.save('run',body));}
   catch(error){return Response.json({error:error.message},{status:error.status??500});}
  }
  return Response.json({});
 };
 try{
  const {SessionRecorder}=f.load('lib/client/nonverbal/session-recorder.ts');
  recorder=await SessionRecorder.start({sessionId:'session',elderOnLeft:true,parameters:{},metrics,notify:s=>states.push(s),fatal:e=>errors.push(e)});
  let frame;
  const {ScreenPresentationRecorder}=f.load('lib/client/nonverbal/screen-presentations.ts');
  const screen=new ScreenPresentationRecorder(signal=>recorder.recordEvent(signal.event,signal.capturedAt),callback=>{frame=callback;return()=>{frame=null;};},()=>performance.now());
  screen.update({sessionId:'session',active:true,topicId:'topic',topicIndex:0,openingQuestion:'Opening?',prompt:{tone:'question',body:'What matters to you?',questionId:'request-question'}});
  frame();
  const question=f.load('lib/nonverbal/storage-protocol.ts').event;
  if(audio)for(const eventType of ['ai_audio_start','ai_audio_end'])recorder.recordEvent({eventType,presentationKind:'question',questionId:'request-question',role:null,tEndMs:null,timeMethod:eventType==='ai_audio_start'?'audio_start_proxy':'audio_ended_proxy',status:'observed',topicId:'topic',topicIndex:0,playbackId:'playback',promptEventId:null,utteranceId:null});
  await recorder.close();
  assert.deepEqual(errors,[]);assert.equal(states.at(-1).status,'saved');
  assert.deepEqual(f.writes.map(e=>e.eventType),audio?['theme_display','question_display','ai_audio_start','ai_audio_end']:['theme_display','question_display']);
  for(const row of f.writes.filter(e=>e.eventType!=='theme_display')){
   assert.equal(row.metadata.questionId,'request-question');assert.equal(row.promptEventId,null);
  }
  assert.equal(f.writes.find(e=>e.eventType==='ai_audio_start')?.metadata.presentationKind,audio?'question':undefined);
  assert.ok(!JSON.stringify(f.writes).includes('What matters to you?'));
  // Replaying the same batch remains idempotent with the new metadata field.
  const replay=await f.save('run',batches[0]);assert.equal(replay.acknowledgements.length,f.writes.length);
  const value=batches[0].events.find(e=>e.eventType==='question_display');
  assert.throws(()=>question({...value,questionId:'bad question ID'}),/IDが不正/);
 }finally{await recorder?.close();globalThis.fetch=previous;}
});
test('real event references still require an existing event in the same run',async()=>{
 const f=fixture(),event={id:'event',eventType:'ai_audio_start',role:null,tStartMs:100,tEndMs:null,timeMethod:'audio_start_proxy',status:'observed',questionId:'question',promptEventId:'missing'};
 await assert.rejects(f.save('run',{events:[event]}),error=>error.status===400&&error.message==='提示の所属が異なります。');
 f.rows.set('foreign',{id:'foreign',runId:'another-run'});
 await assert.rejects(f.save('run',{events:[{...event,promptEventId:'foreign'}]}),/提示の所属が異なります/);
 f.rows.set('screen',{id:'screen',runId:'run'});
 await f.save('run',{events:[{...event,promptEventId:'screen'}]});
 assert.equal(f.writes[0].promptEventId,'screen');assert.equal(f.writes[0].metadata.questionId,'question');
});
