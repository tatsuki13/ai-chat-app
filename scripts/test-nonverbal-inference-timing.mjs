import test from 'node:test';
import assert from 'node:assert/strict';
import {tsLoader} from './test-helpers/load-ts.mjs';
const load=tsLoader(),{InferenceTiming}=load('lib/nonverbal/inference-timing.ts'),{metrics}=load('lib/nonverbal/storage-protocol.ts');
const base={width:1280,height:720,captureFps:30,observedCaptureHz:30,analysisHz:10,inferenceP50:20,inferenceP95:30,dropped:0,processed:0,elapsedMs:2000};
function summary(values){const timing=new InferenceTiming();for(const ms of values)timing.add(ms);return timing.summary();}
test('full camera window retains early slow frames after more than 600 later frames',()=>{
 const s=summary([...Array(1000).fill(100.4),...Array(19000).fill(10.2)]);
 assert.equal(s.sampleCount,20000);assert.equal(s.p50UpperMs,11);assert.equal(s.p95UpperMs,11);
 const s2=summary([...Array(1001).fill(100.4),...Array(18999).fill(10.2)]);
 assert.equal(s2.p95UpperMs,101);assert.equal(s2.maxMs,100.4);
});
test('quantile is a nearest-rank upper bound with error below 1ms across a long deterministic trace',()=>{
 const values=Array.from({length:20000},(_,i)=>((i*7919)%500001)/100),s=summary(values),sorted=values.sort((a,b)=>a-b);
 for(const [p,key] of [[.5,'p50UpperMs'],[.95,'p95UpperMs']]){const exact=sorted[Math.ceil(sorted.length*p)-1];assert.ok(s[key]>=exact);assert.ok(s[key]-exact<1);}
 assert.equal(s.minMs,sorted[0]);assert.equal(s.maxMs,sorted.at(-1));
});
test('overflow is counted and never converted into a falsely small quantile; invalid observations remain separate',()=>{
 const s=summary([0,5000,5000.1,6000,NaN,-1,Infinity,1e13]);
 assert.equal(s.sampleCount,4);assert.equal(s.invalidCount,4);assert.equal(s.overflowCount,2);assert.equal(s.p50UpperMs,5000);assert.equal(s.p95UpperMs,null);assert.equal(s.maxMs,6000);
 const empty=summary([]);assert.equal(empty.minMs,null);assert.equal(empty.p50UpperMs,null);assert.equal(summary([NaN]).p95UpperMs,null);
 const timing=new InferenceTiming();timing.add(.1);const first=timing.summary();first.sampleCount=100;assert.equal(timing.summary().sampleCount,1);assert.equal(new InferenceTiming().summary().sampleCount,0);
});
test('metrics keep old saved records compatible and validate the new scoped aggregate',()=>{
 assert.deepEqual(metrics(base),base);
 const inferenceDistribution=summary([.1,2,5001,NaN]);const full={...base,processed:4,inferenceDistribution};assert.deepEqual(metrics(full),full);
 for(const patch of [{method:'unknown'},{sampleCount:4},{invalidCount:-1},{overflowCount:5},{maxTrackedMs:100},{minMs:null},{p50UpperMs:null},{p95UpperMs:5000},{p50UpperMs:2.5},{image:'forbidden'}])assert.throws(()=>metrics({...full,inferenceDistribution:{...inferenceDistribution,...patch}}));
 assert.throws(()=>metrics({...full,inferenceDistribution:null}));
});
