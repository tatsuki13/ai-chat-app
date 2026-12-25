import type { Role } from "./types";
import { percentile } from "./clock";
export type CountUnit = "cycle" | "bout";
export type EvaluationEvent = { id: string; runId: string; role: Role; tStartMs: number; tEndMs?: number; countUnit?: CountUnit };
export type NodMatch = { runId: string; role: Role; detectedId: string; referenceId: string; detectedStartMs: number; referenceStartMs: number; startErrorMs: number; absoluteErrorMs: number };
export type DetectionMetrics = { truePositives: number; falsePositives: number; falseNegatives: number; precision: number|null; recall: number|null; f1: number|null; meanStartErrorMs: number|null; meanAbsoluteStartErrorMs: number|null; p50AbsoluteStartErrorMs: number|null; p95AbsoluteStartErrorMs: number|null };
const key = (event: EvaluationEvent) => JSON.stringify([event.runId,event.role]);
const order = (a: EvaluationEvent,b: EvaluationEvent) => a.tStartMs-b.tStartMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
function validate(events: readonly EvaluationEvent[],unit: CountUnit) {
  if(!Array.isArray(events)) throw new Error("events must be an array");
  const seen=new Set<string>();
  for(const event of events) {
    if(!event || typeof event.id!=="string" || !event.id.trim() || typeof event.runId!=="string" || !event.runId.trim() || !["elder","caregiver"].includes(event.role) || !Number.isFinite(event.tStartMs) || event.tStartMs<0 || event.tEndMs!==undefined && (!Number.isFinite(event.tEndMs) || event.tEndMs<event.tStartMs)) throw new Error("Invalid evaluation event");
    if(event.countUnit!==undefined && event.countUnit!==unit) throw new Error("Cycle and bout labels cannot be mixed");
    const id=JSON.stringify([event.runId,event.role,event.id]); if(seen.has(id)) throw new Error("Duplicate evaluation event"); seen.add(id);
  }
}
function metrics(matches: NodMatch[],predicted: number,reference: number): DetectionMetrics {
  const tp=matches.length, fp=predicted-tp, fn=reference-tp, abs=matches.map(m=>m.absoluteErrorMs);
  return { truePositives:tp,falsePositives:fp,falseNegatives:fn,precision:predicted ? tp/predicted : null,recall:reference ? tp/reference : null,
    f1:2*tp+fp+fn ? 2*tp/(2*tp+fp+fn) : null,
    meanStartErrorMs:tp ? matches.reduce((sum,m)=>sum+m.startErrorMs,0)/tp : null,
    meanAbsoluteStartErrorMs:tp ? abs.reduce((sum,x)=>sum+x,0)/tp : null,
    p50AbsoluteStartErrorMs:percentile(abs,.5),p95AbsoluteStartErrorMs:percentile(abs,.95) };
}
// Sorted interval eligibility admits a noncrossing optimum. Maximize match
// count first, then minimize total absolute start error. Do not reuse events.
function matchGroup(detected: EvaluationEvent[],reference: EvaluationEvent[],tolerance: number): NodMatch[] {
  if (!detected.length || !reference.length) return [];
  const d=[...detected].sort(order), r=[...reference].sort(order), width=d.length+1;
  const cells=(r.length+1)*width;
  if(cells>25_000_000) throw new Error("Too many events in one run/role; split the evaluation inputs");
  const trace=new Uint8Array(cells);
  let counts=new Int32Array(width),errors=new Float64Array(width);
  for(let j=1;j<width;j++) trace[j]=2;
  for(let i=1;i<=r.length;i++) {
    const nextCounts=new Int32Array(width),nextErrors=new Float64Array(width); trace[i*width]=1;
    for(let j=1;j<width;j++) {
      let count=counts[j],error=errors[j],choice=1;
      if(nextCounts[j-1]>count || nextCounts[j-1]===count && nextErrors[j-1]<error) { count=nextCounts[j-1];error=nextErrors[j-1];choice=2; }
      const delta=Math.abs(d[j-1].tStartMs-r[i-1].tStartMs);
      if(delta<=tolerance) {
        const matchedCount=counts[j-1]+1,matchedError=errors[j-1]+delta;
        if(matchedCount>count || matchedCount===count && matchedError<=error) { count=matchedCount;error=matchedError;choice=3; }
      }
      nextCounts[j]=count;nextErrors[j]=error;trace[i*width+j]=choice;
    }
    counts=nextCounts;errors=nextErrors;
  }
  const result:NodMatch[]=[];
  let i=r.length,j=d.length;
  while(i>0 || j>0) {
    const choice=trace[i*width+j];
    if(choice===3) {
      const p=d[j-1],ref=r[i-1],error=p.tStartMs-ref.tStartMs;
      result.push({runId:p.runId,role:p.role,detectedId:p.id,referenceId:ref.id,detectedStartMs:p.tStartMs,referenceStartMs:ref.tStartMs,startErrorMs:error,absoluteErrorMs:Math.abs(error)});i--;j--;
    } else if(choice===1) i--; else if(choice===2) j--; else throw new Error("Evaluation trace is incomplete");
  }
  return result.reverse();
}
export function evaluateNodEvents(detected: readonly EvaluationEvent[],reference: readonly EvaluationEvent[],options: { countUnit: CountUnit; toleranceMs?: number }) {
  if(!options || !["cycle","bout"].includes(options.countUnit)) throw new Error("Declare the annotation count unit");
  const tolerance=options.toleranceMs??300;
  if(!Number.isFinite(tolerance) || tolerance<0) throw new Error("Invalid matching tolerance");
  validate(detected,options.countUnit);validate(reference,options.countUnit);
  const groups=new Map<string,{runId:string;role:Role;detected:EvaluationEvent[];reference:EvaluationEvent[]}>();
  for(const [kind,events] of [["detected",detected],["reference",reference]] as const) for(const event of events) {
    const id=key(event); if(!groups.has(id)) groups.set(id,{runId:event.runId,role:event.role,detected:[],reference:[]});groups.get(id)![kind].push(event);
  }
  const byRunRole=[...groups.values()].sort((a,b)=>(a.runId<b.runId?-1:a.runId>b.runId?1:0) || (a.role===b.role?0:a.role==="elder"?-1:1)).map(group=>{
    const matches=matchGroup(group.detected,group.reference,tolerance);
    const matchedD=new Set(matches.map(m=>m.detectedId)),matchedR=new Set(matches.map(m=>m.referenceId));
    return {runId:group.runId,role:group.role,metrics:metrics(matches,group.detected.length,group.reference.length),matches,
      unmatchedDetectedIds:group.detected.filter(e=>!matchedD.has(e.id)).map(e=>e.id),unmatchedReferenceIds:group.reference.filter(e=>!matchedR.has(e.id)).map(e=>e.id)};
  });
  const matches=byRunRole.flatMap(group=>group.matches);
  return { evaluationVersion:"nod-start-match-0.1.0",countUnit:options.countUnit,toleranceMs:tolerance,
    matchingPolicy:"maximum-cardinality-then-minimum-absolute-start-error",metrics:metrics(matches,detected.length,reference.length),byRunRole,
    observationCoverage:null,roleSwapCount:null,
    limitations:["Observation coverage requires observation intervals and is not inferred from event matches.","Role swaps require separate human role annotations.","Pair-level tuning/evaluation separation must be verified from the dataset manifest."] };
}
