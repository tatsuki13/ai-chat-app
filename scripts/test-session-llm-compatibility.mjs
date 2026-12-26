import assert from 'node:assert/strict';
import {test} from 'node:test';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {componentFunctions} from './test-helpers/component-functions.mjs';
const errorModule=tsLoader()('lib/session-llm-compatibility.ts');
const {SessionLlmProfileError,SESSION_LLM_PROFILE_MISMATCH,SESSION_LLM_PROFILE_RECOVERY}=errorModule;
for(const [label,current,saved,compatible]of[
 ['normal session in normal mode',null,null,true],
 ['old unpinned session in pinned local mode',{fingerprint:'current'},null,false],
 ['same local model',{fingerprint:'current'},{fingerprint:'current'},true],
 ['changed local model',{fingerprint:'current'},{fingerprint:'previous'},false],
 ['local session in cloud mode',null,{fingerprint:'previous'},false],
])test(label,()=>{
 const profile=tsLoader({'lib/ai/provider.ts':{getLocalLlmSessionProfile:()=>current}})('lib/ai/session-profile.ts');
 const result=profile.sessionLlmCompatibility(saved);
 assert.equal(result.compatible,compatible);assert.equal(result.message,compatible?null:SESSION_LLM_PROFILE_RECOVERY);
 assert.deepEqual(saved, saved?{fingerprint:saved.fingerprint}:null);assert.ok(!JSON.stringify(result).includes('fingerprint'));
});
for(const legacy of [false,true])test(`profile mismatch API is a recoverable configuration conflict (${legacy?'legacy':'typed'})`,async()=>{
 let background=0;
 const {POST}=tsLoader({
  'next/server':{NextResponse:{json:(body,options)=>Response.json(body,options)},after:()=>background++},
  'lib/ai/provider.ts':{withLlmTrace:(_,run)=>run()},
  'lib/server/ai-question.ts':{generateAiQuestionForTopic:async()=>{throw legacy?Error('LLM session profile mismatch. Start a new session for this model configuration.'):new SessionLlmProfileError();}},
  'lib/server/shared-dialogue-background.ts':{runSharedAnalysis:()=>assert.fail()},
  'lib/server/slot-processing.ts':{updateSlotsForTopic:()=>assert.fail()},
 })('app/api/ai/next-question/route.ts');
 const response=await POST(new Request('http://localhost/api/ai/next-question',{method:'POST',body:JSON.stringify({session_id:'old',request_id:'test'})}));
 assert.equal(response.status,409);const body=await response.json();assert.equal(body.error_code,SESSION_LLM_PROFILE_MISMATCH);assert.equal(body.error,SESSION_LLM_PROFILE_RECOVERY);assert.equal(background,0);
});
test('session read reports compatibility before generation without exposing saved configuration',async()=>{
 let writes=0;
 const session={id:'s',participantCode:'test',condition:null,startedAt:new Date(),dialogueStartedAt:null,endedAt:null,currentTopicId:'current_life_values',currentTopicIndex:0,aiActionEvents:[]};
 const {GET}=tsLoader({
  'next/server':{NextResponse:{json:(body,options)=>Response.json(body,options)}},
  'lib/prisma.ts':{prisma:{session:{findUnique:async({select})=>{assert.equal(select.aiActionEvents.where.actionType,'LLM_SESSION_PROFILE');return session;},update:()=>writes++},sessionUtterance:{count:async()=>0,findMany:async()=>[]}}},
  'lib/ai/provider.ts':{getLocalLlmSessionProfile:()=>({fingerprint:'pinned-model'})},
 })('app/api/session/[id]/route.ts');
 const response=await GET(new Request('http://localhost/api/session/s'),{params:Promise.resolve({id:'s'})});
 assert.equal(response.status,200);const body=await response.json();assert.equal(body.session.ai_compatibility.compatible,false);assert.ok(body.session.ai_compatibility.message.includes('新規'));assert.equal(writes,0);assert.ok(!JSON.stringify(body).includes('pinned-model'));assert.ok(!JSON.stringify(body).includes('aiActionEvents'));
});
test('incompatible session offers recovery instead of starting an impossible generation',async()=>{
 const g={session:{id:'s',ai_compatibility:{compatible:false,message:SESSION_LLM_PROFILE_RECOVERY}},busyAction:null,primeRealtimeSpeech:()=>assert.fail(),runNextQuestionAction:()=>assert.fail()};
 componentFunctions('app/session/page.tsx',['handleNextQuestionAction'],g);await g.handleNextQuestionAction();
});
test('client preserves the actionable profile error instead of replacing it with retry advice',()=>{
 class ApiRequestError extends Error{constructor(message){super(message);this.errorCode=SESSION_LLM_PROFILE_MISMATCH;}}
 const g={ApiRequestError};componentFunctions('app/session/page.tsx',['getAiQuestionErrorMessage'],g);
 assert.equal(g.getAiQuestionErrorMessage(new ApiRequestError(SESSION_LLM_PROFILE_RECOVERY)),SESSION_LLM_PROFILE_RECOVERY);
});
