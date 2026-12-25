// Explicit synthetic demonstration only. Guarded by the existing PG17 test DB verifier.
import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {testDatabaseConfig,verifyTestDatabase} from './test-helpers/local-postgres.mjs';
await verifyTestDatabase(testDatabaseConfig());
const load=tsLoader();
const store=load('lib/server/nonverbal/store.ts');
const {nonverbalPrisma:db}=load('lib/server/nonverbal/prisma.ts');
const {DEFAULT_NOD_PARAMETERS}=load('lib/nonverbal/nod-detector.ts');
const pulse=JSON.parse(readFileSync('tests/fixtures/nonverbal/nod-v1.json','utf8')).cases.find(c=>c.name==='single-down-return').samples;
const sessionId=randomUUID(),runId=randomUUID(),base=new Date(Date.now()-100000);
try{
 await db.session.create({data:{id:sessionId,participantCode:`NV-SYNTHETIC-${randomUUID().slice(0,8)}`,condition:'synthetic_nonverbal',startedAt:base,dialogueStartedAt:base}});
 const t0=Math.round(Date.now()-base.getTime()-4000);
 const metrics={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:29,elapsedMs:2800};
 await store.startRun({id:runId,sessionId,elderOnLeft:true,tStartMs:t0,clockSync:{monotonicMs:1000,serverEpochMs:base.getTime()+t0,uncertaintyMs:2,timeOrigin:base.getTime()+t0-1000},detectorParameters:{...DEFAULT_NOD_PARAMETERS,smoothingMs:0},actualCamera:metrics});
 const values=pulse.map(s=>({t_ms:t0+s.tMs,pitch:s.pitch,yaw:s.yaw,roll:s.roll,valid:true,reason:null}));
 await store.saveChunks(runId,{chunks:['elder','caregiver'].map(role=>({role,chunkSeq:0,samples:values.map(s=>role==='caregiver'&&s.t_ms===t0+1300?{...s,pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'}:s)}))});
 const utterance=await db.sessionUtterance.create({data:{sessionId,speaker:'caregiver',text:'【合成例】毎朝、庭の花を見るのが楽しみです。',startMs:t0+1000,endMs:t0+1800,source:'local_voice',analysisVersion:'synthetic-timing-example'}});
 await store.saveEvents(runId,{events:[{id:randomUUID(),eventType:'question_display',role:null,tStartMs:t0+100,timeMethod:'screen_render',status:'observed',topicId:'synthetic-topic',topicIndex:0,utteranceId:utterance.id}]});
 await store.finishRun(runId,{tEndMs:values.at(-1).t_ms,expectedLastSeq:{elder:0,caregiver:0},stopReason:'user_stop',metrics});
 const samples=await db.$queryRaw`SELECT role,chunk_seq,t_start_ms,t_end_ms,samples FROM nonverbal_chunks WHERE run_id=${runId} ORDER BY role`;
 const relation=await db.$queryRaw`SELECT e.role,e.t_start_ms AS nod_start_ms,u.start_ms AS utterance_start_ms,u.end_ms AS utterance_end_ms FROM nonverbal_events e JOIN nonverbal_runs r ON r.id=e.run_id JOIN utterances u ON u.session_id=r.session_id WHERE r.id=${runId} AND e.event_type='nod' AND e.t_start_ms >= u.start_ms AND e.t_start_ms < u.end_ms`;
 const result={datasetKind:'synthetic',postgresMajor:17,sessionId,runId,notes:'Constructed angles and speech timing only. Not participant data or empirical accuracy.',missingSample:samples.find(r=>r.role==='caregiver').samples[13],speechNodRelation:relation,chunks:samples.map(r=>({role:r.role,chunkSeq:r.chunk_seq,tStartMs:r.t_start_ms,tEndMs:r.t_end_ms,sampleCount:r.samples.length})),viewerPath:`/nonverbal-data/${sessionId}`};
 if(process.env.NONVERBAL_EVIDENCE_PATH)writeFileSync(process.env.NONVERBAL_EVIDENCE_PATH,JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify(result,null,2));
}finally{await db.$disconnect();}
