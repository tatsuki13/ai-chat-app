import assert from 'node:assert/strict';
import {test} from 'node:test';
import {tsLoader} from './test-helpers/load-ts.mjs';
const acp=tsLoader()('lib/acp-mvp.ts');
const empty=()=>({currentThought:null,background:null,conditions:[],uncertainties:[],tensions:[],confirmationNeeded:[]});
function fixture(text,speaker='本人'){
 const input={title:'記録',recordType:'acp_discussion_record_input',themes:[{theme_id:'selfhood',title:'自分らしさ',aspects:[{
 aspect_id:'self_determination',label:'自分で選ぶ',priority:'core',status:'filled',evidence:[{value:text,evidence:text,speaker,sourceUtteranceId:'u1'}]}]}]};
 const base=acp.buildACPMinutesFromStructuredInput(input);
 const item=(text,ids=['u1'])=>({text,sourceUtteranceIds:ids,sourceAspectIds:['self_determination']});
 const run=(text,ids)=>acp.validateACPMinutes({...base,narratives:{selfhood:{...empty(),uncertainties:[item(text,ids)]}}},input);
 return{input,base,item,run};
}
test('explicit deferral survives paraphrase but refusal alone, generated-only and caregiver-only uncertainty do not',()=>{
 for(const original of ['今は決められないので、あとで考えたいです。','後日検討したいです。','今は話したくありませんが、後で考えたいです。']){
 const f=fixture(original);assert.equal(f.run('現時点では判断を下せず、後日検討したいと考えている。').narratives.selfhood.uncertainties.length,1);
 }
 const both=fixture('今は話したくありませんが、後で考えたいです。');
 const bothResult=acp.validateACPMinutes({...both.base,narratives:{selfhood:{...empty(),conditions:[both.item('この話題は今は回答したくないと考えている。')],uncertainties:[both.item('結論は後日検討したいと考えている。')]}}},both.input);
 assert.equal(bothResult.narratives.selfhood.conditions.length,1);assert.equal(bothResult.narratives.selfhood.uncertainties.length,1);
 for(const [original,speaker] of [['今は話したくありません。','本人'],['自分で服を選びたいです。','本人'],['今は決められませんか。','家族'],['以前は迷っていたが、今はもう決めました。','本人']]){
 const f=fixture(original,speaker);assert.equal(f.run('まだ決めていないため、後日検討したい。').narratives.selfhood.uncertainties.length,0);
 }
});
test('one unknown ID rejects the whole sentence and diagnostics identify indexed field without raw text',()=>{
 const f=fixture('後で考えたいです。');const raw={...f.base,narratives:{selfhood:{...empty(),uncertainties:[f.item('private-participant-marker',['u1','typo'])]}}};
 const d=acp.diagnoseACPMinutes(raw,f.input);assert.deepEqual(d,[{path:'narratives.selfhood.uncertainties[0]',rule:'unknown_evidence'}]);assert.doesNotMatch(JSON.stringify(d),/private-participant-marker/);
 const validated=acp.validateACPMinutes(raw,f.input);assert.equal(validated.narratives.selfhood.uncertainties.length,0);
 const summary={...f.base,overall_summary:{core_values:[f.item('private-participant-marker',['u1','typo'])],cross_theme_connections:[],undecided_things:[]}};
 assert.equal(acp.validateACPMinutes(summary,f.input).overall_summary.core_values.length,0);
});
test('aspect mismatch and unsupported strength are diagnosed rather than silently retained',()=>{
 const f=fixture('一日の服装を自分で選びたいです。');const raw={narratives:{selfhood:{...empty(),currentThought:{...f.item('自身の選択を大切にしている。'),sourceAspectIds:['not_decided']}}}};
 assert.equal(acp.diagnoseACPMinutes(raw,f.input)[0].rule,'evidence_aspect_mismatch');
 raw.narratives.selfhood.currentThought=f.item('自分で選ぶという強い希望がある。');assert.equal(acp.diagnoseACPMinutes(raw,f.input)[0].rule,'unsupported_intensity');
});
test('generated reference annotations reject the whole sentence while literal source notation is preserved',()=>{
 for(const suffix of [' [r1, r2]',' (r1)',' (sourceUtteranceIds: ["r1"])']){
  const f=fixture('服装を自分で選びたいです。');
  const raw={...f.base,narratives:{selfhood:{...empty(),currentThought:f.item('自身で服装を選ぶことを希望している。'+suffix)}}};
  assert.equal(acp.diagnoseACPMinutes(raw,f.input)[0].rule,'inline_reference_marker');
  assert.equal(acp.validateACPMinutes(raw,f.input).narratives.selfhood.currentThought,null);
 }
 const f=fixture('資料の[r1]を見ながら自分で選びたい。');
 const raw={narratives:{selfhood:{...empty(),currentThought:f.item('資料の[r1]を参照して選択したいと考えている。')}}};
 assert.equal(acp.diagnoseACPMinutes(raw,f.input).length,0);
});
test('consultation and proxy roles use the original undecided detail, without inventing a role',()=>{
 const input={title:'記録',recordType:'acp_discussion_record_input',themes:[{theme_id:'proxy_decision_support',title:'相談相手',aspects:[
 {aspect_id:'trusted_person',label:'相談相手',priority:'core',status:'filled',evidence:[{value:'娘に相談してほしい。',speaker:'本人',sourceUtteranceId:'u1'}]},
 {aspect_id:'not_decided',label:'未定',priority:'core',status:'filled',evidence:[{value:'代理で決めてもらう人はまだ一人に決めていない。',speaker:'本人',sourceUtteranceId:'u2'}]},]}]};
 const m=acp.renderACPMinutesMarkdown(acp.buildACPMinutesFromStructuredInput(input));
 assert.match(m,/娘に相談/);assert.match(m,/代理で決めてもらう人はまだ一人に決めていない/);assert.doesNotMatch(m,/まだ特定の人を決めていない。/);
});

test('overall undecided summary also requires elder source support and cross-theme links require matching evidence',()=>{
 const f=fixture('自分で服を選びたいです。');
 const raw={...f.base,overall_summary:{core_values:[],cross_theme_connections:[],undecided_things:[f.item('まだ決めていない。')]}};
 assert.equal(acp.diagnoseACPMinutes(raw,f.input)[0].rule,'uncertainties_unsupported');assert.equal(acp.validateACPMinutes(raw,f.input).overall_summary.undecided_things.length,0);
 raw.overall_summary={core_values:[],undecided_things:[],cross_theme_connections:[{...f.item('本人の選択を大切にする。'),relatedThemes:['care_support']}]};
 assert.equal(acp.diagnoseACPMinutes(raw,f.input)[0].rule,'connection_theme_mismatch');
 raw.overall_summary.cross_theme_connections[0].relatedThemes=['selfhood'];assert.equal(acp.diagnoseACPMinutes(raw,f.input).length,0);
});
