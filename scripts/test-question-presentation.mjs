import assert from 'node:assert/strict';
import {test} from 'node:test';
import {componentFunctions} from './test-helpers/component-functions.mjs';
import {tsLoader} from './test-helpers/load-ts.mjs';
const i18nLoad=tsLoader(), {languageOrJapanese}=i18nLoad('lib/i18n/language.ts'), {topicPresentation}=i18nLoad('lib/i18n/dictionary.ts');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
function fixture({enabled=true, failure=null, suppress=true}={}) {
 const prompts=[],notices=[],actions=[],timings=[],spoken=[],logs=[],signals=[];let now=0;
 const playback=deferred();
 const g={getLanguage:()=>'ja',languageOrJapanese,topicPresentation,AbortController, nextQuestionInFlightRef:{current:null},setBusyActionState(){},performance:{now:()=>now},Date,crypto:globalThis.crypto,console:{info:(...args)=>logs.push(args),warn(){}},flushSync:run=>run(),
  questionReadAloud:enabled,questionRequestContextRef:{current:null},questionGenerationRef:{current:0},questionPresentationRef:{current:null},
  sessionRef:{current:{id:'s'}},currentTopicRef:{current:'t'},currentTopic:{id:'t',slot_name:'slot',openingQuestion:'最初の質問ですか？'},utterancesRef:{current:[]},
  aiSpeechPlaybackRef:{current:null},activePlaybackControlRef:{current:null},pendingSpokenContentRef:{current:null},speechPlayerRef:{current:null},
  clearPromptRestoreTimeout(){},setStatusText(){},setBusyAction(){},setAiProcessingStatus(){},setDeveloperSlotClassificationDebug(){},
  setPromptPanel:p=>{prompts.push(p);if(p.tone==='question')timings.push({stage:'screen_commit',at:now,id:p.questionId});},
  setSpeechNotice:value=>notices.push(value),setRetryableSpokenContent:value=>{g.retryableSpokenContent=value;},
  setPlaybackControlValue(value){g.activePlaybackControlRef.current=value;},setPlaybackPhase(){},endPushToTalk(){},
  microphoneModeRef:{current:'smartphone'},withPersistedConversation:async(id,run)=>run(),setRemoteMicControlNotice(){},
  updateAiSpeechState:async body=>{actions.push(body);return{state:{revision:1}};},getAiSpeechStateRevision:r=>r?.state?.revision??null,
  getConnectedRemoteMicRoles:()=>[],waitForRemoteMicCaptureState:async({captureState})=>captureState==='suppressed'&&!suppress?{ok:false,roles:[],reason:'capture_suppress_failed'}:{ok:true},
  publishNonverbalSignal:signal=>{signals.push(signal);if(signal.event.eventType==='ai_audio_start')timings.push({stage:'playing',at:now});},
  getSpeechPlayer:()=>({play:async request=>{spoken.push(request);await playback.promise;if(!failure)request.onStart(new Date().toISOString());return{status:failure?'failed':'completed',startedAt:failure?null:new Date().toISOString(),endedAt:new Date().toISOString(),errorCode:failure,errorMessage:failure==='autoplay_blocked'?'ブラウザが自動再生を停止しました。再生ボタンを押してください。':'音声を再生できませんでした。'};}}),
  logAiSpeechPlayback:async()=>{},schedulePendingSpokenContent(){},showTemporaryErrorPrompt:()=>assert.fail('question must remain visible'),showRemoteMicControlError(){},TranscriptDrainError:class extends Error{},
  getPendingPrompt:()=>({title:'AI質問生成',body:'質問を作成しています',tone:'status'}),getLatestPersistedUtteranceId:()=>null,
  generateNextQuestionNow:async()=>({requestId:'question-1',suggestion:{question:'確定した質問ですか？',transition_phrase:'音声に含めない前置き'}}),applyAiQuestionProcessingState(){},setTransitionProposal(){},
  retryableSpokenContent:null,retryingSpeech:false,aiSpeechActive:false,primeRealtimeSpeech(){},setRetryingSpeech(){},
  session:{id:'s'},busyAction:null,currentTopicIndex:0,developerSlotControl:{},promptPanel:null,restorablePromptPanelRef:{current:null},isRestorablePrompt:()=>false,waitForUtteranceEdits:async()=>{},
  postJson:async()=>({slot_states:[],slot_control:{}}),setDeveloperSlotStates(){},setDeveloperSlotControl(){},
  decideConversationAction:()=>({type:'continue',reason:'終了確認の結果'}),
 };
 componentFunctions('app/session/page.tsx',['revealQuestion','presentGeneratedQuestion','playSpokenContent','cancelActiveAiSpeechPlayback','runNextQuestionAction','buildQuestionText','handleRetrySpokenContent','handleAction','showEndConfirmation'],g);
 return{g,prompts,notices,actions,timings,spoken,logs,signals,start:()=>{now=1234;playback.resolve();},setTime:value=>now=value};
}
test('generation shows its message, preparation stays blank, and final text appears at playback start',async()=>{
 const f=fixture();await f.g.runNextQuestionAction();await tick();
 assert.equal(f.prompts[0].body,'質問を作成しています');assert.equal(f.prompts.at(-1).body,'');
 assert.equal(f.timings.length,0);assert.equal(f.spoken[0].text,'確定した質問ですか？');assert.equal(f.spoken[0].questionId,'question-1');
 f.start();await tick();
 assert.equal(f.prompts.at(-1).body,f.spoken[0].text);assert.equal(f.prompts.at(-1).questionId,f.spoken[0].questionId);
 assert.deepEqual(f.timings.map(t=>t.at),[1234,1234]);
 assert.ok(!JSON.stringify(f.logs).includes('確定した質問'));assert.ok(!JSON.stringify(f.logs).includes('音声に含めない前置き'));
 assert.deepEqual(f.actions.map(a=>a.action),['start','end']);
});
test('voice disabled shows final text immediately and never starts synthesis or microphone suppression',async()=>{
 const f=fixture({enabled:false});await f.g.runNextQuestionAction();
 assert.equal(f.prompts.at(-1).body,'確定した質問ですか？');assert.equal(f.spoken.length,0);assert.equal(f.actions.length,0);assert.equal(f.timings[0].at,0);
});
test('question audio events retain question identity as metadata rather than an event reference',async()=>{
 const f=fixture();await f.g.runNextQuestionAction();await tick();f.start();await tick();
 assert.deepEqual(f.signals.map(s=>s.event.eventType),['ai_audio_start','ai_audio_end']);
 for(const {event} of f.signals){assert.equal(event.questionId,'question-1');assert.equal(event.promptEventId,null);}
});
for(const failure of [null,'kokoro_unavailable'])for(const decision of ['continue','complete_session'])test(`end check cancels prepared speech before slot processing and ignores late ${failure??'playing'} (${decision})`,async()=>{
 const f=fixture({failure});await f.g.runNextQuestionAction();await tick();
 f.g.decideConversationAction=()=>({type:decision,reason:'終了確認の結果'});
 f.g.postJson=async()=>{
  assert.equal(f.g.questionPresentationRef.current,null);assert.equal(f.g.aiSpeechPlaybackRef.current,null);
  assert.ok(f.actions.some(action=>action.action==='cancel'));
  return{slot_states:[],slot_control:{}};
 };
 await f.g.handleAction('check_end');assert.equal(f.prompts.at(-1).tone,'end');
 const count=f.prompts.length;f.start();await tick();
 assert.equal(f.prompts.length,count);assert.equal(f.prompts.at(-1).body,'終了確認の結果');assert.equal(f.g.retryableSpokenContent,null);
});
test('timer end confirmation immediately invalidates speech callbacks even before cancellation is acknowledged',async()=>{
 const f=fixture();await f.g.runNextQuestionAction();await tick();const release=deferred();
 f.g.updateAiSpeechState=async()=>release.promise;
 f.g.showEndConfirmation('時間終了');assert.equal(f.prompts.at(-1).body,'時間終了');
 const count=f.prompts.length;f.start();await tick();assert.equal(f.prompts.length,count);assert.equal(f.g.questionPresentationRef.current,null);
 release.resolve({state:{revision:2}});await tick();assert.equal(f.g.retryableSpokenContent,null);
});
for(const failure of ['voicevox_unavailable','kokoro_unavailable','kokoro_busy','NotSupportedError','autoplay_blocked'])test(`failure ${failure} shows final question and retries that identity without generation`,async()=>{
 const f=fixture({failure});let generates=0;const gen=f.g.generateNextQuestionNow;f.g.generateNextQuestionNow=async()=>{generates++;return gen();};
 await f.g.runNextQuestionAction();await tick();f.start();await tick();
 assert.equal(f.prompts.at(-1).tone,'question');assert.equal(f.prompts.at(-1).body,'確定した質問ですか？');assert.ok(f.notices.at(-1));assert.ok(f.g.retryableSpokenContent);
 await f.g.handleRetrySpokenContent();assert.equal(generates,1);assert.equal(f.spoken.length,2);
 assert.equal(f.spoken[0].questionId,f.spoken[1].questionId);assert.equal(f.spoken[0].text,f.spoken[1].text);
});
test('microphone preparation failure still shows question with retry and releases the gate',async()=>{
 const f=fixture({suppress:false});await f.g.runNextQuestionAction();await tick();
 assert.equal(f.spoken.length,0);assert.equal(f.prompts.at(-1).tone,'question');assert.ok(f.g.retryableSpokenContent);assert.match(f.notices.at(-1),/マイク/);
 assert.deepEqual(f.actions.map(a=>a.action),['start','cancel']);assert.equal(f.g.aiSpeechPlaybackRef.current,null);
});
test('switching question/session cancels queued display and ignores a late playing callback',async()=>{
 const f=fixture();await f.g.runNextQuestionAction();await tick();
 await f.g.cancelActiveAiSpeechPlayback();f.g.sessionRef.current={id:'new'};
 const count=f.prompts.length;f.start();await tick();assert.equal(f.prompts.length,count);assert.equal(f.timings.length,0);assert.equal(f.g.retryableSpokenContent,null);
});
for(const change of ['session','topic','generation'])test(`late generated result after ${change} change does not affect display or audio`,async()=>{
 const f=fixture();const gate=deferred();f.g.generateNextQuestionNow=()=>gate.promise;
 const run=f.g.runNextQuestionAction();await tick();
 if(change==='session')f.g.sessionRef.current={id:'new'};
 if(change==='topic')f.g.currentTopicRef.current='next-topic';
 if(change==='generation')f.g.questionGenerationRef.current++;
 const count=f.prompts.length;gate.resolve({suggestion:{question:'古い応答',transition_phrase:''}});await run;
 assert.equal(f.prompts.length,count);assert.equal(f.spoken.length,0);
});
test('cancelled question IDs cannot be retried after newer question is prepared',async()=>{
 const f=fixture();f.g.presentGeneratedQuestion('old','前の質問','t','質問');await tick();
 await f.g.cancelActiveAiSpeechPlayback();f.g.presentGeneratedQuestion('new','新しい質問','t','質問');await tick();
 const count=f.spoken.length;await f.g.playSpokenContent({questionId:'old',text:'前の質問',contentType:'question',topicId:'t'});assert.equal(f.spoken.length,count);
 f.start();await tick();assert.equal(f.prompts.at(-1).body,'新しい質問');
});
test('cancel during transcript drain never starts old question generation or replaces the new prompt',async()=>{
 const f=fixture(),drain=deferred();let generated=0;
 f.g.withPersistedConversation=async(_,run)=>{await drain.promise;return run();};
 f.g.generateNextQuestionNow=async()=>{generated++;return {};};
 const run=f.g.runNextQuestionAction();await tick();await f.g.cancelActiveAiSpeechPlayback();
 const count=f.prompts.length;drain.resolve();await run;assert.equal(f.prompts.length,count);assert.equal(generated,0);
});
test('rapid generation clicks share one request and cannot prime or regenerate twice',async()=>{
 const gate=deferred();let calls=0,primes=0;
 const g={session:{id:'s'},busyAction:null,questionReadAloud:true,nextQuestionInFlightRef:{current:null},primeRealtimeSpeech:()=>primes++,runNextQuestionAction:()=>{calls++;return gate.promise;}};
 componentFunctions('app/session/page.tsx',['handleNextQuestionAction'],g);
 const first=g.handleNextQuestionAction(),second=g.handleNextQuestionAction();assert.equal(calls,1);assert.equal(primes,1);gate.resolve();await Promise.all([first,second]);assert.equal(g.nextQuestionInFlightRef.current,null);
});
test('a question cannot be revealed under a different topic even before cancellation cleanup runs',async()=>{
 const f=fixture();await f.g.runNextQuestionAction();await tick();f.g.currentTopicRef.current='new-topic';
 const count=f.prompts.length;f.start();await tick();assert.equal(f.prompts.length,count);assert.equal(f.timings.length,0);
});
test('cancel aborts question HTTP work and releases the action so another session can generate immediately',async()=>{
 const f=fixture(),old=deferred();let signal;
 f.g.generateNextQuestionNow=async request=>{signal=request.signal;await old.promise;return{suggestion:{question:'前の応答',transition_phrase:''}};};
 const request=f.g.runNextQuestionAction();await tick();assert.equal(signal.aborted,false);
 await f.g.cancelActiveAiSpeechPlayback();assert.equal(signal.aborted,true);
 f.g.sessionRef.current={id:'next-session'};f.g.generateNextQuestionNow=async()=>({requestId:'q-next',suggestion:{question:'次の質問',transition_phrase:''}});
 await f.g.runNextQuestionAction();old.resolve();await request;await tick();
 assert.equal(f.g.questionPresentationRef.current.questionId,'q-next');assert.ok(!f.prompts.some(p=>p.body==='前の応答'));f.start();await tick();
});
test('finishing a cancelled generation cannot clear the promise belonging to a newer request',async()=>{
 const first=deferred(),second=deferred();let count=0;
 const g={session:{id:'s'},busyAction:null,questionReadAloud:false,nextQuestionInFlightRef:{current:null},runNextQuestionAction:()=>++count===1?first.promise:second.promise};
 componentFunctions('app/session/page.tsx',['handleNextQuestionAction'],g);
 const old=g.handleNextQuestionAction();g.nextQuestionInFlightRef.current=null;const current=g.handleNextQuestionAction();const owner=g.nextQuestionInFlightRef.current;
 first.resolve();await old;assert.equal(g.nextQuestionInFlightRef.current,owner);second.resolve();await current;assert.equal(g.nextQuestionInFlightRef.current,null);
});
test('a language switch during generation keeps the accepted language for final text, playback and retries',async()=>{
 const f=fixture(),pending=deferred();let language='en';const requests=[];
 f.g.getLanguage=()=>language;f.g.generateNextQuestionNow=async input=>{requests.push(input);await pending.promise;return{requestId:'english-question',language:input.language,suggestion:{question:'What matters to you about gardening?',transition_phrase:''}};};
 const run=f.g.runNextQuestionAction();await tick();assert.equal(requests[0].language,'en');const generation=f.g.questionGenerationRef.current;
 language='ja';assert.equal(f.g.questionGenerationRef.current,generation);pending.resolve();await run;await tick();
 assert.equal(f.spoken[0].language,'en');assert.equal(f.spoken[0].text,'What matters to you about gardening?');assert.equal(f.g.questionPresentationRef.current.prompt.contentLanguage,'en');
 f.start();await tick();assert.equal(f.prompts.at(-1).body,'What matters to you about gardening?');assert.equal(requests.length,1);
 f.g.generateNextQuestionNow=async input=>{requests.push(input);return{requestId:'japanese-question',language:input.language,suggestion:{question:'庭で過ごす時間をどう感じますか？',transition_phrase:''}};};
 await f.g.runNextQuestionAction();await tick();assert.equal(requests[1].language,'ja');assert.equal(f.spoken.at(-1).language,'ja');assert.equal(f.prompts.at(-1).body,'庭で過ごす時間をどう感じますか？');
});
test('speech logging reports the engine actually selected for the question language',async()=>{
 const f=fixture();f.g.getLanguage=()=> 'en';f.g.generateNextQuestionNow=async()=>({requestId:'q-en',language:'en',suggestion:{question:'What is important to you?',transition_phrase:''}});
 const logged=[];f.g.logAiSpeechPlayback=async input=>logged.push(input);await f.g.runNextQuestionAction();await tick();f.start();await tick();assert.equal(logged.length,1);assert.equal(logged[0].speechEngine,'kokoro');
});
