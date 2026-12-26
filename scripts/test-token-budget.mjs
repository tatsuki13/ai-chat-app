import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { tsLoader } from './test-helpers/load-ts.mjs';
const keys=['ACP_OLLAMA_TOKENIZER_URL','ACP_OLLAMA_TOKENIZER_DIGEST','ACP_OLLAMA_REQUIRE_TOKENIZER','ACP_OLLAMA_TOKEN_SAFETY','ACP_OLLAMA_REQUIRE_EXACT_TEMPLATE','ACP_OLLAMA_TOKENIZER_TEMPLATE_VERIFIED'];
const before=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
afterEach(()=>{for(const k of keys)if(before[k]===undefined)delete process.env[k];else process.env[k]=before[k]});
const {countTokenBudget}=tsLoader()('lib/ai/token-budget.ts');
test('tokenizer absence is explicitly unverified; required mode fails without estimating characters', async()=>{
 delete process.env.ACP_OLLAMA_TOKENIZER_URL;delete process.env.ACP_OLLAMA_REQUIRE_TOKENIZER;
 assert.equal((await countTokenBudget({messages:[],outputReservation:32,contextTokens:8192})).status,'unavailable');
 process.env.ACP_OLLAMA_REQUIRE_TOKENIZER='1';await assert.rejects(countTokenBudget({messages:[],outputReservation:32,contextTokens:8192}),/tokenizer_unavailable/);
});
test('exact-model tokenizer includes rendered template, reserved output and safety at the boundary',async t=>{
 Object.assign(process.env,{ACP_OLLAMA_TOKENIZER_URL:'http://127.0.0.1:11435',ACP_OLLAMA_TOKENIZER_DIGEST:'digest',ACP_OLLAMA_TOKEN_SAFETY:'8'});
 const calls=[];t.mock.method(globalThis,'fetch',async(url,options)=>{calls.push({url:String(url),body:JSON.parse(options.body)});return Response.json(String(url).endsWith('apply-template')?{prompt:'model-rendered-prompt'}:{tokens:Array(60).fill(1)})});
 const input={messages:[{role:'user',content:'長い入力'}],modelDigest:'digest',outputReservation:32,contextTokens:100};
 const r=await countTokenBudget(input);assert.equal(r.templateVerified,false);assert.equal(r.inputTokens,60);assert.equal(r.status,'counted');assert.equal(calls[1].body.content,'model-rendered-prompt');
 await assert.rejects(countTokenBudget({...input,contextTokens:99}),e=>e.code==='input_budget_exceeded');
 await assert.rejects(countTokenBudget({...input,modelDigest:'changed'}),/tokenizer_model_mismatch/);
 process.env.ACP_OLLAMA_TOKENIZER_URL='https://example.com';await assert.rejects(countTokenBudget(input),/invalid_tokenizer_target/);
});
test('deduplicating shared question input preserves raw text and evidence/context ID groups',()=>{
 const {deduplicateDialoguePayload}=tsLoader()('lib/ai/shared-dialogue-view.ts');
 const row={id:'u1',text:'後から条件を訂正した原文',speaker:'elder'};
 const input={recent_context:[row],unprocessed_utterances:[row],shared_dialogue:{evidencePairs:[{contextUtteranceIds:['u0'],evidenceUtteranceIds:['u1']}]}};
 const out=deduplicateDialoguePayload(input);
 assert.equal(JSON.stringify(out).split(row.text).length-1,1);assert.equal(out.unprocessed_utterances[0].sourceRef,'u1');
 assert.deepEqual(out.shared_dialogue,input.shared_dialogue);assert.equal(input.recent_context[0].text,row.text);
 assert.throws(()=>deduplicateDialoguePayload([row,{...row,text:'違う原文'}]),/conflicting_prompt_source/);
});

test('long evidence aliases round-trip deterministically without modifying free text or aspect IDs',()=>{
 const {referenceCodec}=tsLoader()('lib/ai/reference-codec.ts');const id='long-original-utterance-123456789';
 const input={sources:[{id,text:id,speaker:'elder'}],dialogue_guards:{blockedEvidence:[id]},targetUtteranceIds:[id],item:{sourceUtteranceIds:[id],sourceAspectIds:['current_life_values']}};
 const codec=referenceCodec(input),encoded=codec.encode(input);assert.notEqual(encoded.sources[0].id,id);assert.equal(encoded.dialogue_guards.blockedEvidence[0],encoded.sources[0].id);assert.equal(encoded.sources[0].text,id);
 assert.deepEqual(codec.restore(encoded),input);assert.deepEqual(encoded.item.sourceAspectIds,input.item.sourceAspectIds);
 const schema={type:'string',enum:[id]};assert.deepEqual(codec.schema(schema).enum,[encoded.sources[0].id]);
 assert.equal(codec.restore({sourceUtteranceIds:['not-in-map']}).sourceUtteranceIds[0],'not-in-map');
});

