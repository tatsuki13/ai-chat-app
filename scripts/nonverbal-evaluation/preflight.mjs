import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {tsLoader} from '../test-helpers/load-ts.mjs';
export function localAppOrigin(value){
 const url=new URL(value);if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('App origin must be a loopback HTTP origin');return url.origin;
}
export async function checkJson(url,accept,request=fetch){try{const response=await request(url,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6000)});if(!response.ok)return {ready:false,status:response.status};return {ready:accept(await response.json())===true,status:response.status};}catch{return {ready:false,status:null};}}
async function main(){
 const args=process.argv.slice(2),opts={};for(let i=0;i<args.length;i+=2){if(!['--app-origin','--out'].includes(args[i])||!args[i+1]||Object.hasOwn(opts,args[i]))throw Error('Use --out FILE [--app-origin http://127.0.0.1:3012]');opts[args[i]]=args[i+1];}if(!opts['--out'])throw Error('--out is required');
 const origin=localAppOrigin(opts['--app-origin']||'http://127.0.0.1:3012'),load=tsLoader(),checks={};
 const {assertLocalNonverbalDatabase}=load('lib/server/nonverbal/guard.ts');assertLocalNonverbalDatabase();
 const {describeLlmConfiguration,inspectLocalLlmModels}=load('lib/ai/provider.ts');
 const {nonverbalPrisma:db}=load('lib/server/nonverbal/prisma.ts');
 try{
  await Promise.all([
   (async()=>{checks.researcherFeature=await checkJson(`${origin}/api/researcher/session`,v=>v.enabled===true);})(),
   (async()=>{checks.whisperViaApp=await checkJson(`${origin}/api/stereo-mic/health`,v=>v.ready===true&&v.provider==='local-whisper');})(),
   (async()=>{checks.voicevox=await checkJson('http://127.0.0.1:50021/version',v=>typeof v==='string'&&!!v);checks.voicevoxSpeaker=await checkJson('http://127.0.0.1:50021/speakers',v=>Array.isArray(v)&&v.some(s=>s.styles?.some(t=>t.id===2)));})(),
   (async()=>{try{const profile=describeLlmConfiguration();if(!profile.localOnly||profile.dialogue.provider!=='ollama'||profile.minutes.provider!=='ollama')throw Error();const digests=await inspectLocalLlmModels();checks.localLlmModels={ready:true,dialogueModel:profile.dialogue.model,minutesModel:profile.minutes.model,digests};}catch{checks.localLlmModels={ready:false};}})(),
   (async()=>{try{const [row]=await db.$queryRaw`SELECT to_regclass('public.nonverbal_runs') IS NOT NULL AND to_regclass('public.nonverbal_chunks') IS NOT NULL AND to_regclass('public.nonverbal_events') IS NOT NULL AND to_regclass('public.nonverbal_summaries') IS NOT NULL AND to_regclass('public.nonverbal_annotations') IS NOT NULL AND to_regclass('public.nonverbal_analyses') IS NOT NULL AS ready`;checks.localDbTables={ready:row.ready===true};}catch{checks.localDbTables={ready:false};}})(),
  ]);
 }finally{await db.$disconnect();}
 const report={version:'nonverbal-preflight-0.1.0',checkedAt:new Date().toISOString(),appOrigin:origin,checks,ready:Object.values(checks).every(c=>c.ready),limitations:['Health checks and model presence do not measure recognition/generation correctness or latency.','CLI DB/LLM environment must match the running app; app Whisper health is checked through the running app.','Does not request microphone/camera permissions, generate speech, capture images/audio or modify sessions.','Researcher login, camera assets, two-person placement and consent require separate confirmation.','This is a preparation check, not completion of the A/B/C or 30-minute evaluation.']};
 await writeFile(opts['--out'],JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify(report,null,2));if(!report.ready)process.exitCode=2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});
