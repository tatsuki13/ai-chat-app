import type { Role } from "./types";
import type { CountUnit } from "./nod-evaluation";
import { assertInterval,normalizeIntervals,intersectIntervals,subtractIntervals,intervalDurationMs,containsTime,coversInterval,type TimeInterval } from "./intervals";
export type AnalysisUtterance = { id:string; speaker:Role|"unknown"; kind:"substantive"|"backchannel"|"unknown"; startMs:number|null; endMs:number|null; timingQuality:"captured"|"annotated"|"estimated"|"unknown" };
export type ObservationInterval = TimeInterval & { runId:string;role:Role;usable:boolean;reason?:string|null };
export type AnalysisNod = { id:string;runId:string;role:Role;tStartMs:number;tEndMs:number;countUnit:CountUnit };
export type TopicInterval = TimeInterval & { id:string;topicId:string;topicIndex:number };
export type ListeningInput = { window:TimeInterval;utterances:readonly AnalysisUtterance[];observations:readonly ObservationInterval[];nods:readonly AnalysisNod[];audioUnavailable:readonly TimeInterval[];topics?:readonly TopicInterval[];countUnit:CountUnit;minimumCoveragePercent?:number };
const roles:Role[]=["elder","caregiver"];
const validRole=(value:unknown)=>roles.includes(value as Role);
function text(value:unknown):value is string{return typeof value==="string"&&Boolean(value.trim());}
function uniqueIds(items:readonly {id:string}[],kind:string) {const ids=new Set<string>();for(const item of items){if(!text(item.id)||ids.has(item.id))throw new Error(`Invalid or duplicate ${kind} ID`);ids.add(item.id);}}
function boundedSpeech(u:AnalysisUtterance):u is AnalysisUtterance & TimeInterval {
  return typeof u.startMs==="number"&&Number.isFinite(u.startMs)&&u.startMs>=0&&typeof u.endMs==="number"&&Number.isFinite(u.endMs)&&u.endMs>u.startMs&&u.endMs<=Number.MAX_SAFE_INTEGER;
}
function trustedSpeech(u:AnalysisUtterance):boolean {return boundedSpeech(u)&&(u.timingQuality==="captured"||u.timingQuality==="annotated");}
function validate(input:ListeningInput) {
  assertInterval(input.window);
  if(!["cycle","bout"].includes(input.countUnit))throw new Error("Declare the nod count unit");
  const min=input.minimumCoveragePercent??80;if(!Number.isFinite(min)||min<0||min>100)throw new Error("Invalid coverage threshold");
  uniqueIds(input.utterances,"utterance");uniqueIds(input.nods,"nod");uniqueIds(input.topics??[],"topic interval");
  for(const u of input.utterances)if(!["elder","caregiver","unknown"].includes(u.speaker)||!["substantive","backchannel","unknown"].includes(u.kind)||!["captured","annotated","estimated","unknown"].includes(u.timingQuality))throw new Error("Invalid utterance annotation");
  for(const o of input.observations){assertInterval(o);if(!validRole(o.role)||!text(o.runId)||typeof o.usable!=="boolean")throw new Error("Invalid observation interval");}
  for(const event of input.nods){assertInterval({startMs:event.tStartMs,endMs:event.tEndMs});if(event.tEndMs<=event.tStartMs||!validRole(event.role)||!text(event.runId)||event.countUnit!==input.countUnit)throw new Error("Invalid nod or mixed count unit");}
  normalizeIntervals(input.audioUnavailable);
  const topics=[...(input.topics??[])].sort((a,b)=>a.startMs-b.startMs);
  for(let i=0;i<topics.length;i++){const t=topics[i];assertInterval(t);if(!text(t.topicId)||!Number.isInteger(t.topicIndex)||t.topicIndex<0)throw new Error("Invalid topic interval");if(i&&t.startMs<topics[i-1].endMs)throw new Error("Topic intervals overlap");}
}
function observationRuns(input:ListeningInput,role:Role,scope:TimeInterval[]) {
  const grouped=new Map<string,{valid:TimeInterval[];invalid:TimeInterval[]}>();
  for(const item of input.observations)if(item.role===role){if(!grouped.has(item.runId))grouped.set(item.runId,{valid:[],invalid:[]});grouped.get(item.runId)![item.usable?"valid":"invalid"].push(item);}
  const runs=new Map<string,TimeInterval[]>();
  for(const [id,items]of grouped)runs.set(id,subtractIntervals(items.valid,items.invalid));
  const entries=[...runs.entries()],overlaps:string[]=[];
  for(let i=0;i<entries.length;i++)for(let j=i+1;j<entries.length;j++)if(intervalDurationMs(intersectIntervals(intersectIntervals(entries[i][1],entries[j][1]),scope))>0)overlaps.push(`${entries[i][0]} / ${entries[j][0]}`);
  return {runs,valid:intersectIntervals(entries.flatMap(([,values])=>values),scope),overlaps};
}
function summarizeRole(input:ListeningInput,role:Role,scope:TimeInterval[],scopeKey:string) {
  const opponent:Role=role==="elder"?"caregiver":"elder";
  const reliable=input.utterances.filter(trustedSpeech) as (AnalysisUtterance & TimeInterval)[];
  const untrusted=input.utterances.filter(u=>!trustedSpeech(u));
  // Unknown start/end cannot be excluded at an invented ASR finalization time.
  // Keep the conditional known-interval result, but withhold headline metrics.
  const unresolvedIds=untrusted.map(u=>u.id);
  const exclusions=[...reliable.filter(u=>u.speaker===role&&u.kind==="substantive"||u.speaker==="unknown"||u.kind==="unknown"),...input.audioUnavailable];
  const candidate=intersectIntervals(subtractIntervals(reliable.filter(u=>u.speaker===opponent&&u.kind==="substantive"),exclusions),scope);
  const observation=observationRuns(input,role,scope),valid=intersectIntervals(candidate,observation.valid);
  const candidateListenerMs=intervalDurationMs(candidate),validListenerMs=intervalDurationMs(valid);
  const relevant=input.nods.filter(e=>e.role===role&&containsTime(scope,e.tStartMs));
  const countedIds:string[]=[],excludedNods:{id:string;reason:string}[]=[];
  for(const event of relevant) {
    const run=observation.runs.get(event.runId)??[];
    if(!coversInterval(run,{startMs:event.tStartMs,endMs:event.tEndMs}))excludedNods.push({id:event.id,reason:"event_not_fully_observed"});
    else if(!containsTime(valid,event.tStartMs))excludedNods.push({id:event.id,reason:"outside_valid_listener_time"});
    else countedIds.push(event.id);
  }
  const unresolved=unresolvedIds.length>0||observation.overlaps.length>0;
  const coveragePercent=!unresolved&&candidateListenerMs>0?validListenerMs/candidateListenerMs*100:null;
  const nodCount=unresolved?null:countedIds.length;
  const nodsPerMinute=!unresolved&&validListenerMs>0?countedIds.length*60000/validListenerMs:null;
  const minimumCoverage=input.minimumCoveragePercent??80;
  const status=unresolved?"needs_annotation":candidateListenerMs===0?"no_listener_time":validListenerMs===0?"unobservable":coveragePercent!<minimumCoverage?"partial_observation":"ready";
  const backchannelUtteranceIds=reliable.filter(u=>u.speaker===role&&u.kind==="backchannel"&&containsTime(candidate,u.startMs)).map(u=>u.id);
  return {role,scopeKey,scopeIntervals:scope,countUnit:input.countUnit,detectedNodCount:relevant.length,nodCount,provisionalNodCount:countedIds.length,
    candidateListenerMs,validListenerMs,nodsPerMinute,coveragePercent,candidateListenerIntervals:candidate,validListenerIntervals:valid,
    countedEventIds:countedIds,excludedNods,backchannelUtteranceIds,
    quality:{status,minimumCoveragePercent:minimumCoverage,unresolvedUtteranceIds:unresolvedIds,excludedUnknownSpeechIds:reliable.filter(u=>(u.speaker==="unknown"||u.kind==="unknown")&&intervalDurationMs(intersectIntervals([u],scope))>0).map(u=>u.id),overlappingRunIds:observation.overlaps}};
}
/** Speech labels and trustworthy timing are inputs, never inferred from text. */
export function summarizeListeningNods(input:ListeningInput) {
  validate(input);
  const scope=normalizeIntervals([input.window]);
  const grouped=new Map<string,{intervals:TimeInterval[];indices:Set<number>}>();
  for(const t of input.topics??[]){if(!grouped.has(t.topicId))grouped.set(t.topicId,{intervals:[],indices:new Set()});grouped.get(t.topicId)!.intervals.push(t);grouped.get(t.topicId)!.indices.add(t.topicIndex);}
  return {aggregationVersion:"listener-nods-0.1.0",countUnit:input.countUnit,session:roles.map(role=>summarizeRole(input,role,scope,"session")),
    byTopic:[...grouped.entries()].map(([topicId,items])=>({topicId,topicIndices:[...items.indices].sort((a,b)=>a-b),summaries:roles.map(role=>summarizeRole(input,role,intersectIntervals(items.intervals,scope),`topic:${topicId}`))}))};
}
