import type { Role } from "./types";
import type { HeadPoseSample,NodAssessment } from "./nod-detector";
import type { ObservationInterval } from "./summaries";
import { decodeHeadPoseSamples } from "./nod-replay";
function append(output:ObservationInterval[],value:ObservationInterval){const last=output.at(-1);if(last&&last.endMs===value.startMs&&last.usable===value.usable&&last.reason===value.reason)last.endMs=value.endMs;else output.push(value);}
/** Conservative sampled coverage: both endpoints must be usable. No last-value
 * extrapolation, no bridge across missing samples, no assumption after the end.
 */
export function observationIntervalsFromSamples(input:readonly HeadPoseSample[],context:{runId:string;role:Role},options:{maxSampleGapMs?:number;assessments?:readonly NodAssessment[]}={}){
  if(!context||typeof context.runId!=="string"||!context.runId.trim()||!["elder","caregiver"].includes(context.role))throw new Error("A run and role are required");
  const maximum=options.maxSampleGapMs??250;if(!Number.isFinite(maximum)||maximum<=0)throw new Error("Invalid sample gap limit");
  const samples=decodeHeadPoseSamples(input),assessment=options.assessments;
  if(assessment){if(assessment.length!==samples.length)throw new Error("Assessments must match saved samples");for(let i=0;i<samples.length;i++)if(assessment[i].tMs!==samples[i].tMs||typeof assessment[i].usable!=="boolean"||assessment[i].reason!=null&&typeof assessment[i].reason!=="string")throw new Error("Assessments must match saved samples");}
  const camera:ObservationInterval[]=[],detection:ObservationInterval[]|null=assessment?[]:null;
  for(let i=1;i<samples.length;i++){
    const left=samples[i-1],right=samples[i],gap=right.tMs-left.tMs>maximum;
    const cameraUsable=!gap&&left.valid&&right.valid;
    const cameraReason=gap?"frame_gap":cameraUsable?null:!left.valid?left.reason||"unobservable":right.reason||"unobservable";
    const span={runId:context.runId,role:context.role,startMs:left.tMs,endMs:right.tMs};
    append(camera,{...span,usable:cameraUsable,reason:cameraReason});
    if(assessment&&detection){const a=assessment[i-1],b=assessment[i],usable=cameraUsable&&a.usable&&b.usable;append(detection,{...span,usable,reason:!cameraUsable?cameraReason:usable?null:!a.usable?a.reason||"detector_unavailable":b.reason||"detector_unavailable"});}
  }
  return {coverageVersion:"adjacent-samples-0.1.0",maxSampleGapMs:maximum,camera,detection};
}
