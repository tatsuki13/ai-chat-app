import {readFileSync,realpathSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
export function assertSyntheticServerEnvironment(env,expectedDb,expectedKey){
 for(const [key,value] of Object.entries({DB_PROVIDER:'local',DB_LOCAL_ONLY:'1',LLM_PROVIDER:'ollama',LLM_LOCAL_ONLY:'1',NONVERBAL_ENABLED:'1',LOCAL_DATABASE_URL:expectedDb,NONVERBAL_RESEARCHER_KEY:expectedKey}))if(!value||env[key]!==value)throw Error(`Test server configuration mismatch: ${key}`);
 for(const key of ['LLM_DIALOGUE_PROVIDER','LLM_MINUTES_PROVIDER'])if(env[key]&&env[key]!=='ollama')throw Error(`Test server configuration mismatch: ${key}`);
 return {verified:true,provider:'ollama',dialogueModel:env.OLLAMA_DIALOGUE_MODEL||'gemma4:26b-a4b-it-q4_K_M',minutesModel:env.OLLAMA_MINUTES_MODEL||'gemma4:26b-a4b-it-q4_K_M',dialogueNumCtx:Number(env.OLLAMA_DIALOGUE_NUM_CTX||4096),dialogueMaxOutputTokens:Number(env.OLLAMA_DIALOGUE_MAX_OUTPUT_TOKENS||1536),minutesNumCtx:Number(env.OLLAMA_MINUTES_NUM_CTX||8192),minutesMaxOutputTokens:Number(env.OLLAMA_MINUTES_MAX_OUTPUT_TOKENS||3072)};
}
export function verifySyntheticHttpServer(origin,expectedDb,expectedKey){
 if(process.platform!=='linux')throw Error('This optional HTTP fixture checker currently requires Linux /proc server verification');
 const port=Number(new URL(origin).port||80),text=execFileSync('ss',['-ltnp',`sport = :${port}`],{encoding:'utf8'}),pids=[...new Set([...text.matchAll(/pid=(\d+)/g)].map(m=>m[1]))];
 if(pids.length!==1)throw Error('Cannot identify exactly one local test server');
 const row=text.split('\n').find(line=>line.includes(`pid=${pids[0]},`));
 if(!new RegExp(`\\s(?:127\\.\\d+\\.\\d+\\.\\d+|\\[::1\\]):${port}\\s`).test(row||''))throw Error('Test server must listen on a loopback interface');
 if(realpathSync(`/proc/${pids[0]}/cwd`)!==realpathSync(process.cwd()))throw Error('Test server must use this checkout');
 const env=Object.fromEntries(readFileSync(`/proc/${pids[0]}/environ`).toString().split('\0').filter(x=>x.includes('=')).map(x=>{const index=x.indexOf('=');return [x.slice(0,index),x.slice(index+1)];}));
 return assertSyntheticServerEnvironment(env,expectedDb,expectedKey);
}
