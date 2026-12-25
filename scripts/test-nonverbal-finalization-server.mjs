import test from 'node:test';
import assert from 'node:assert/strict';
import {assertSyntheticServerEnvironment} from './nonverbal-evaluation/finalization-server.mjs';
const database='postgresql://fixture:never-print-db-password@127.0.0.1:55432/acp_test',key='never-print-researcher-key';
const env={DB_PROVIDER:'local',DB_LOCAL_ONLY:'1',LLM_PROVIDER:'ollama',LLM_LOCAL_ONLY:'1',NONVERBAL_ENABLED:'1',LOCAL_DATABASE_URL:database,NONVERBAL_RESEARCHER_KEY:key,OLLAMA_DIALOGUE_NUM_CTX:'8192',OLLAMA_DIALOGUE_MAX_OUTPUT_TOKENS:'3072'};
test('fixture runner verifies local configuration and records the actual server context settings',()=>{
 const result=assertSyntheticServerEnvironment(env,database,key);assert.equal(result.verified,true);assert.equal(result.dialogueNumCtx,8192);assert.equal(result.dialogueMaxOutputTokens,3072);assert.equal(result.provider,'ollama');assert.doesNotMatch(JSON.stringify(result),/never-print/);
});
test('fixture runner refuses database, provider, feature and researcher-key mismatches without exposing values',()=>{
 for(const patch of [{DB_PROVIDER:'neon'},{DB_LOCAL_ONLY:'0'},{LLM_PROVIDER:'openai'},{LLM_LOCAL_ONLY:'0'},{NONVERBAL_ENABLED:'0'},{LOCAL_DATABASE_URL:'postgresql://private:password@elsewhere/private'},{NONVERBAL_RESEARCHER_KEY:'different-private-key'},{LLM_DIALOGUE_PROVIDER:'openai'},{LLM_MINUTES_PROVIDER:'openai'}])assert.throws(()=>assertSyntheticServerEnvironment({...env,...patch},database,key),e=>{assert.doesNotMatch(e.message,/never-print|private-key|elsewhere|postgresql:/);return true;});
 assert.throws(()=>assertSyntheticServerEnvironment(env,database,undefined));
});