test("minutes payload factors repeated original evidence without losing semantic values or metadata",()=>{
 const {compactMinutesPayload}=tsLoader()("lib/ai/minutes-payload.ts");const original="同じ根拠の原文です。";
 const row={sourceUtteranceId:"u1",evidence:original,value:original,speaker:"本人",condition:"できる間",isHistorical:false};
 const input={themes:[{evidence:[row,{...row,value:"意味として整理した内容"}]}]};const out=compactMinutesPayload(input);
 assert.equal(JSON.stringify(out).split(original).length-1,1);assert.equal(out.themes[0].evidence[0].valueTextRef,"u1");
 assert.equal(out.themes[0].evidence[1].value,"意味として整理した内容");assert.equal(out.themes[0].evidence[0].condition,row.condition);
 assert.equal(input.themes[0].evidence[0].evidence,original);
});

test("model-facing shared projection retains role, order and all raw speech without changing the archive",()=>{
 const {compactSharedPrompt}=tsLoader()("lib/ai/shared-prompt.ts"),{referenceCodec}=tsLoader()("lib/ai/reference-codec.ts");
 const id="long-original-utterance-abcdefgh",input={shared_dialogue:{version:{id:"version",revision:3,sourceFingerprint:"unchanged-in-archive"},sourceUtterances:[{id,ordinal:0,speaker:"elder",text:"あとで考えたい",createdAt:"timestamp",updatedAt:"timestamp",topicId:"selfhood"}],information:[{id:"information-revision-long",informationId:"logical-id",content:"検討保留",subjectSpeaker:"elder",evidencePairs:[{contextUtteranceIds:[],evidenceUtteranceIds:[id]}]}],history:[]}};
 const codec=referenceCodec(input),out=compactSharedPrompt(codec.encode(input));
 assert.equal(out.shared_dialogue.sourceUtterances[0].text,"あとで考えたい");assert.equal(out.shared_dialogue.sourceUtterances[0].speaker,"elder");assert.equal(out.shared_dialogue.sourceUtterances[0].ordinal,0);
 assert.equal(out.shared_dialogue.sourceUtterances[0].createdAt,undefined);assert.equal(input.shared_dialogue.sourceUtterances[0].createdAt,"timestamp");
 assert.equal(codec.restore({evidence_utterance_ids:[out.shared_dialogue.sourceUtterances[0].id]}).evidence_utterance_ids[0],id);
});
test("shared minutes send original speech once across context and aspect evidence",()=>{
 const {compactMinutesPayload}=tsLoader()("lib/ai/minutes-payload.ts");const text="同じ原文の文脈と根拠";
 const out=compactMinutesPayload({shared_dialogue:{sourceUtterances:[{id:"u1",speaker:"elder",text,ordinal:0}]},acp_minutes_input:{themes:[{aspects:[{evidence:[{sourceUtteranceId:"u1",evidence:text,value:text,speaker:"本人"}]}]}]}});
 assert.equal(JSON.stringify(out).split(text).length-1,1);assert.equal(out.shared_dialogue.sourceUtterances[0].evidenceTextRef,"u1");
});

test('a long request preserves the last correction up to exact-count rejection rather than truncating raw speech',async t=>{
 Object.assign(process.env,{ACP_OLLAMA_TOKENIZER_URL:'http://127.0.0.1:11435',ACP_OLLAMA_TOKENIZER_DIGEST:'digest'});
 const ending='最後の意思変更：重い作業だけ支援を希望する。',text='以前の対話原文。'.repeat(4000)+ending;let rendered;
 t.mock.method(globalThis,'fetch',async(url,options)=>{const body=JSON.parse(options.body);if(String(url).endsWith('apply-template')){assert.equal(body.messages[0].content,text);return Response.json({prompt:body.messages[0].content})}rendered=body.content;return Response.json({tokens:Array(9000).fill(1)})});
 await assert.rejects(countTokenBudget({messages:[{role:'user',content:text}],modelDigest:'digest',outputReservation:512,contextTokens:8192}),e=>e.code==='input_budget_exceeded'&&e.tokenBudget.inputTokens===9000);
 assert.equal(rendered,text);assert.ok(rendered.endsWith(ending));
});

test('shared question model input removes repeated timing metadata but keeps original records and dialogue order',()=>{
 const {compactSharedPrompt}=tsLoader()('lib/ai/shared-prompt.ts');const input={shared_dialogue:{sourceUtterances:[],information:[],history:[]},unprocessed_utterances:[{id:'u1',text:'最新の意思変更',speaker:'elder',created_at:'2026-01-01',start_ms:123,end_ms:456,topic_id:'care_support'}]};
 const out=compactSharedPrompt(input);assert.equal(out.unprocessed_utterances[0].text,'最新の意思変更');assert.equal(out.unprocessed_utterances[0].created_at,undefined);assert.equal(input.unprocessed_utterances[0].start_ms,123);assert.equal(out.unprocessed_utterances[0].topic_id,'care_support');
});
