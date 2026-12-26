import test from 'node:test';
import assert from 'node:assert/strict';
import {tsLoader} from './test-helpers/load-ts.mjs';
const {ScreenPresentationRecorder}=tsLoader()('lib/client/nonverbal/screen-presentations.ts');
function fixture(){const events=[],pending=new Set();let time=123;const recorder=new ScreenPresentationRecorder(e=>events.push(e),cb=>{pending.add(cb);return()=>pending.delete(cb);},()=>time);return {events,recorder,frame(){time+=100;const callbacks=[...pending];pending.clear();callbacks.forEach(cb=>cb());}};}
const state={sessionId:'s',active:true,topicId:'t1',topicIndex:0,openingQuestion:'Opening?',prompt:{tone:'switch',body:'Opening?'}};
test('opening question displayed with its theme is captured without storing its text',()=>{const f=fixture();f.recorder.update(state);assert.equal(f.events.length,0);f.frame();assert.deepEqual(f.events.map(e=>e.event.eventType),['theme_display','question_display']);assert.equal(f.events[0].capturedAt,f.events[1].capturedAt);assert.ok(!JSON.stringify(f.events).includes('Opening?'));f.recorder.update(structuredClone(state));f.frame();assert.equal(f.events.length,2);});
test('cancelled animation frame does not commit a theme or lose the next rendered presentation',()=>{const f=fixture();const cleanup=f.recorder.update(state);cleanup();f.frame();assert.equal(f.events.length,0);f.recorder.update(state);f.frame();assert.equal(f.events.length,2);});
test('rapid topic changes only record the state that reaches its display frame',()=>{const f=fixture();f.recorder.update(state);f.recorder.update({...state,topicId:'t2',topicIndex:1});f.frame();assert.equal(f.events.length,2);assert.ok(f.events.every(e=>e.event.topicId==='t2'));f.recorder.update(state);f.frame();assert.equal(f.events.length,4);});
test('status and arbitrary switch text are not questions; a generated or redisplayed question is',()=>{const f=fixture();f.recorder.update({...state,prompt:{tone:'status',body:'Waiting'}});f.frame();assert.equal(f.events.length,1);f.recorder.update({...state,prompt:{tone:'switch',body:'Change topic'}});f.frame();assert.equal(f.events.length,1);f.recorder.update({...state,prompt:{tone:'question',body:'Generated?'}});f.frame();assert.equal(f.events.length,2);f.recorder.update({...state,prompt:{tone:'error',body:'Error'}});f.frame();f.recorder.update({...state,prompt:{tone:'question',body:'Generated?'}});f.frame();assert.equal(f.events.length,3);});
test('inactive or changed sessions cancel pending records and never publish to the old session',()=>{const f=fixture();f.recorder.update(state);f.recorder.update({...state,active:false});f.frame();assert.equal(f.events.length,0);f.recorder.update({...state,sessionId:'new'});f.frame();assert.ok(f.events.every(e=>e.sessionId==='new'));f.recorder.update({...state,active:false});f.recorder.update(state);f.frame();assert.equal(f.events.length,4);});
test('question IDs distinguish identical generated texts, while retrying the same question does not duplicate display records',()=>{
 const f=fixture();const initial={...state,prompt:{tone:'status',body:'読み上げを準備しています'}};
 f.recorder.update(initial);f.frame();assert.equal(f.events.filter(e=>e.event.eventType==='question_display').length,0);
 const visible={...state,prompt:{tone:'question',body:'同じ確定文',questionId:'q-1'}};
 f.recorder.update(visible);f.frame();f.recorder.update(visible);f.frame();
 assert.equal(f.events.filter(e=>e.event.eventType==='question_display').length,1);assert.equal(f.events.at(-1).event.questionId,'q-1');assert.equal(f.events.at(-1).event.promptEventId,null);
 f.recorder.update({...visible,prompt:{...visible.prompt,questionId:'q-2'}});f.frame();
 assert.equal(f.events.filter(e=>e.event.eventType==='question_display').length,2);assert.equal(f.events.at(-1).event.questionId,'q-2');assert.equal(f.events.at(-1).event.promptEventId,null);assert.ok(!JSON.stringify(f.events).includes('同じ確定文'));
});
