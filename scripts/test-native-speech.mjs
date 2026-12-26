import assert from 'node:assert/strict';
import {test} from 'node:test';
import {tsLoader} from './test-helpers/load-ts.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const local={lang:'en-US',name:'Installed English',localService:true,default:false};
async function fixture(run,{voices=[local]}={}) {
 const previous={window:globalThis.window,SpeechSynthesisUtterance:globalThis.SpeechSynthesisUtterance,fetch:globalThis.fetch,Audio:globalThis.Audio};
 const calls=[],synthesis=new EventTarget();let cancelled=0;
 synthesis.getVoices=()=>voices;synthesis.speak=value=>calls.push(value);synthesis.cancel=()=>cancelled++;
 globalThis.window={speechSynthesis:synthesis};globalThis.SpeechSynthesisUtterance=class{constructor(text){this.text=text;}};
 globalThis.fetch=()=>assert.fail('native English must not call a speech API');globalThis.Audio=class{constructor(){assert.fail('native English must not create Japanese output');}};
 const {RealtimeSpeechPlayer}=tsLoader()('lib/client/realtime-speech.ts');const player=new RealtimeSpeechPlayer();
 try{await run({player,calls,synthesis,setVoices:value=>voices=value,cancelled:()=>cancelled});}
 finally{await player.close();for(const[key,value]of Object.entries(previous)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
}
const input={sessionId:'s',questionId:'q',playbackId:'p',text:'What matters to you?',language:'en',onStart(){}};
test('English uses installed local voice and the exact final text; only start reveals the question',async()=>{
 await fixture(async({player,calls})=>{
  const starts=[],stages=[];player.prime('en');const run=player.play({...input,onStart:at=>starts.push(at),onTiming:stage=>stages.push(stage)});
  await tick();assert.equal(calls.length,1);assert.equal(calls[0].voice,local);assert.equal(calls[0].lang,'en-US');assert.equal(calls[0].text,input.text);assert.equal(starts.length,0);
  calls[0].onstart();calls[0].onstart();assert.equal(starts.length,1);assert.deepEqual(stages,['playback_requested','speech_start']);calls[0].onend();assert.equal((await run).status,'completed');
 });
});
test('asynchronously installed voice list starts on voiceschanged without a fixed playback delay',async()=>{
 await fixture(async({player,calls,setVoices,synthesis})=>{
  const run=player.play(input);assert.equal(calls.length,0);setVoices([local]);synthesis.dispatchEvent(new Event('voiceschanged'));assert.equal(calls.length,1);calls[0].onstart();calls[0].onend();assert.equal((await run).status,'completed');
 },{voices:[]});
});
test('remote English voices and local Japanese voices are never selected as fallback',async()=>{
 await fixture(async({player,calls})=>{
  const original=globalThis.setTimeout;let expire;
  globalThis.setTimeout=(callback,ms)=>{if(ms===2000){expire=callback;return original(()=>{},60000);}return original(callback,ms);};
  try{const run=player.play(input);assert.equal(calls.length,0);expire();const result=await run;assert.equal(result.errorCode,'unsupported_speech_language');assert.match(result.errorMessage,/installed English voice/);}
  finally{globalThis.setTimeout=original;}
 },{voices:[{...local,localService:false},{...local,lang:'ja-JP'}]});
});
for(const error of ['not-allowed','synthesis-failed'])test(`native failure ${error} remains recoverable`,async()=>{
 await fixture(async({player,calls})=>{
  const run=player.play(input);calls[0].onerror({error});const result=await run;assert.equal(result.status,'failed');assert.equal(result.errorCode,error==='not-allowed'?'autoplay_blocked':'native_speech_failed');assert.equal(result.startedAt,null);
  const retry=player.play(input);calls[1].onstart();calls[1].onend();assert.equal((await retry).status,'completed');
 });
});
test('cancel invalidates late starts and stops only owned speech',async()=>{
 await fixture(async({player,calls,cancelled})=>{
  let starts=0;const run=player.play({...input,onStart:()=>starts++});const late=calls[0].onstart;player.cancel();assert.equal((await run).status,'cancelled');late();assert.equal(starts,0);assert.equal(cancelled(),1);player.cancel();assert.equal(cancelled(),1);
 });
});
test('a second English request cancels the first and retains the new final text',async()=>{
 await fixture(async({player,calls})=>{
  let oldStarts=0;const old=player.play({...input,onStart:()=>oldStarts++});const late=calls[0].onstart;
  const current=player.play({...input,questionId:'q2',text:'Who would you like to consult?'});assert.equal((await old).status,'cancelled');late();assert.equal(oldStarts,0);assert.equal(calls[1].text,'Who would you like to consult?');calls[1].onstart();calls[1].onend();assert.equal((await current).status,'completed');
 });
});
