import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {tsLoader} from '../test-helpers/load-ts.mjs';
import {testDatabaseConfig,verifyTestDatabase} from '../test-helpers/local-postgres.mjs';
import {localAppOrigin} from './preflight.mjs';
import {verifySyntheticHttpServer} from './finalization-server.mjs';
const opts={};for(let i=2;i<process.argv.length;i+=2){const key=process.argv[i];if(!['--out','--app-origin','--protect-session'].includes(key)||!process.argv[i+1]||Object.hasOwn(opts,key))throw Error('Use --out FILE [--app-origin LOOPBACK_URL] [--protect-session ID]');opts[key]=process.argv[i+1];}
if(!opts['--out'])throw Error('--out is required');
try{await stat(opts['--out']);throw Error('Output file already exists');}catch(e){if(e.code!=='ENOENT')throw e;}
const config=testDatabaseConfig();await verifyTestDatabase(config);
const origin=localAppOrigin(opts['--app-origin']||'http://127.0.0.1:3012');
const serverConfiguration=verifySyntheticHttpServer(origin,process.env.LOCAL_DATABASE_URL,process.env.NONVERBAL_RESEARCHER_KEY);
const load=tsLoader(),db=load('lib/prisma.ts').prisma,topic=load('lib/acp-mvp.ts').DISCUSSION_TOPICS[0],code=`NV-SYNTH-END-${randomUUID()}`,runId=randomUUID(),requestId=randomUUID();
let sessionId=null,cookie='',phase='auth',error=null;const http=[];
const report={kind:'synthetic HTTP local-LLM and PG17 finalization integration check',generatedAt:new Date().toISOString(),serverConfiguration,fixture:'constructed angles, camera metrics and manual dialogue; no participants, camera, microphone or ASR',checks:{},limitations:['This is a short constructed software integration scenario, not two-person detection or a 30-minute endurance/accuracy result.','Camera stop and microphone release are not exercised by this HTTP-only scenario.','No real participant source is modified, and no generated minutes body or raw conversation is included in this report.','HTTP success and language-model narrative success are checked separately; safe structured fallback is not reported as successful LLM prose.']};
async function call(path,data,method='POST',expected=200){const response=await fetch(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.timeout(path==='/api/ai/final-minutes'?720000:15000)});http.push({path,status:response.status});assert.equal(response.status,expected,`${phase}: HTTP status`);return {response,body:await response.json()};}
async function protectedSnapshot(){
 const source=await db.session.findUnique({
  where:{id:opts['--protect-session']},
  include:{
   utterances:{orderBy:{id:'asc'}},slotStates:{orderBy:{id:'asc'}},subSlotStates:{orderBy:{id:'asc'}},
   slotProcessingStates:{orderBy:{topicId:'asc'}},finalMinutes:{orderBy:{id:'asc'}},
   nonverbalRuns:{orderBy:{id:'asc'},include:{chunks:{orderBy:[{role:'asc'},{chunkSeq:'asc'}]},events:{orderBy:{id:'asc'}}}}
  }
 });
 assert.ok(source,'Protected source session is missing');
 return createHash('sha256').update(JSON.stringify(source)).digest('hex');
}
let protectedBefore;
try{
 const login=await call('/api/researcher/session',{key:process.env.NONVERBAL_RESEARCHER_KEY});cookie=login.response.headers.getSetCookie()[0].split(';')[0];
 if(opts['--protect-session'])protectedBefore=await protectedSnapshot();
 phase='create';const started=await call('/api/session/start',{participant_code:code,condition:'synthetic_nonverbal_finish'});sessionId=started.body.session.id;assert.equal((await db.session.findUnique({where:{id:sessionId}})).participantCode,code);const base=Date.parse(started.body.session.started_at);
 await call(`/api/session/${sessionId}`,{start_dialogue:true},'PATCH');
 phase='utterances';
 for(const [index,speaker,text] of [[0,'elder','毎朝、庭の花を見る時間を大切にしています。花が咲くのを楽しみにしているからです。'],[1,'caregiver','花を見る時間を続けられるよう、庭の手入れを手伝います。']])await call('/api/utterance',{session_id:sessionId,speaker,text,source:'manual',topic_id:topic.id,topic_index:0,startedAt:base+200+index*1000,endedAt:base+900+index*1000});
 phase='run';const parameters={...load('lib/nonverbal/nod-detector.ts').DEFAULT_NOD_PARAMETERS,smoothingMs:0},metrics={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:29,elapsedMs:2800};
 await call('/api/nonverbal/runs',{id:runId,sessionId,elderOnLeft:true,tStartMs:0,clockSync:{monotonicMs:1000,serverEpochMs:base,uncertaintyMs:2,timeOrigin:base-1000},detectorParameters:parameters,actualCamera:metrics});
 const pulse=JSON.parse(await readFile('tests/fixtures/nonverbal/nod-v1.json','utf8')).cases.find(c=>c.name==='single-down-return').samples,values=pulse.map(s=>({t_ms:s.tMs,pitch:s.pitch,yaw:s.yaw,roll:s.roll,valid:true,reason:null}));
 await call(`/api/nonverbal/runs/${runId}/chunks`,{chunks:['elder','caregiver'].map(role=>({role,chunkSeq:0,samples:values.map(s=>role==='caregiver'&&s.t_ms===1300?{...s,pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'}:s)}))});
 await call(`/api/nonverbal/runs/${runId}/events`,{events:[{id:randomUUID(),eventType:'theme_display',role:null,tStartMs:0,timeMethod:'screen_render',status:'observed',topicId:topic.id,topicIndex:0},{id:randomUUID(),eventType:'dialogue_end',role:null,tStartMs:2800,timeMethod:'session_state',status:'observed'}]});
 phase='finish-run';const finish={tEndMs:2800,expectedLastSeq:{elder:0,caregiver:0},stopReason:'session_end',metrics};const closed=await call(`/api/nonverbal/runs/${runId}/finish`,finish);assert.equal(closed.body.run.status,'completed');assert.equal((await call(`/api/nonverbal/runs/${runId}/finish`,finish)).body.duplicate,true);
 report.checks.runClosedAndReplayIdempotent=true;
 phase='final-minutes';console.log(JSON.stringify({phase,syntheticSessionId:sessionId}));
 const request={session_id:sessionId,request_id:requestId,finalize:true,current_topic:topic.id,current_topic_title:topic.title};
 const final=await call('/api/ai/final-minutes',request);assert.equal(final.body.request_status,'completed');assert.ok(final.body.session.ended_at);assert.ok(final.body.final_minutes.id);
 const narrative=final.body.final_minutes.json.acp_minutes_llm_meta;
 report.narrative={source:narrative?.source,llmSucceeded:narrative?.llmSucceeded,narrativeGenerationStatus:narrative?.narrativeGenerationStatus,fallbackUsed:narrative?.fallbackUsed};
 const saved=await db.session.findUnique({where:{id:sessionId},include:{finalMinutes:true,slotProcessingStates:true,aiActionEvents:{where:{actionType:'FINAL_MINUTES_REQUEST'}}}});
 assert.ok(saved.endedAt);assert.equal(saved.finalMinutes.length,1);assert.equal(saved.aiActionEvents.length,1);assert.equal(saved.aiActionEvents[0].result,'completed');
 report.checks.minutesAndEndedAtCommitted=true;report.slotOutcomes=final.body.slot_update_results.map(r=>({topicId:r.topicId,outcome:r.outcome,processedCount:r.processedUtteranceIds.length}));
 phase='replay';const replay=await call('/api/ai/final-minutes',request);assert.equal(replay.body.idempotent_replay,true);assert.equal(replay.body.final_minutes.id,final.body.final_minutes.id);assert.equal(await db.finalMinute.count({where:{sessionId}}),1);report.checks.finalizationReplayIdempotent=true;
 phase='analysis';const analysis=await call(`/api/nonverbal/sessions/${sessionId}/recompute`,{runIds:[runId]});assert.equal(analysis.body.analysis.sequence,1);report.checks.closedSessionAnalysisReadable=(await call(`/api/nonverbal/sessions/${sessionId}/analysis`,undefined,'GET')).response.status===200;
 phase='post-close';await call('/api/utterance',{session_id:sessionId,speaker:'elder',text:'終了後の合成書込確認。',source:'manual'},'POST',409);report.checks.closedConversationRejectsNewUtterances=true;
 if(opts['--protect-session']){report.checks.protectedSourceUnchanged=await protectedSnapshot()===protectedBefore;assert.equal(report.checks.protectedSourceUnchanged,true);}else report.checks.protectedSourceUnchanged=null;
 assert.equal(report.narrative.llmSucceeded,true);assert.equal(report.narrative.narrativeGenerationStatus,'success');assert.equal(report.narrative.fallbackUsed,false);
 report.checks.localLlmNarrativeSucceeded=true;
}catch(e){error=e;report.failure={phase,type:e.name};}
finally{
 if(sessionId){const active=await db.aIActionEvent.findFirst({where:{sessionId,actionType:'FINAL_MINUTES_REQUEST',result:'processing'}});if(active){report.cleanup='deferred; finalization remains processing';report.syntheticSessionId=sessionId;}else{await db.session.deleteMany({where:{id:sessionId,participantCode:code,condition:'synthetic_nonverbal_finish'}});report.cleanup=(await db.session.count({where:{id:sessionId}}))===0?'synthetic fixture deleted':'not deleted';}}
 await db.$disconnect();
}
report.http=http;report.passed=!error;await writeFile(opts['--out'],JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({passed:report.passed,failure:report.failure,checks:report.checks,narrative:report.narrative,cleanup:report.cleanup}));if(error)process.exitCode=1;
