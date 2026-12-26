import test from 'node:test';
import assert from 'node:assert/strict';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {componentFunctions} from './test-helpers/component-functions.mjs';
const load=tsLoader(),{DisplayTiming}=load('lib/client/nonverbal/display-timing.ts');
const start={monoMs:100,epochMs:10000};
test('display timing is opt-in, session scoped, deduplicated and keeps zero distinct from unavailable',()=>{
 const d=new DisplayTiming();d.register('s','u','elder',10100);assert.equal(d.report().summary.registered,0);assert.equal(d.report().summary.p95Ms,null);
 d.start('s','A',start);d.register('other','foreign','elder',10100);d.register('s','u','elder',10100);d.register('s','u','elder',10000);d.presented('u',{monoMs:200,epochMs:10100},true);
 const r=d.report();assert.equal(r.summary.registered,1);assert.equal(r.summary.p95Ms,0);assert.equal(r.entries[0].status,'paint_opportunity');r.entries[0].latencyMs=99;assert.equal(d.report().summary.p95Ms,0);
 d.stop();d.register('s','late','elder',10300);assert.equal(d.report().summary.registered,1);
});
test('hidden rows, clock jumps, invalid clocks and future boundaries do not become numeric latency',()=>{
 const d=new DisplayTiming();d.start('s','C',start);
 for(const id of ['hidden','clock','invalid','future','pending','before'])d.register('s',id,'caregiver',id==='before'?9999:id==='future'?11000:10100);
 d.presented('hidden',{monoMs:300,epochMs:10200},false);d.presented('clock',{monoMs:300,epochMs:12000},true);d.presented('invalid',{monoMs:NaN,epochMs:10200},true);d.presented('future',{monoMs:300,epochMs:10200},true);d.presented('before',{monoMs:300,epochMs:10200},true);
 assert.deepEqual(d.report().entries.map(e=>e.status),['not_visible','clock_discontinuity','invalid_time','invalid_time','awaiting_display','invalid_time']);assert.ok(d.report().entries.every(e=>e.latencyMs===null));assert.equal(d.report().summary.p95Ms,null);assert.equal(d.report().summary.pending,1);
});
test('nearest-rank p95 uses only observed rows and reset never mixes A/C sessions',()=>{
 const d=new DisplayTiming();d.start('s','A',start);
 for(let i=1;i<=20;i++){d.register('s',String(i),'elder',10100);d.presented(String(i),{monoMs:200+i,epochMs:10100+i},true);}
 assert.equal(d.report().summary.p95Ms,19);assert.equal(d.report().summary.measured,20);d.start('new','C',{monoMs:500,epochMs:10400});assert.equal(d.report().summary.p95Ms,null);assert.equal(d.report().sessionId,'new');assert.equal(d.report().condition,'C');
});
test('buffer overflow stops collection and is explicitly reported',()=>{
 const d=new DisplayTiming();d.start('s','A',start);for(let i=0;i<=10000;i++)d.register('s',String(i),'elder',10100);assert.equal(d.report().overflow,true);assert.equal(d.report().active,false);assert.equal(d.report().summary.registered,10000);
});
test('real stereo save hook registers the VAD end boundary before the utterance is rendered',async()=>{
 const module=load('lib/client/nonverbal/display-timing.ts');module.displayTiming.start('s','C',start);
 const item={context:{sessionId:'s',topicId:'t',topicIndex:0},segment:{id:'client-id',speaker:'elder',startedAtMs:2000,speechEndedAtMs:2400},startedAt:new Date(10100).toISOString(),endedAt:new Date(10700).toISOString(),text:'private synthetic text'};
 const utterance={id:'saved-id',speaker:'elder',text:item.text};let rendered=false;
 const g={...module,sessionRef:{current:{id:'s'}},microphoneModeRef:{current:'stereo'},addUtterance:async()=>utterance,setUtterances(){rendered=true;assert.equal(module.displayTiming.report().entries[0].speechEndEpochMs,10500);},syncUtterancesRef:v=>v,limitUtteranceState:v=>v,compareUtterancesByTime:()=>0,markSessionUsed(){},fetchSessionDetail:async()=>({utterance_count:1}),setUtteranceTotal(){}};
 componentFunctions('app/session/page.tsx',['saveStereoUtterance'],g);await g.saveStereoUtterance(item);assert.equal(rendered,true);assert.ok(!JSON.stringify(module.displayTiming.report()).includes(item.text));module.displayTiming.stop();
});
test('display callback waits for two frames and cancels its pending measurement on unmount',()=>{
 const effects=[],frames=new Map(),calls=[],element={};let next=0;
 const mockReact={useState:v=>[v,()=>{}],useRef:()=>({current:element}),useEffect:fn=>effects.push(fn)};
 // This hook test controls React effects only; localization has its own tests.
 const {SpeechBubble}=tsLoader({'react':mockReact,'app/session/localized-ui.tsx':{useLocalizedUi:()=>node=>node}})('app/session/session-ui.tsx');
 const original={requestAnimationFrame:globalThis.requestAnimationFrame,cancelAnimationFrame:globalThis.cancelAnimationFrame};
 globalThis.requestAnimationFrame=fn=>{frames.set(++next,fn);return next;};globalThis.cancelAnimationFrame=id=>frames.delete(id);
 try{SpeechBubble({utterance:{id:'u',speaker:'elder',text:'Synthetic text',created_at:new Date(0).toISOString()},onPresented:(...args)=>calls.push(args)});const cleanup=effects.at(-1)();assert.equal(calls.length,0);let [id,frame]=[...frames][0];frames.delete(id);frame();assert.equal(calls.length,0);[id,frame]=[...frames][0];frames.delete(id);frame();assert.deepEqual(calls,[['u',element]]);cleanup();assert.equal(frames.size,0);
 const cleanupAgain=effects.at(-1)();cleanupAgain();assert.equal(frames.size,0);
 }finally{Object.assign(globalThis,original);}
});

test('display visibility rejects hidden tabs, CSS-hidden rows and ancestor scroll clipping',()=>{
 const {visibleInViewport}=load('lib/client/nonverbal/display-timing.ts');const original={window:globalThis.window,document:globalThis.document};
 const style={display:'block',visibility:'visible',opacity:'1',overflowX:'visible',overflowY:'visible'};
 const ancestor={parentElement:null,style:{...style,overflowY:'auto'},getBoundingClientRect:()=>({left:0,right:500,top:100,bottom:200})};
 const element={isConnected:true,parentElement:ancestor,style,getBoundingClientRect:()=>({left:0,right:100,top:250,bottom:275})};
 globalThis.window={innerWidth:500,innerHeight:500,getComputedStyle:node=>node.style};globalThis.document={visibilityState:'visible'};
 try{assert.equal(visibleInViewport(element),false);element.getBoundingClientRect=()=>({left:0,right:100,top:150,bottom:175});assert.equal(visibleInViewport(element),true);ancestor.style.visibility='hidden';assert.equal(visibleInViewport(element),false);ancestor.style.visibility='visible';globalThis.document.visibilityState='hidden';assert.equal(visibleInViewport(element),false);}
 finally{Object.assign(globalThis,original);}
});
