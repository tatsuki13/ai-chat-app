import assert from 'node:assert/strict';
import {test} from 'node:test';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {kokoroReady,ensureKokoro} from './system/launcher.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const wav=()=>{const value=Buffer.alloc(48);value.write('RIFF');value.write('WAVE',8);return value;};
const audioResponse=()=>new Response(wav(),{headers:{'Content-Type':'audio/wav','X-Speech-Engine':'kokoro'}});

test('English goes to the fixed local Kokoro endpoint with exact text, never to VOICEVOX or cloud',async()=>{
 const previous=globalThis.fetch,calls=[];
 globalThis.fetch=async(url,init)=>{calls.push({url,init});return audioResponse();};
 try{
  const {generateReadAloud}=tsLoader()('lib/server/speech/realtime-reader.ts');
  const text='What matters to you?\nWhat would you like your family to know?';
  const result=await generateReadAloud(text,undefined,'en');
  assert.equal(calls.length,1);assert.equal(calls[0].url,'http://127.0.0.1:8179/synthesize');
  assert.deepEqual(JSON.parse(calls[0].init.body),{text,language:'en'});
  assert.equal(calls[0].init.redirect,'error');assert.equal(calls[0].init.cache,'no-store');
  assert.deepEqual(result.audio,wav());
 }finally{globalThis.fetch=previous;}
});
for(const mode of ['offline','busy','error','wrong-engine','invalid-audio'])test(`Kokoro ${mode} fails without a fallback service`,async()=>{
 const previous=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;if(mode==='offline')throw new TypeError('offline');if(mode==='busy'||mode==='error')return new Response(null,{status:mode==='busy'?503:502});if(mode==='wrong-engine')return new Response(wav(),{headers:{'Content-Type':'audio/wav','X-Speech-Engine':'voicevox'}});return new Response('broken',{headers:{'Content-Type':'audio/wav','X-Speech-Engine':'kokoro'}});};
 try{
  const {generateReadAloud}=tsLoader()('lib/server/speech/realtime-reader.ts');
  const code={offline:'kokoro_unavailable',busy:'kokoro_busy',error:'kokoro_synthesis_failed','wrong-engine':'invalid_audio','invalid-audio':'invalid_audio'}[mode];
  await assert.rejects(generateReadAloud('What matters to you?',undefined,'en'),e=>e.code===code);
  assert.equal(calls,1);
 }finally{globalThis.fetch=previous;}
});
test('English cancellation and deadline abort the local synthesis request',async()=>{
 const previous={fetch:globalThis.fetch,setTimeout:globalThis.setTimeout};let expire,signal;
 globalThis.fetch=async(_,init)=>{signal=init.signal;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true}));};
 globalThis.setTimeout=(fn,ms)=>{assert.equal(ms,35000);expire=fn;return previous.setTimeout(()=>{},35000);};
 try{
  const {generateReadAloud}=tsLoader()('lib/server/speech/realtime-reader.ts');
  const controller=new AbortController(),run=generateReadAloud('Hello.',controller.signal,'en');controller.abort();
  await assert.rejects(run,e=>e.code==='cancelled');assert.ok(signal.aborted);
  const timed=generateReadAloud('Hello.',undefined,'en');expire();await assert.rejects(timed,e=>e.code==='speech_timeout');
 }finally{Object.assign(globalThis,previous);}
});
test('English API preserves session/playback ownership and refuses invalid language or stale sessions',async()=>{
 let active=true,ended=false,cancelAfter=false,reads=0;const calls=[];
 const {POST}=tsLoader({
  'lib/prisma.ts':{prisma:{session:{findUnique:async()=>({endedAt:ended?new Date():null})}}},
  'lib/ai/speech-state.ts':{getAiSpeechState:async()=>({active:active&&!(cancelAfter&&++reads>1),playbackId:'p'})},
  'lib/server/speech/realtime-reader.ts':{ReadAloudError:class extends Error{},generateReadAloud:async(...args)=>{calls.push(args);return{audio:wav(),generationMs:1};}},
 })('app/api/ai/read-aloud/route.ts');
 const request=(language='en',playbackId='p')=>new Request('http://localhost/api/ai/read-aloud',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:'s',questionId:'q',playbackId,language,text:'What matters to you?'})});
 const response=await POST(request());assert.equal(response.status,200);assert.equal(response.headers.get('X-Speech-Engine'),'kokoro');assert.equal(response.headers.get('Cache-Control'),'no-store');assert.equal(calls[0][2],'en');
 assert.equal((await POST(request('fr'))).status,400);assert.equal((await POST(request('en','stale'))).status,409);assert.equal(calls.length,1);
 ended=true;assert.equal((await POST(request())).status,409);ended=false;
 active=false;assert.equal((await POST(request())).status,409);active=true;
 cancelAfter=true;reads=0;assert.equal((await POST(request())).status,409);
});

