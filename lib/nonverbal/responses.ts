import type { Role } from "./types";
import type { CountUnit } from "./nod-evaluation";
import { assertInterval,normalizeIntervals,subtractIntervals,intersectIntervals,intervalDurationMs,containsTime,coversInterval,type TimeInterval } from "./intervals";
export type ReactionKind="speech_start"|"backchannel"|"substantive_response"|"nod";
export type Presentation={id:string;kind:"theme"|"question";mode:"screen"|"ai_audio"|"human";startMs:number|null;endMs:number|null;status:"completed"|"cancelled"|"failed";timeMethod:"screen_render"|"audio_ended_proxy"|"annotated_utterance_end"|"unknown";timingUncertaintyMs?:number|null};
export type Reaction={id:string;role:Role;kind:ReactionKind;startMs:number|null;endMs?:number|null;timingQuality:"captured"|"annotated"|"estimated"|"unknown";relatedPromptId?:string|null;countUnit?:CountUnit};
export type ReactionAvailability=TimeInterval&{role:Role;kind:ReactionKind;observable:boolean;reason?:string|null};
export type ResponseInput={window:TimeInterval;presentations:readonly Presentation[];reactions:readonly Reaction[];availability:readonly ReactionAvailability[];nodCountUnit:CountUnit;reactionWindowMs?:number};
const roles:Role[]=["elder","caregiver"],kinds:ReactionKind[]=["speech_start","backchannel","substantive_response","nod"];
const finitePoint=(n:unknown):n is number=>typeof n==="number"&&Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER;
const text=(s:unknown):s is string=>typeof s==="string"&&Boolean(s.trim());
function validate(input:ResponseInput){
  assertInterval(input.window);
  if(!["cycle","bout"].includes(input.nodCountUnit))throw new Error("Declare the reaction nod count unit");
  const duration=input.reactionWindowMs??15000;if(!Number.isFinite(duration)||duration<=0)throw new Error("Invalid reaction window");
  const ids=new Set<string>();
  for(const p of input.presentations){
    if(!text(p.id)||ids.has(p.id)||!["theme","question"].includes(p.kind)||!["screen","ai_audio","human"].includes(p.mode)||!["completed","cancelled","failed"].includes(p.status)||!["screen_render","audio_ended_proxy","annotated_utterance_end","unknown"].includes(p.timeMethod)||p.startMs!==null&&!finitePoint(p.startMs)||p.endMs!==null&&!finitePoint(p.endMs)||p.startMs!==null&&p.endMs!==null&&p.endMs<p.startMs||p.timingUncertaintyMs!=null&&(!Number.isFinite(p.timingUncertaintyMs)||p.timingUncertaintyMs<0))throw new Error("Invalid presentation");ids.add(p.id);
  }
  const reactionIds=new Set<string>();
  for(const r of input.reactions){
    const key=JSON.stringify([r.role,r.kind,r.id]);
    if(!text(r.id)||reactionIds.has(key)||!roles.includes(r.role)||!kinds.includes(r.kind)||!["captured","annotated","estimated","unknown"].includes(r.timingQuality)||r.startMs!==null&&!finitePoint(r.startMs)||r.endMs!=null&&(!finitePoint(r.endMs)||r.startMs!==null&&r.endMs<r.startMs)||r.relatedPromptId!=null&&!text(r.relatedPromptId)||r.kind==="nod"&&r.countUnit!==input.nodCountUnit)throw new Error("Invalid reaction or mixed count unit");reactionIds.add(key);
  }
  for(const a of input.availability){assertInterval(a);if(!roles.includes(a.role)||!kinds.includes(a.kind)||typeof a.observable!=="boolean")throw new Error("Invalid reaction availability");}
}
function reference(p:Presentation):number|null {
  if(p.status!=="completed"||p.startMs===null)return null;
  if(p.mode==="screen")return p.timeMethod==="screen_render"?p.startMs:null;
  if(p.endMs===null)return null;
  return p.mode==="ai_audio"&&p.timeMethod==="audio_ended_proxy"||p.mode==="human"&&p.timeMethod==="annotated_utterance_end"?p.endMs:null;
}
function available(input:ResponseInput,role:Role,kind:ReactionKind){const relevant=input.availability.filter(a=>a.role===role&&a.kind===kind);return subtractIntervals(relevant.filter(a=>a.observable),relevant.filter(a=>!a.observable));}
function reactionDetail(r:Reaction,ref:number,promptId:string){return {eventId:r.id,startMs:r.startMs!,latencyMs:r.startMs!-ref,association:r.relatedPromptId===promptId?"explicit_annotation":"temporal_candidate"};}
function outcome(input:ResponseInput,p:Presentation,role:Role,kind:ReactionKind,ref:number|null){
  const length=input.reactionWindowMs??15000,observable=available(input,role,kind);
  const candidates=input.reactions.filter(r=>r.role===role&&r.kind===kind&&(!r.relatedPromptId||r.relatedPromptId===p.id));
  const unresolvedEventIds=candidates.filter(r=>r.startMs===null||!["captured","annotated"].includes(r.timingQuality)).map(r=>r.id);
  if(ref===null||ref<input.window.startMs||ref>=input.window.endMs)return {kind,referenceMs:ref,firstObservedDuring:null,after:{status:"not_evaluable",latencyMs:null,firstObserved:null,observableMs:0,observationCoveragePercent:null,unresolvedEventIds,window:null}};
  const requested={startMs:ref,endMs:ref+length},window=intersectIntervals([requested],[input.window]);
  const observedWindow=intersectIntervals(observable,window),observableMs=intervalDurationMs(observedWindow),coverage=observableMs/length*100;
  const trusted=candidates.filter(r=>r.startMs!==null&&["captured","annotated"].includes(r.timingQuality)&&containsTime([input.window],r.startMs)&&containsTime(observable,r.startMs)&&(r.kind!=="nod"||r.endMs==null||coversInterval(observable,{startMs:r.startMs,endMs:r.endMs}))).sort((a,b)=>a.startMs!-b.startMs!||(a.id<b.id?-1:a.id>b.id?1:0));
  const during=p.mode==="screen"?undefined:trusted.find(r=>r.startMs!>=p.startMs!&&r.startMs!<ref);
  const firstObservedDuring=during?{...reactionDetail(during,ref,p.id),status:"during_presentation",firstIsConfirmed:p.startMs!>=input.window.startMs&&coversInterval(observable,{startMs:p.startMs!,endMs:during.startMs!})&&unresolvedEventIds.length===0}:null;
  const first=trusted.find(r=>containsTime(window,r.startMs!));
  const firstObserved=first?reactionDetail(first,ref,p.id):null;
  const prefixComplete=first&&coversInterval(observedWindow,{startMs:ref,endMs:first.startMs!});
  const status=unresolvedEventIds.length?"needs_annotation":first?prefixComplete?"within_window":"partially_observed":observableMs===0?"unobservable":Math.abs(observableMs-length)<1e-7?"no_response":"partially_observed";
  return {kind,referenceMs:ref,firstObservedDuring,after:{status,latencyMs:status==="within_window"?firstObserved!.latencyMs:null,firstObserved,observableMs,observationCoveragePercent:coverage,unresolvedEventIds,window:requested}};
}
/** Observation coverage is explicit per modality; unavailable audio is not silence. */
export function analyzePresentationResponses(input:ResponseInput){
  validate(input);const duration=input.reactionWindowMs??15000;
  const refs=input.presentations.map(p=>({p,ref:reference(p)}));
  return {analysisVersion:"presentation-reactions-0.1.0",reactionWindowMs:duration,nodCountUnit:input.nodCountUnit,
    presentations:refs.map(({p,ref})=>({presentationId:p.id,kind:p.kind,mode:p.mode,referenceMs:ref,timeMethod:p.timeMethod,timingUncertaintyMs:p.timingUncertaintyMs??null,
      overlappingPresentationIds:ref===null?[]:refs.filter(other=>other.p.id!==p.id&&other.ref!==null&&Math.max(ref,other.ref)<Math.min(ref+duration,other.ref+duration)).map(other=>other.p.id),
      roles:roles.map(role=>({role,reactions:kinds.map(kind=>outcome(input,p,role,kind,ref))}))}))};
}
