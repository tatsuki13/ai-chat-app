import assert from 'node:assert/strict';
import { before, beforeEach, after, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { sharedDialogueDatabase } from './test-helpers/shared-dialogue-db.mjs';
let database, read, acp;
const oldFlag = process.env.ACP_SHARED_CONTEXT;
before(async () => { database = await sharedDialogueDatabase(); read = database.load('lib/server/researcher-shared-information.ts').readResearcherSharedInformation; acp = database.load('lib/acp-mvp.ts'); });
beforeEach(async () => { await database.reset(); process.env.ACP_SHARED_CONTEXT = '1'; });
after(async () => { await database?.close(); if(oldFlag === undefined) delete process.env.ACP_SHARED_CONTEXT; else process.env.ACP_SHARED_CONTEXT = oldFlag; });
function information(previous = null, relationType = 'initial') {
 return { content: `登録：${relationType}`, subjectSpeaker: 'elder', relationType, previousRevisionId: previous,
 slotAssignments: acp.DISCUSSION_TOPICS.slice(0,2).map(topic => ({mainSlotId: topic.id, subSlotId: acp.getSubSlotDefinitions().find(def => def.mainSlotId === topic.id).id})),
 evidencePairs: [{contextUtteranceIds:['u2'],evidenceUtteranceIds:['u3'],startUtteranceId:'u2',endUtteranceId:'u4'}] };
}
async function save(items, config = {promptVersion:'monitor-test'}, count) {
 const captured = await database.store.captureSharedDialogueInput('s');
 return database.store.saveSharedDialogueAnalysis({...captured, sources: count === undefined ? captured.sources : captured.sources.slice(0,count), analysisConfig:{inputTextVersion:'raw-text-v1',...config}, information:items});
}
test('six existing themes/slots, multi assignment, subject vs speaker, original context and revision chain', async () => {
 assert.equal(acp.DISCUSSION_TOPICS.length,6);
 await save([information()]);
 for(const relation of ['supplements','corrects','changes','unresolved']) {
  const prior = (await read('s')).history.at(-1);
  await save([information(prior.id, relation)]);
 }
 const result = await read('s');
 assert.equal(result.state,'ready'); assert.equal(result.processedCount,5); assert.equal(result.pendingCount,0);
 assert.deepEqual(result.history.map(i=>i.relationType), ['initial','supplements','corrects','changes','unresolved']);
 assert.equal(result.history.filter(i=>i.current).length,1);
 result.history.slice(1).forEach((item,index)=>assert.equal(item.previousRevisionId,result.history[index].id));
 const item=result.history.at(-1);
 assert.equal(item.subjectSpeaker,'elder'); assert.equal(item.evidencePairs[0].evidence[0].speaker,'caregiver');
 assert.equal(item.evidencePairs[0].evidence[0].text,'それが大事なのはなぜですか。');
 assert.deepEqual(item.evidencePairs[0].dialogue.map(s=>s.id),['u2','u3','u4']);
 assert.ok(item.createdAt); assert.equal(item.sourceRevision,5);
 assert.equal(item.slotAssignments.length,2);
 for(const slot of item.slotAssignments) assert.ok(acp.getSubSlotDefinitions().some(d=>d.mainSlotId===slot.mainSlotId && d.id===slot.subSlotId));
 const other=await read('other'); assert.equal(other.history.length,0); assert.equal(other.pendingCount,1); assert.ok(!JSON.stringify(other).includes('登録：'));
});
test('empty, pending, disabled and failed remain distinct; reads do not create jobs or versions', async()=>{
 let value=await read('s'); assert.equal(value.state,'not_started'); assert.equal(value.pendingCount,5); assert.equal(value.history.length,0);
 assert.equal(await database.prisma.sharedAnalysisJob.count(),0); assert.equal(await database.prisma.sharedDialogueVersion.count(),0);
 await database.prisma.sharedAnalysisJob.create({data:{sessionId:'s',status:'pending'}});
 assert.equal((await read('s')).state,'pending');
 await database.prisma.sharedAnalysisJob.update({where:{sessionId:'s'},data:{status:'failed',lastError:'internal details'}});
 value=await read('s');assert.equal(value.state,'failed');assert.ok(value.failure); assert.ok(!JSON.stringify(value).includes('internal details'));
 process.env.ACP_SHARED_CONTEXT='0'; value=await read('s');assert.equal(value.state,'disabled');assert.equal(value.history,undefined);
 await assert.rejects(read('missing'),/対話が見つかりません/);
});
test('a saved no-change range is complete and keeps existing current information', async()=>{
 await save([information()], undefined, 4);
 const before = await read('s');
 assert.equal(before.version.informationChangeCount, 1);
 await save([]);
 const value = await read('s');
 assert.equal(value.state, 'ready');
 assert.equal(value.processedCount, 5); assert.equal(value.pendingCount, 0);
 assert.equal(value.version.available, true); assert.equal(value.version.informationChangeCount, 0);
 assert.deepEqual(value.history, before.history);
 assert.equal(value.history[0].current, true);
 assert.equal(value.failure, null);
 assert.equal((await read('other')).version, null);
});
test('masked analysis remains historical until original-text reanalysis finishes', async()=>{
 await save([information()], {promptVersion:'old-masked-analysis',inputTextVersion:'masked-v1'});
 const value = await read('s');
 assert.equal(value.reanalysing, true);
 assert.equal(value.state, 'pending');
 assert.equal(value.version.available, false);
 assert.equal(value.processedCount, 0); assert.equal(value.pendingCount, 5);
 assert.equal(value.history.length, 1);
 assert.equal(value.history[0].current, false); assert.equal(value.history[0].sourceStale, true);
 assert.equal(await database.prisma.sharedDialogueVersion.count(), 1);
 assert.equal(await database.prisma.sharedAnalysisJob.count(), 0);
 const captured = await database.store.captureSharedDialogueInput('s');
 await save([], {promptVersion:'old-masked-analysis',inputTextVersion:'masked-v1',
  rebuild:{rootRevision:2,targetSourceCount:5,sourceFingerprint:captured.sourceFingerprint,complete:false}}, 2);
 const partial = await read('s');
 assert.equal(partial.processedCount, 0); assert.equal(partial.pendingCount, 5);
});
test('partial append exposes real pending speech; edit and delete invalidate old current information', async()=>{
 await save([information()],undefined,4);
 let value=await read('s');assert.equal(value.pendingCount,1);assert.equal(value.processedCount,4);assert.equal(value.history[0].current,true);
 await database.db.exec("UPDATE utterances SET text='編集後', updated_at='2026-01-02' WHERE id='u3'");
 value=await read('s');assert.equal(value.reanalysing,true);assert.equal(value.version.available,false);assert.equal(value.history[0].current,false);assert.equal(value.history[0].sourceStale,true);assert.equal(value.pendingCount,5);
 assert.equal(value.pendingUtterances.find(s=>s.id==='u3').text,'編集後');
 await database.db.exec("DELETE FROM utterances WHERE id='u3'");
 value=await read('s');assert.equal(value.pendingCount,4);assert.equal(value.history[0].current,false);
});
test('incomplete rebuild and active lease never promote old information',async()=>{
 await save([information()]);
 const captured=await database.store.captureSharedDialogueInput('s');
 const {sharedInputFingerprint}=database.load('lib/ai/shared-dialogue.ts');
 await save([], {promptVersion:'monitor-test', rebuild:{rootRevision:2,targetSourceCount:5,sourceFingerprint:sharedInputFingerprint(captured.sources),complete:false}}, 2);
 await database.prisma.sharedAnalysisJob.create({data:{sessionId:'s',status:'pending',leaseOwner:'private-lease',leaseExpiresAt:new Date(Date.now()+60000)}});
 const value=await read('s');assert.equal(value.state,'running');assert.equal(value.reanalysing,true);assert.equal(value.version.available,false);assert.equal(value.processedCount,2);assert.equal(value.pendingCount,3);assert.deepEqual(value.pendingUtterances.map(s=>s.id),['u3','u4','u5']);assert.ok(value.history.every(i=>!i.current));assert.ok(!JSON.stringify(value).includes('private-lease'));
});
test('API applies real researcher guard before reading, no-store on errors and success',async()=>{
 const auth=tsLoader()('lib/server/researcher-auth.ts');
 const config={ NONVERBAL_ENABLED:'1',NONVERBAL_RESEARCHER_KEY:'x'.repeat(40),DATABASE_URL:'postgresql://a:b@127.0.0.1:5432/test',DB_LOCAL_ONLY:'1' };
 const envBefore={};for(const [k,v]of Object.entries(config)){envBefore[k]=process.env[k];process.env[k]=v;}
 let reads=0;
 const route=tsLoader({'lib/server/researcher-shared-information.ts':{readResearcherSharedInformation:async id=>{reads++;return {sessionId:id};}},'lib/db-config.ts':{resolveDatabaseConfig:()=>({target:{provider:'local',localOnly:true,host:'127.0.0.1'}})}})('app/api/researcher/sessions/[id]/shared-information/route.ts');
 const ctx={params:Promise.resolve({id:'s'})};
 try{
  const unauth=await route.GET(new Request('http://localhost:3000/api/researcher/sessions/s/shared-information'),ctx);
  assert.equal(unauth.status,401);assert.equal(reads,0);assert.match(unauth.headers.get('cache-control'),/no-store/);
  const cookie=`${auth.RESEARCHER_COOKIE}=${auth.issueResearcherSession(config.NONVERBAL_RESEARCHER_KEY)}`;
  const response=await route.GET(new Request('http://localhost:3000/api/researcher/sessions/s/shared-information',{headers:{cookie}}),ctx);
  assert.equal(response.status,200);assert.equal(reads,1);assert.equal(response.headers.get('vary'),'Cookie');assert.deepEqual(await response.json(),{sessionId:'s'});
  const remote=await route.GET(new Request('http://example.com/api/researcher/sessions/s/shared-information',{headers:{cookie}}),ctx);assert.equal(remote.status,403);assert.equal(reads,1);
 }finally{for(const[k,v]of Object.entries(envBefore)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});

const {pollResearcherInformation}=tsLoader()('lib/client/researcher-information-poll.ts');
const tick=()=>new Promise(r=>setTimeout(r,12));
function page(){const p=new EventTarget();p.hidden=false;p.defaultView=new EventTarget();return p;}
test('polling serializes requests, ignores stale session response and stops on cleanup/pagehide',async()=>{
 const owner=page();const requests=[];const values=[];
 const stop=pollResearcherInformation({sessionId:'old',owner,intervalMs:1,fetcher:(url,options)=>new Promise(resolve=>requests.push({url,options,resolve})),onSuccess:v=>values.push(v),onError:()=>assert.fail()});
 await tick(); assert.equal(requests.length,1);stop();assert.equal(requests[0].options.signal.aborted,true);
 requests[0].resolve(Response.json({sessionId:'old'}));await tick();assert.equal(values.length,0);assert.equal(requests.length,1);
 const stop2=pollResearcherInformation({sessionId:'new',owner,intervalMs:1,fetcher:(url,options)=>new Promise(resolve=>requests.push({url,options,resolve})),onSuccess:v=>values.push(v),onError:()=>assert.fail()});
 assert.match(requests[1].url,/new/);owner.defaultView.dispatchEvent(new Event('pagehide'));requests[1].resolve(Response.json({sessionId:'new'}));await tick();assert.equal(values.length,0);assert.equal(requests.length,2);stop2();
});
test('polling retains success on network error, resumes automatically and suspends while hidden',async()=>{
 const owner=page();let calls=0;const values=[],errors=[];
 const stop=pollResearcherInformation({sessionId:'s',owner,intervalMs:3,fetcher:async()=>{calls++;if(calls===2)throw Error('offline');return Response.json({n:calls});},onSuccess:v=>values.push(v),onError:e=>errors.push(e)});
 try{
  for(let n=0;n<30 && values.length<2;n++) await tick();
  assert.ok(errors.includes('offline'));assert.equal(values[0].n,1);assert.ok(values.at(-1).n>=3);
  owner.hidden=true;owner.dispatchEvent(new Event('visibilitychange'));const count=calls;await tick();assert.equal(calls,count);
  owner.hidden=false;owner.dispatchEvent(new Event('visibilitychange'));assert.equal(calls,count+1);
 }finally{stop();}
});
test('tab integration keeps device subtree mounted and keys monitor by session',()=>{
 const source=readFileSync('app/session/researcher-window.tsx','utf8');
 assert.match(source,/<div hidden=\{tab !== "devices"\}>\{children\}<\/div>/);
 assert.match(source,/key=\{sessionId \?\? "no-session"\}/);
 const ui=readFileSync('app/session/researcher-information-monitor.tsx','utf8');assert.match(ui,/DISCUSSION_TOPICS\.map/);assert.match(ui,/getSubSlotDefinitions\(\)/);
});

test('rendered monitor labels original speaker separately from subject and shows current/history relations',async()=>{
 await save([information()]);const first=(await read('s')).history[0];await save([information(first.id,'corrects')]);
 const data=await read('s');
 const React=await import('react');const {renderToStaticMarkup}=await import('react-dom/server');
 function render(snapshot,error='',selected=data.history.at(-1).id){
  const initial=[snapshot,error,selected];let index=0;
  const loader=tsLoader({react:{...React,useEffect:()=>{},useState:()=>[initial[index++],()=>{}]}});
  const Monitor=loader('app/session/researcher-information-monitor.tsx').ResearcherInformationMonitor;
  return renderToStaticMarkup(React.createElement(Monitor,{sessionId:'s',active:true,owner:{}}));
 }
 const html=render({data,at:'2026-01-01T00:00:00Z'});
 for(const topic of acp.DISCUSSION_TOPICS)assert.ok(html.includes(topic.title));
 assert.match(html,/情報の対象者：本人/);assert.match(html,/話者：家族・介護者/);assert.match(html,/それが大事なのはなぜですか。/);
 assert.match(html,/過去版・参考情報/);assert.match(html,/現在利用可能/);assert.match(html,/訂正/);assert.match(html,/対応する文脈/);
 assert.match(render({data,at:'2026-01-01'},'offline'),/更新停止（自動再接続中）/);
 assert.match(render({data:{sessionId:'s',enabled:false,state:'disabled'},at:'2026-01-01'}),/共有分析が無効のため表示できません/);
});

test('monitor shows no change only for a complete and available saved analysis', async()=>{
 await save([]);
 const data = await read('s');
 const React = await import('react'); const {renderToStaticMarkup} = await import('react-dom/server');
 function render(value) {
  let index = 0;
  const state = [{data: value, at:'2026-01-01'}, '', null];
  const loader = tsLoader({react:{...React,useEffect:()=>{},useState:()=>[state[index++],()=>{}]}});
  return renderToStaticMarkup(React.createElement(loader('app/session/researcher-information-monitor.tsx').ResearcherInformationMonitor,
   {sessionId:'s',active:true,owner:{}}));
 }
 const label = /分析完了（直近の保存分は追加・変更なし）/;
 assert.match(render(data), label);
 for (const value of [
  {...data, state:'pending', pendingCount:1},
  {...data, state:'running'},
  {...data, state:'failed'},
  {...data, version:{...data.version,available:false}},
  {...data, version:{...data.version,informationChangeCount:1}},
  {...data, version:null},
 ]) assert.doesNotMatch(render(value), label);
 const {translateUi} = database.load('lib/i18n/dictionary.ts');
 assert.equal(translateUi('分析完了（直近の保存分は追加・変更なし）', 'en'),
  'Analysis complete (no additions or changes in the latest saved batch)');
});
