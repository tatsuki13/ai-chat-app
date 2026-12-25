import test from "node:test";
import assert from "node:assert/strict";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const {evaluateNodEvents}=tsLoader()("lib/nonverbal/nod-evaluation.ts");
const event=(t,id,extra={})=>({id,runId:"run",role:"elder",tStartMs:t,countUnit:"cycle",...extra});
const evaluate=(d,r,options={})=>evaluateNodEvents(d,r,{countUnit:"cycle",...options});
test("start matching includes the tolerance boundary and counts unmatched labels",()=>{
  const out=evaluate([event(1300,"d1"),event(2301,"d2")],[event(1000,"r1"),event(2000,"r2")]);
  assert.equal(out.metrics.truePositives,1);assert.equal(out.metrics.falsePositives,1);assert.equal(out.metrics.falseNegatives,1);assert.equal(out.metrics.precision,.5);assert.equal(out.metrics.recall,.5);assert.equal(out.metrics.f1,.5);
  assert.equal(out.byRunRole[0].matches[0].startErrorMs,300);assert.equal(out.metrics.meanAbsoluteStartErrorMs,300);
});
test("one detected event cannot match two references and roles/runs never cross",()=>{
  const out=evaluate([event(1000,"d1"),event(2000,"d2",{role:"caregiver"}),event(3000,"d3",{runId:"other"})],[event(990,"r1"),event(1010,"r2"),event(2000,"r3"),event(3000,"r4")]);
  assert.equal(out.metrics.truePositives,1);assert.equal(out.metrics.falsePositives,2);assert.equal(out.metrics.falseNegatives,3);
});
test("matching prioritizes cardinality over a tempting nearest-first assignment",()=>{
  const out=evaluate([event(150,"d1"),event(350,"d2")],[event(0,"r1"),event(200,"r2")],{toleranceMs:200});
  assert.equal(out.metrics.truePositives,2);assert.deepEqual(out.byRunRole[0].matches.map(m=>[m.detectedId,m.referenceId]),[["d1","r1"],["d2","r2"]]);
});
test("equal-cardinality matching minimizes total timing error",()=>{
  const out=evaluate([event(950,"d1"),event(1060,"d2"),event(1120,"d3")],[event(1000,"r1"),event(1100,"r2")]);
  assert.equal(out.metrics.truePositives,2);assert.equal(out.metrics.meanAbsoluteStartErrorMs,35);assert.equal(out.metrics.meanStartErrorMs,-15);
});
test("empty denominators are explicit and empty timing measurements stay unavailable",()=>{
  const empty=evaluate([],[]);assert.equal(empty.metrics.precision,null);assert.equal(empty.metrics.recall,null);assert.equal(empty.metrics.f1,null);assert.equal(empty.metrics.meanAbsoluteStartErrorMs,null);
  const missed=evaluate([],[event(1000,"r")]);assert.equal(missed.metrics.recall,0);assert.equal(missed.metrics.f1,0);assert.equal(missed.metrics.precision,null);
  assert.equal(empty.observationCoverage,null);assert.equal(empty.roleSwapCount,null);
});
test("cycle/bout mismatches, duplicates and invalid timestamps are rejected",()=>{
  assert.throws(()=>evaluate([event(0,"a",{countUnit:"bout"})],[]),/cannot be mixed/);
  assert.throws(()=>evaluate([event(0,"a"),event(1,"a")],[]),/Duplicate/);
  for(const data of [[event(NaN,"a")],[event(-1,"a")],[event(2,"a",{tEndMs:1})],[event(0,"a",{role:"unknown"})]]) assert.throws(()=>evaluate(data,[]));
  assert.throws(()=>evaluate([],[],{toleranceMs:-1}));assert.throws(()=>evaluateNodEvents([],[],{}));
});
test("aggregate metrics use total counts rather than averages across runs",()=>{
  const out=evaluate([event(0,"d1"),event(10000,"d2")],[event(0,"r1"),event(10000,"r2"),event(20000,"r3"),event(0,"r4",{runId:"second"})]);
  assert.equal(out.metrics.truePositives,2);assert.equal(out.metrics.recall,.5);assert.equal(out.metrics.precision,1);assert.equal(out.metrics.f1,2/3);
});
test("sorted matching agrees with an independent exhaustive matcher on small cases",()=>{
  const oracle=(d,r,tol)=>{let best={count:-1,error:Infinity};function visit(i,used,count,error){if(i===d.length){if(count>best.count||count===best.count&&error<best.error)best={count,error};return;}visit(i+1,used,count,error);for(let j=0;j<r.length;j++)if(!(used&(1<<j))&&Math.abs(d[i]-r[j])<=tol)visit(i+1,used|(1<<j),count+1,error+Math.abs(d[i]-r[j]));}visit(0,0,0,0);return best;};
  let seed=71;const random=()=>{seed=(seed*1664525+1013904223)>>>0;return seed;};
  for(let attempt=0;attempt<150;attempt++){
    const d=Array.from({length:random()%5},()=>random()%1000),r=Array.from({length:random()%5},()=>random()%1000),tol=random()%301;
    const expected=oracle(d,r,tol),out=evaluate(d.map((t,i)=>event(t,`d${i}`)),r.map((t,i)=>event(t,`r${i}`)),{toleranceMs:tol});
    assert.equal(out.metrics.truePositives,expected.count);const error=out.byRunRole.flatMap(g=>g.matches).reduce((sum,m)=>sum+m.absoluteErrorMs,0);assert.equal(error,expected.error);
  }
});
