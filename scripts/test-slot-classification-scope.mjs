import test from 'node:test';
import assert from 'node:assert/strict';
import {tsLoader} from './test-helpers/load-ts.mjs';
const load=tsLoader(),{ollamaSlotClassificationOutputSchema}=load('lib/ai/acp-output-formats.ts'),{matchesLlmSchema}=load('lib/ai/provider.ts');
const schema=ollamaSlotClassificationOutputSchema({topicId:'current_life_values',subSlotIds:['daily_life','reason'],evidenceIds:['u1','u2']});
const classification={mainSlotId:'current_life_values',subSlotId:'reason',relevantMentionPresent:true,responsePresent:true,specificContentPresent:true,reasonPresent:true,conditionPresent:false,examplePresent:false,ambiguityPresent:false,conflictPresent:false,responseMeaning:'preference_expressed',evidenceType:'direct_elder_statement',evidenceUtteranceIds:['u1']};
test('classification schema accepts known scope and explicit unmatched IDs',()=>{
 assert.equal(matchesLlmSchema({classifications:[classification],unmatchedUtteranceIds:['u2']},schema),true);
 assert.equal(matchesLlmSchema({classifications:[],unmatchedUtteranceIds:['u1','u2']},schema),true);
});
test('local classifier format rejects invented IDs and wrong-parent sub-slots before accepting JSON',()=>{
 for(const patch of [{mainSlotId:'invented'},{mainSlotId:'selfhood'},{subSlotId:'other_topic_slot'},{evidenceUtteranceIds:['foreign']}])assert.equal(matchesLlmSchema({classifications:[{...classification,...patch}],unmatchedUtteranceIds:[]},schema),false);
 assert.equal(matchesLlmSchema({classifications:[],unmatchedUtteranceIds:['foreign']},schema),false);
 assert.throws(()=>ollamaSlotClassificationOutputSchema({topicId:'t',subSlotIds:[],evidenceIds:['u']}));
});
test('real classification request carries scoped grammar and preserves semantic acceptance checks',async()=>{
 let captured;const provider=load('lib/ai/provider.ts');
 const local=tsLoader({'lib/ai/provider.ts':{...provider,generateLlm:async request=>{captured=request;return {provider:'ollama',callId:'synthetic',content:JSON.stringify({classifications:[],unmatchedUtteranceIds:['u1']})};},logLlmValidation(){}}});
 const acp=local('lib/acp-mvp.ts'),topic=acp.DISCUSSION_TOPICS[0],{updateSlotStateBundleFromConversation}=local('lib/llm.ts');
 const result=await updateSlotStateBundleFromConversation({sessionId:'synthetic',currentTopic:topic.id,utterances:[{id:'u1',speaker:'elder',text:'毎朝散歩しています。',topic_id:topic.id}],slotStates:acp.createEmptySlotStates(),subSlotStates:acp.createEmptySubSlotStates()});
 const payload=JSON.parse(captured.messages[1].content);assert.deepEqual(payload.conversation_log,[{id:'u1',speaker:'elder',text:'毎朝散歩しています。'}]);assert.equal('currentSubSlotStates' in payload,false);assert.equal('session' in payload,false);assert.equal(captured.messages[1].content.includes('\n'),false);
 assert.equal(captured.operation,'slot_classification');assert.deepEqual(captured.ollamaSchema.properties.classifications.items.properties.mainSlotId.enum,[topic.id]);
 assert.deepEqual(captured.ollamaSchema.properties.unmatchedUtteranceIds.items.enum,['u1']);assert.deepEqual(result.debug.classifiedUtteranceIds,['u1']);
});

test('omitted IDs are still unprocessed even when the model returns valid scoped JSON',async()=>{
 const provider=load('lib/ai/provider.ts');
 const local=tsLoader({'lib/ai/provider.ts':{...provider,generateLlm:async()=>({provider:'ollama',callId:'synthetic',content:JSON.stringify({classifications:[],unmatchedUtteranceIds:['u2']})}),logLlmValidation(){}}});
 const acp=local('lib/acp-mvp.ts'),topic=acp.DISCUSSION_TOPICS[0],utterances=['u1','u2'].map(id=>({id,speaker:'elder',text:'今日は晴れです。',topic_id:topic.id}));
 const result=await local('lib/llm.ts').updateSlotStateBundleFromConversation({sessionId:'synthetic',currentTopic:topic.id,utterances,slotStates:acp.createEmptySlotStates(),subSlotStates:acp.createEmptySubSlotStates()});
 assert.deepEqual(result.debug.classifiedUtteranceIds,['u2']);assert.deepEqual(local('lib/ai/question-policy.ts').classifiedPrefix(utterances,result.debug.classifiedUtteranceIds),[]);
});

