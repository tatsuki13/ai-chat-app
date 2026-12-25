import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {testDatabaseConfig,verifyTestDatabase} from './test-helpers/local-postgres.mjs';
await verifyTestDatabase(testDatabaseConfig());
process.env.NONVERBAL_ENABLED='1';process.env.NONVERBAL_RESEARCHER_KEY='local-analysis-http-integration-key-20261225';
const load=tsLoader();const store=load('lib/server/nonverbal/store.ts');const analysis=load('lib/server/nonverbal/analysis.ts');
const {nonverbalPrisma:db}=load('lib/server/nonverbal/prisma.ts');const {DEFAULT_NOD_PARAMETERS}=load('lib/nonverbal/nod-detector.ts');const {issueResearcherSession}=load('lib/server/researcher-auth.ts');
const cookie=`acp_nonverbal_researcher=${issueResearcherSession(process.env.NONVERBAL_RESEARCHER_KEY)}`;
const samples=JSON.parse(readFileSync('tests/fixtures/nonverbal/nod-v1.json','utf8')).cases.find(c=>c.name==='single-down-return').samples;
const metrics={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:29,elapsedMs:2800};
async function call(sessionId,kind,method='GET',payload,authenticated=true){const fn=load(`app/api/nonverbal/sessions/[id]/${kind.split("?")[0]}/route.ts`)[method];return fn(new Request(`http://127.0.0.1:3012/api/nonverbal/sessions/${sessionId}/${kind}`,{method,headers:{origin:'http://127.0.0.1:3012',...(authenticated?{cookie}:{}),'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})}),{params:Promise.resolve({id:sessionId})});}
test('PG17 persists immutable analysis revisions, optimistic annotation history and faithful CSV',async()=>{
 const sessionId=randomUUID(),runId=randomUUID(),foreignSession=randomUUID();
 try{
  const base=new Date(Date.now()-100000);await db.session.createMany({data:[{id:sessionId,startedAt:base,dialogueStartedAt:base},{id:foreignSession,startedAt:base}]});const t0=Date.now()-base.getTime()-4000;
  await store.startRun({id:runId,sessionId,elderOnLeft:true,tStartMs:t0,clockSync:{monotonicMs:1000,serverEpochMs:base.getTime()+t0,uncertaintyMs:2,timeOrigin:base.getTime()+t0-1000},detectorParameters:{...DEFAULT_NOD_PARAMETERS,smoothingMs:0},actualCamera:metrics});
  await store.saveChunks(runId,{chunks:['elder','caregiver'].map(role=>({role,chunkSeq:0,samples:samples.map(s=>({t_ms:t0+s.tMs,pitch:s.pitch,yaw:s.yaw,roll:s.roll,valid:s.valid,reason:null}))}))});
  const prompt=randomUUID();await store.saveEvents(runId,{events:[{id:prompt,eventType:'theme_display',role:null,tStartMs:t0,timeMethod:'screen_render',status:'observed',topicId:'theme-a',topicIndex:0},...['elder','caregiver'].map(role=>({id:randomUUID(),eventType:'mic_unavailable_end',role,tStartMs:t0,timeMethod:'capture_state',status:'observed'}))]});
  const utterance=await db.sessionUtterance.create({data:{sessionId,speaker:'caregiver',text:'Synthetic analysis speech',startMs:t0+900,endMs:t0+1800,source:'local_voice'}});
  await store.finishRun(runId,{tEndMs:t0+2800,expectedLastSeq:{elder:0,caregiver:0},stopReason:'user_stop',metrics});
  const auditDir=mkdtempSync(join(tmpdir(),'nonverbal-audit-test-'));
  try { const out=join(auditDir,'audit.json');execFileSync(process.execPath,['scripts/nonverbal-evaluation/audit-run.mjs','--run',runId,'--out',out],{env:process.env});const report=JSON.parse(readFileSync(out,'utf8'));assert.deepEqual(report.integrityProblems,[]);assert.equal(report.roles[0].replayedNodBouts,1);assert.equal(report.roles[1].replayMatchesStored,true);assert.ok(!JSON.stringify(report).includes('Synthetic analysis speech')); } finally {rmSync(auditDir,{recursive:true,force:true});}
  const rawChunks=await db.nonverbalChunk.findMany({where:{runId}});const originalHashes=rawChunks.map(c=>c.payloadHash);
  assert.equal((await call(sessionId,'analysis','GET',undefined,false)).status,401);
  const first=await analysis.recompute(sessionId,{countUnit:'cycle'});assert.equal(first.analysis.sequence,1);assert.equal(first.analysis.result.listening.session[0].nodsPerMinute,null);
  const input={id:randomUUID(),targetType:'utterance',targetId:utterance.id,expectedRevision:0,payload:{label:'substantive',speaker:'caregiver',startMs:t0+900,endMs:t0+1800,timingQuality:'annotated'}};
  assert.equal((await call(foreignSession,'annotations','POST',input)).status,400);
  const saved=await(await call(sessionId,'annotations','POST',input)).json();assert.equal(saved.annotation.revision,1);assert.ok(!JSON.stringify(saved).includes(cookie));
  assert.equal((await(await call(sessionId,'annotations','POST',input)).json()).duplicate,true);
  assert.equal((await call(sessionId,'annotations','POST',{...input,id:randomUUID()})).status,409);
  const second=await analysis.recompute(sessionId,{countUnit:'cycle'});assert.equal(second.analysis.sequence,2);assert.equal(second.analysis.result.listening.session[0].nodCount,1);assert.equal(second.analysis.result.listening.session[0].coveragePercent,100);
  assert.ok(Math.abs(second.analysis.result.listening.session[0].nodsPerMinute-60000/900)<1e-9);
  assert.equal((await analysis.recompute(sessionId,{countUnit:'cycle'})).reused,true);
  const third=await analysis.recompute(sessionId,{countUnit:'cycle',reactionWindowMs:10000});assert.equal(third.analysis.sequence,3);
  const reused=await analysis.recompute(sessionId,{countUnit:'cycle'});assert.equal(reused.analysis.id,second.analysis.id);assert.equal(reused.reused,true);
  const chosen=await analysis.analysisData(sessionId,new URL(`http://127.0.0.1?revision=${second.analysis.id}`));assert.equal(chosen.analysis.sequence,2);assert.equal(chosen.stale,false);assert.equal(chosen.revisions[0].sequence,3);
  assert.equal((await analysis.analysisData(sessionId,new URL('http://127.0.0.1'))).analysis.sequence,3);
  const csv=await call(sessionId,`export?revision=${second.analysis.id}&kind=summary`);
  assert.equal(csv.status,200);assert.match(csv.headers.get('content-type'),/text\/csv/);const text=await csv.text();assert.ok(text.includes(second.analysis.id));assert.ok(text.includes('"100"'));assert.ok(text.includes('"source_hash"'));
  const history=await db.nonverbalAnalysis.findUnique({where:{id:first.analysis.id}});assert.equal(history.result.listening.session[0].nodsPerMinute,null);
  const count=await db.nonverbalSummary.count({where:{analysisRevision:second.analysis.id}});assert.ok(count>=2);
  const nod=await db.nonverbalEvent.findFirst({where:{runId,role:'elder',eventType:'nod'}});
  await analysis.saveAnnotation(sessionId,{id:randomUUID(),targetType:'event',targetId:nod.id,expectedRevision:0,payload:{label:'exclude_nod'}},cookie);
  const fourth=await analysis.recompute(sessionId,{countUnit:'cycle'});assert.equal(fourth.analysis.result.listening.session[0].nodCount,0);
  assert.deepEqual((await db.nonverbalChunk.findMany({where:{runId}})).map(c=>c.payloadHash),originalHashes);
  assert.equal((await db.sessionUtterance.findUnique({where:{id:utterance.id}})).text,'Synthetic analysis speech');
  assert.equal((await analysis.analysisData(sessionId,new URL(`http://127.0.0.1?revision=${second.analysis.id}`))).stale,true);
  await assert.rejects(analysis.exportAnalysis(foreignSession,new URL(`http://127.0.0.1?revision=${second.analysis.id}`)));
 }finally{await db.session.deleteMany({where:{id:{in:[sessionId,foreignSession]}}});await db.$disconnect();}
});