async function withPlayer(run){
 const previous={fetch:globalThis.fetch,Audio:globalThis.Audio,window:globalThis.window};
 const calls=[],starts=[],media=[];
 class Output extends EventTarget{
  src='';active=false;
  constructor(){super();media.push(this);}
  play(){this.active=true;return Promise.resolve();}
  pause(){this.active=false;}
  removeAttribute(){this.src='';}load(){}
 }
 globalThis.window={get speechSynthesis(){assert.fail('Kokoro must not depend on OS speech');}};
 globalThis.Audio=Output;
 globalThis.fetch=async(url,init)=>{calls.push(JSON.parse(init.body));return audioResponse();};
 const {RealtimeSpeechPlayer}=tsLoader()('lib/client/realtime-speech.ts'),player=new RealtimeSpeechPlayer();
 const input={sessionId:'s',playbackId:'p',questionId:'q',language:'en',text:'What matters to you?',onStart:at=>starts.push(at)};
 try{await run({player,input,calls,starts,media});}finally{await player.close();for(const[k,v]of Object.entries(previous)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}}
}
test('English audio uses playing for text reveal and works without installed browser voices',async()=>{
 await withPlayer(async({player,input,calls,starts,media})=>{
  player.prime('en');const run=player.play(input);await tick();
  assert.equal(calls.length,1);assert.deepEqual(calls[0],{sessionId:'s',playbackId:'p',questionId:'q',language:'en',text:input.text});
  assert.equal(starts.length,0);media[0].dispatchEvent(new Event('playing'));assert.equal(starts.length,1);
  media[0].dispatchEvent(new Event('ended'));assert.equal((await run).status,'completed');
 });
});
test('English cancellation ignores late starts; retries preserve the final question without regeneration',async()=>{
 await withPlayer(async({player,input,calls,starts,media})=>{
  const first=player.play(input);await tick();player.cancel();assert.equal((await first).status,'cancelled');
  media[0].dispatchEvent(new Event('playing'));assert.equal(starts.length,0);
  const second=player.play(input);await tick();assert.deepEqual(calls[1],calls[0]);
  media[0].dispatchEvent(new Event('playing'));media[0].dispatchEvent(new Event('ended'));assert.equal((await second).status,'completed');
 });
});
test('English output refuses an unexpected engine and a missing worker; it never silently switches voices',async()=>{
 await withPlayer(async({player,input,starts})=>{
  globalThis.fetch=async()=>new Response(wav(),{headers:{'Content-Type':'audio/wav','X-Speech-Engine':'voicevox'}});
  assert.equal((await player.play(input)).status,'failed');assert.equal(starts.length,0);
  globalThis.fetch=async()=>Response.json({error:'Kokoro unavailable',error_code:'kokoro_unavailable'},{status:503});
  assert.equal((await player.play(input)).errorCode,'kokoro_unavailable');assert.equal(starts.length,0);
 });
});
test('launcher checks worker identity and offline CPU voice settings before reuse',async()=>{
 const previous=globalThis.fetch;
 const health={status:'ok',engine:'kokoro',voice:'af_heart',speed:1,device:'cpu',offline:true};
 try{
  for(const override of [{},{engine:'other'},{offline:false},{voice:'other'},{device:'cuda'}]){
   globalThis.fetch=async()=>Response.json({...health,...override});
   assert.equal(await kokoroReady('http://127.0.0.1:8179',new AbortController().signal),Object.keys(override).length===0);
  }
 }finally{globalThis.fetch=previous;}
});
test('a missing optional Kokoro installation does not stop the Japanese app or start downloads',async()=>{
 const log=[],controller=new AbortController();let started=false;
 const config={root:'/does-not-exist',startupTimeoutMs:1};
 await ensureKokoro(config,{config,controller,log:value=>log.push(value),start:()=>{started=true;}},{open:async()=>false});
 assert.equal(started,false);assert.equal(controller.signal.aborted,false);assert.ok(log[0].includes('文字表示'));
});
