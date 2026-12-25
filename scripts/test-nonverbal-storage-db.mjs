import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {testDatabaseConfig,verifyTestDatabase} from './test-helpers/local-postgres.mjs';
const config=testDatabaseConfig();await verifyTestDatabase(config);
process.env.NONVERBAL_ENABLED='1';process.env.NONVERBAL_RESEARCHER_KEY='nonverbal-storage-local-integration-key';
const load=tsLoader();const {issueResearcherSession}=load('lib/server/researcher-auth.ts');
const {nonverbalPrisma:db}=load('lib/server/nonverbal/prisma.ts');
const {DEFAULT_NOD_PARAMETERS}=load('lib/nonverbal/nod-detector.ts');
const {assertLocalNonverbalDatabase}=load('lib/server/nonverbal/guard.ts');
const fixture=JSON.parse(readFileSync('tests/fixtures/nonverbal/nod-v1.json','utf8')).cases.find(c=>c.name==='single-down-return').samples;
const cookie=`acp_nonverbal_researcher=${issueResearcherSession(process.env.NONVERBAL_RESEARCHER_KEY)}`;
async function call(route,method='GET',payload,auth=true,origin='http://127.0.0.1:3012'){
 const path=`app/api/nonverbal/${route.replace(/runs\/[^/]+/,'runs/[id]').replace(/sessions\/[^/]+/,'sessions/[id]')}/route.ts`;
 const fn=load(path)[method];const found=route.match(/(?:runs|sessions)\/([^/?]+)/);
 return fn(new Request(`http://127.0.0.1:3012/api/nonverbal/${route}`,{method,headers:{origin,...(auth?{cookie}:{}),'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})}),{params:Promise.resolve({id:found?.[1]})});
}
const timing=new (load('lib/nonverbal/inference-timing.ts').InferenceTiming)();for(let i=0;i<20;i++)timing.add(i+.25);
const actual={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:20,elapsedMs:2000,inferenceDistribution:timing.summary()};

test('local guard rejects cloud, remote and unsafe DB settings before a connection',()=>{
 for(const env of [{DB_PROVIDER:'neon',DB_LOCAL_ONLY:'0',DATABASE_URL:'postgresql://a:b@example.com/cloud'}, {DB_PROVIDER:'local',DB_LOCAL_ONLY:'0',LOCAL_DATABASE_URL:config.connectionString},{DB_PROVIDER:'local',DB_LOCAL_ONLY:'1',LOCAL_DATABASE_URL:'postgresql://a:b@localhost/acp_test'}])assert.throws(()=>assertLocalNonverbalDatabase(env));
 assert.equal(assertLocalNonverbalDatabase(process.env).target.host,'127.0.0.1');
});
test('real PG17 stores null missing samples, synchronizes speech, deduplicates chunks and replays nods',async()=>{
 const sessionId=randomUUID(),runId=randomUUID(),otherId=randomUUID();
 let example;
 try{
  const base=new Date(Date.now()-100000);await db.session.create({data:{id:sessionId,participantCode:`SYNTH-NV-${randomUUID()}`,startedAt:base,dialogueStartedAt:base}});
  await db.session.create({data:{id:otherId,startedAt:base}});
  let t0=Math.round(Date.now()-base.getTime()-1000);const payload={id:runId,sessionId,elderOnLeft:true,tStartMs:t0,clockSync:{monotonicMs:100,serverEpochMs:Date.now(),uncertaintyMs:2,timeOrigin:Date.now()-100},detectorParameters:{...DEFAULT_NOD_PARAMETERS,smoothingMs:0},actualCamera:actual};
  assert.equal((await call('sessions', 'GET',undefined,false)).status,401);
  process.env.NONVERBAL_ENABLED='0';assert.equal((await call('sessions')).status,404);process.env.NONVERBAL_ENABLED='1';
  assert.equal((await call('runs','POST',payload,true,'https://other.invalid')).status,403);
  // Refresh after cold module loading and authentication checks. Keep the
  // synthetic 2.8s sample range within the API's 3s future-time tolerance.
  payload.tStartMs=t0=Date.now()-base.getTime()-1000;
  assert.equal((await call('runs','POST',payload)).status,200);
  assert.equal((await (await call('runs','POST',payload)).json()).duplicate,true);
  // A new request needs a fresh start time: otherwise slow CI can exercise the
  // stale-clock 400 guard instead of the active-run 409 conflict under test.
  assert.equal((await call('runs','POST',{...payload,id:randomUUID(),tStartMs:Date.now()-base.getTime()})).status,409);
  const values=fixture.map(s=>({t_ms:t0+s.tMs,pitch:s.pitch,yaw:s.yaw,roll:s.roll,valid:true,reason:null}));
  const caregiver=values.map(s=>s.t_ms===t0+1300?{...s,pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'}:s);
  const chunks={chunks:[{role:'elder',chunkSeq:0,samples:values},{role:'caregiver',chunkSeq:0,samples:caregiver}]};
  assert.equal((await call(`runs/${runId}/chunks`,'POST',chunks)).status,200);
  const repeated=await(await call(`runs/${runId}/chunks`,'POST',chunks)).json();assert.ok(repeated.acknowledgements.every(a=>a.duplicate));
  const corrupt=structuredClone(chunks);corrupt.chunks[0].samples[0].pitch=1;
  assert.equal((await call(`runs/${runId}/chunks`,'POST',corrupt)).status,409);
  const invalid=structuredClone(chunks);invalid.chunks[1].samples[13].pitch=0;
  assert.equal((await call(`runs/${runId}/chunks`,'POST',invalid)).status,400);
  assert.equal((await call(`runs/${runId}/chunks`,'POST',{chunks:[{role:'elder',chunkSeq:2,samples:[{...values.at(-1),t_ms:values.at(-1).t_ms+100}]}]})).status,409);
  const utterance=await db.sessionUtterance.create({data:{sessionId,speaker:'caregiver',text:'合成の発話。',startMs:t0+1000,endMs:t0+1800,source:'local_voice'}});
  const foreign=await db.sessionUtterance.create({data:{sessionId:otherId,speaker:'elder',text:'別セッション',source:'manual'}});
  const screen={id:randomUUID(),eventType:'question_display',role:null,tStartMs:t0+100,timeMethod:'screen_render',status:'observed',topicId:'synthetic-topic',topicIndex:0,utteranceId:foreign.id};
  assert.equal((await call(`runs/${runId}/events`,'POST',{events:[screen]})).status,400);
  const accepted={...screen,utteranceId:utterance.id};assert.equal((await call(`runs/${runId}/events`,'POST',{events:[accepted]})).status,200);
  assert.equal((await call(`runs/${runId}/events`,'POST',{events:[accepted]})).status,200);
  const ending={tEndMs:values.at(-1).t_ms,expectedLastSeq:{elder:0,caregiver:1},stopReason:'user_stop',metrics:actual};
  assert.equal((await call(`runs/${runId}/finish`,'POST',ending)).status,409);
  ending.expectedLastSeq.caregiver=0;assert.equal((await call(`runs/${runId}/finish`,'POST',ending)).status,200);
  assert.equal((await(await call(`runs/${runId}/finish`,'POST',ending)).json()).duplicate,true);
  assert.equal((await call(`runs/${runId}/chunks`,'POST',chunks)).status,200);
  const result=await(await call(`runs/${runId}`)).json();
  assert.deepEqual(result.run.actualCamera.inferenceDistribution,actual.inferenceDistribution);assert.deepEqual(result.run.metrics.inferenceDistribution,actual.inferenceDistribution);
  assert.equal(result.events.find(e=>e.eventType==='nod').utteranceId,utterance.id);assert.equal(result.run.status,'completed');assert.equal(result.events.filter(e=>e.eventType==='nod'&&e.role==='elder').length,1);assert.equal(result.events.filter(e=>e.eventType==='nod'&&e.role==='caregiver').length,0);
  const sampleRows=await db.$queryRaw`SELECT role,chunk_seq,t_start_ms,t_end_ms,samples FROM nonverbal_chunks WHERE run_id=${runId} ORDER BY role`;
  assert.equal(sampleRows.find(r=>r.role==='caregiver').samples[13].pitch,null);
  assert.equal(sampleRows.find(r=>r.role==='caregiver').samples[13].reason,'face_missing');
  const apiSpeech=await(await call(`sessions/${sessionId}/utterances`)).json();assert.equal(apiSpeech.utterances[0].startMs,t0+1000);assert.equal(apiSpeech.timingBase,'sessions.started_at');
  const relation=await db.$queryRaw`SELECT e.t_start_ms AS nod_start_ms,u.start_ms AS utterance_start_ms,u.end_ms AS utterance_end_ms FROM nonverbal_events e JOIN nonverbal_runs r ON r.id=e.run_id JOIN utterances u ON u.session_id=r.session_id WHERE r.id=${runId} AND e.event_type='nod' AND e.t_start_ms >= u.start_ms AND e.t_start_ms < u.end_ms`;
  assert.equal(relation.length,1);assert.equal(relation[0].nod_start_ms,t0+1100);
  await assert.rejects(db.$executeRaw`UPDATE nonverbal_chunks SET samples='[{"t_ms":0,"pitch":0,"yaw":null,"roll":null,"valid":false,"reason":"face_missing"}]'::jsonb WHERE run_id=${runId}`);
  await db.sessionUtterance.delete({where:{id:utterance.id}});assert.equal((await db.nonverbalEvent.findUnique({where:{id:accepted.id}})).utteranceId,null);
  example={datasetKind:'synthetic',postgresMajor:17,notes:'Isolated local PostgreSQL. Example times are session-relative; not empirical accuracy.',run:{id:runId,status:result.run.status,clockSync:result.run.clockSync},missingSample:sampleRows.find(r=>r.role==='caregiver').samples[13],speechNodRelation:relation[0],storedChunks:sampleRows.map(r=>({role:r.role,chunkSeq:r.chunk_seq,sampleCount:r.samples.length})),nodCounts:{elder:1,caregiver:0}};
  if(process.env.NONVERBAL_EVIDENCE_PATH)writeFileSync(process.env.NONVERBAL_EVIDENCE_PATH,JSON.stringify(example,null,2)+'\n');
 }finally{
  await db.session.deleteMany({where:{id:{in:[sessionId,otherId]}}});
  await db.$disconnect();
 }
});
