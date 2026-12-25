import {writeFile} from 'node:fs/promises';
import {tsLoader} from '../test-helpers/load-ts.mjs';
const load=tsLoader();
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const eventSignature=e=>canonical(Object.fromEntries(['id','runId','role','tStartMs','tEndMs','durationMs','amplitudeDeg','cycleCount','countUnit','algorithmVersion','parameters','quality','cycles'].map(k=>[k,e[k]])));
try{
 const args=process.argv.slice(2),opts={};for(let i=0;i<args.length;i+=2){if(!['--run','--out'].includes(args[i])||!args[i+1]||Object.hasOwn(opts,args[i]))throw Error('Use --run RUN_ID --out FILE');opts[args[i]]=args[i+1];}
 if(!opts['--run']||!opts['--out'])throw Error('Use --run RUN_ID --out FILE');
 const {assertLocalNonverbalDatabase}=load('lib/server/nonverbal/guard.ts');assertLocalNonverbalDatabase();
 const {id,samples:validateSamples,replaySample}=load('lib/nonverbal/storage-protocol.ts');id(opts['--run']);
 const {replayNods}=load('lib/nonverbal/nod-replay.ts');
 const {observationIntervalsFromSamples}=load('lib/nonverbal/observation-intervals.ts');
 const {nonverbalPrisma:db}=load('lib/server/nonverbal/prisma.ts');
 try{
  const snapshot=await db.$transaction(async tx=>({run:await tx.nonverbalRun.findUnique({where:{id:opts['--run']}}),chunks:await tx.nonverbalChunk.findMany({where:{runId:opts['--run']},orderBy:[{role:'asc'},{chunkSeq:'asc'}]}),nods:await tx.nonverbalEvent.findMany({where:{runId:opts['--run'],eventType:'nod'},orderBy:[{role:'asc'},{tStartMs:'asc'}]})}),{isolationLevel:'RepeatableRead'});
  const {run,chunks,nods}=snapshot;if(!run)throw Error('Run not found');if(run.status==='running')throw Error('Stop the run before auditing');
  const problems=[],roles=[];if(run.tEndMs===null)problems.push('Run has no acknowledged end time');
  for(const role of ['elder','caregiver']){
   const parts=chunks.filter(c=>c.role===role),raw=[];let last=-1;
   for(let i=0;i<parts.length;i++){
    const c=parts[i];if(c.chunkSeq!==i)problems.push(`${role}: chunk sequence gap at ${i}`);
    const values=validateSamples(c.samples);if(values[0].t_ms<=last)problems.push(`${role}: overlapping or unordered chunk times`);last=values.at(-1).t_ms;
    if(c.schemaVersion!==1||c.tStartMs!==values[0].t_ms||c.tEndMs!==last)problems.push(`${role}: chunk metadata mismatch`);raw.push(...values);
   }
   if(!raw.length){problems.push(`${role}: no samples`);roles.push({role,sampleCount:0,cameraCoveragePercent:null,detectorCoveragePercent:null});continue;}
   if(raw[0].t_ms<run.tStartMs||run.tEndMs!==null&&raw.at(-1).t_ms>run.tEndMs)problems.push(`${role}: samples outside run`);
   const samples=raw.map(replaySample),replayed=replayNods(samples,{runId:run.id,role},run.detectorParameters),intervals=observationIntervalsFromSamples(samples,{runId:run.id,role},{maxSampleGapMs:run.detectorParameters.maxSampleGapMs,assessments:replayed.assessments});
   const duration=run.tEndMs===null?null:run.tEndMs-run.tStartMs,span=raw.at(-1).t_ms-raw[0].t_ms;
   const sum=list=>list.filter(i=>i.usable).reduce((a,i)=>a+i.endMs-i.startMs,0),cameraMs=sum(intervals.camera),detectorMs=sum(intervals.detection);
   const expected=replayed.events.map(eventSignature),stored=nods.filter(e=>e.role===role).map(e=>eventSignature({...e,...e.metadata}));
   const replayMatchesStored=JSON.stringify(expected)===JSON.stringify(stored);if(!replayMatchesStored)problems.push(`${role}: saved nod events differ from replay`);
   const reasonCounts={};for(const s of raw)if(!s.valid)reasonCounts[s.reason]=(reasonCounts[s.reason]??0)+1;
   roles.push({role,sampleCount:raw.length,chunkCount:parts.length,firstMs:raw[0].t_ms,lastMs:raw.at(-1).t_ms,observedSampleHz:span>0?(raw.length-1)*1000/span:null,missingSampleCount:raw.filter(s=>!s.valid).length,missingSamplePercent:100*raw.filter(s=>!s.valid).length/raw.length,missingReasons:reasonCounts,cameraObservedMs:cameraMs,detectorUsableMs:detectorMs,cameraCoveragePercent:duration>0?100*cameraMs/duration:null,detectorCoveragePercent:duration>0?100*detectorMs/duration:null,unrecordedBoundaryMs:duration===null?null:Math.max(0,raw[0].t_ms-run.tStartMs)+Math.max(0,run.tEndMs-raw.at(-1).t_ms),longFrameGapCount:raw.slice(1).filter((s,i)=>s.t_ms-raw[i].t_ms>run.detectorParameters.maxSampleGapMs).length,storedNodBouts:stored.length,replayedNodBouts:expected.length,replayedCycles:replayed.events.reduce((a,e)=>a+e.cycleCount,0),replayMatchesStored});
  }
  const report={version:'nonverbal-run-audit-0.1.0',generatedAt:new Date().toISOString(),sessionId:run.sessionId,runId:run.id,status:run.status,stopReason:run.stopReason,durationMs:run.tEndMs===null?null:run.tEndMs-run.tStartMs,modelSha256:run.modelSha256,recordedMetrics:run.metrics,roles,integrityProblems:problems,limitations:['Coverage here uses the full camera run as denominator; it is not listener-time coverage.','Sample validity and replay consistency do not prove nod accuracy or correct role assignment.','Stored inference metrics describe the capture controller measurement window, which may start before DB recording.','No camera images, angles, transcript text, credentials or prompts are included.','Thirty minutes and accuracy/ASR/LLM/network criteria require separate measured evidence.']};
  await writeFile(opts['--out'],JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({output:opts['--out'],durationMs:report.durationMs,problems,roles:roles.map(r=>({role:r.role,samples:r.sampleCount,cameraCoveragePercent:r.cameraCoveragePercent,detectorCoveragePercent:r.detectorCoveragePercent}))}));if(problems.length)process.exitCode=2;
 }finally{await db.$disconnect();}
}catch(error){console.error(error.message);process.exitCode=1;}