test('explicit local decisions require every known ID with boolean values',()=>{
 const scoped=ollamaSlotClassificationOutputSchema({topicId:'t',subSlotIds:['s'],evidenceIds:['u1','u2'],explicitDecisions:true});
 const body={classifications:[],unmatchedByUtteranceId:{u1:true,u2:false}};
 assert.equal(matchesLlmSchema(body,scoped),true);
 for(const decisions of [{u1:true},{u1:true,u2:'true'},{u1:true,u2:true,foreign:true}])assert.equal(matchesLlmSchema({...body,unmatchedByUtteranceId:decisions},scoped),false);
});
function localDecisionFixture(response){
 let captured;const provider=load('lib/ai/provider.ts');
 const local=tsLoader({'lib/ai/provider.ts':{...provider,getDialogueLlmTarget:()=>({provider:'ollama',model:'synthetic'}),generateLlm:async request=>{captured=request;return {provider:'ollama',callId:'synthetic',content:JSON.stringify(response)};},logLlmValidation(){}}});
 const acp=local('lib/acp-mvp.ts'),topic=acp.DISCUSSION_TOPICS[0],utterances=['actual-first-id','actual-second-id'].map(id=>({id,speaker:'elder',text:'今日は晴れです。',topic_id:topic.id}));
 return {local,topic,utterances,getCaptured:()=>captured,run:()=>local('lib/llm.ts').updateSlotStateBundleFromConversation({sessionId:'synthetic',currentTopic:topic.id,utterances,slotStates:acp.createEmptySlotStates(),subSlotStates:acp.createEmptySubSlotStates()})};
}
test('all explicit unmatched decisions resolve request-local short references to stored IDs',async()=>{
 const f=localDecisionFixture({classifications:[],unmatchedByUtteranceId:{u1:true,u2:true}}),r=await f.run(),request=f.getCaptured();
 assert.deepEqual(r.debug.classifiedUtteranceIds,['actual-first-id','actual-second-id']);assert.deepEqual(JSON.parse(request.messages[1].content).conversation_log.map(u=>u.id),['u1','u2']);
 assert.deepEqual(request.ollamaSchema.properties.unmatchedByUtteranceId.required,['u1','u2']);
});
test('false decisions without accepted evidence remain unprocessed and do not advance the prefix',async()=>{
 const f=localDecisionFixture({classifications:[],unmatchedByUtteranceId:{u1:false,u2:true}}),r=await f.run();
 assert.deepEqual(r.debug.classifiedUtteranceIds,['actual-second-id']);assert.deepEqual(f.local('lib/ai/question-policy.ts').classifiedPrefix(f.utterances,r.debug.classifiedUtteranceIds),[]);
});
test('omitted decisions or foreign references reject the response instead of filling in unmatched',async()=>{
 for(const body of [{classifications:[],unmatchedByUtteranceId:{u1:true}},{classifications:[],unmatchedByUtteranceId:{u1:true,u2:true,foreign:true}}]){
  const r=await localDecisionFixture(body).run();assert.equal(r.debug.summary.llmSucceeded,false);assert.deepEqual(r.debug.classifiedUtteranceIds,[]);
 }
});
test('candidate evidence uses exact reverse mapping and reviews excluded caregiver evidence without updating elder wishes',async()=>{
 const f=localDecisionFixture({classifications:[],unmatchedByUtteranceId:{u1:true,u2:true}});
 const sub=f.local('lib/acp-mvp.ts').getSubSlotDefinitions().find(d=>d.mainSlotId===f.topic.id);
 const candidate={...classification,mainSlotId:f.topic.id,subSlotId:sub.id,evidenceType:'caregiver_report_only',evidenceUtteranceIds:['u1']};
 const rejected=localDecisionFixture({classifications:[candidate],unmatchedByUtteranceId:{u1:false,u2:true}}),r=await rejected.run();
 assert.equal(r.debug.rejected.length,1);assert.deepEqual(r.debug.rejected[0].utteranceIds,['actual-first-id']);assert.equal(r.debug.rejected[0].reason,'non_elder_evidence');assert.deepEqual(r.debug.classifiedUtteranceIds,['actual-first-id','actual-second-id']);
 assert.deepEqual(r.debug.accepted,[]);assert.ok(r.subSlotStates.every(s=>s.evidenceUtteranceIds.length===0));
});
test('accepted local evidence returns stored IDs and never leaks request aliases into derived states',async()=>{
 const setup=localDecisionFixture({classifications:[],unmatchedByUtteranceId:{u1:true,u2:true}}),sub=setup.local('lib/acp-mvp.ts').getSubSlotDefinitions().find(d=>d.mainSlotId===setup.topic.id);
 const candidate={...classification,mainSlotId:setup.topic.id,subSlotId:sub.id,evidenceUtteranceIds:['u1']};
 const r=await localDecisionFixture({classifications:[candidate],unmatchedByUtteranceId:{u1:false,u2:true}}).run();
 assert.equal(r.debug.accepted.length,1);assert.deepEqual(r.debug.accepted[0].evidenceUtteranceIds,['actual-first-id']);assert.deepEqual(r.debug.classifiedUtteranceIds,['actual-first-id','actual-second-id']);
 assert.ok(r.subSlotStates.filter(s=>s.evidenceUtteranceIds.includes('actual-first-id')).length);assert.ok(r.subSlotStates.every(s=>!s.evidenceUtteranceIds.includes('u1')));
});
