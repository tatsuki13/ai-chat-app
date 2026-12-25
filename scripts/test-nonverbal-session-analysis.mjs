import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {tsLoader} from './test-helpers/load-ts.mjs';
const load=tsLoader();
const {analyzeSession}=load('lib/nonverbal/session-analysis.ts');
const {DEFAULT_NOD_PARAMETERS}=load('lib/nonverbal/nod-detector.ts');
const {annotationInput,analysisSettings}=load('lib/nonverbal/analysis-protocol.ts');
const {toAnalysisCsv,csvCell}=load('lib/nonverbal/analysis-csv.ts');
const {plotPoints,sourceFingerprint}=load('lib/server/nonverbal/analysis.ts');
const pulse=JSON.parse(readFileSync('tests/fixtures/nonverbal/nod-v1.json','utf8')).cases.find(c=>c.name==='single-down-return').samples;
const settings={countUnit:'cycle',reactionWindowMs:15000,minimumCoveragePercent:80,runIds:[]};
const annotation=(targetType,targetId,payload,revision=1)=>({id:`a-${targetId}-${revision}`,sessionId:'s',targetType,targetId,revision,payload,researcherId:'fixture',createdAt:'2026-01-01T00:00:00.000Z'});
function fixture(){return {session:{id:'s',startedAt:'2026-01-01T00:00:00.000Z',dialogueStartedAt:'2026-01-01T00:00:00.000Z',endedAt:null,condition:'do-not-infer'},runs:[{id:'r',status:'completed',tStartMs:0,tEndMs:2900,stopReason:'user_stop',modelSha256:'fixture',clockSync:{uncertaintyMs:2},detectorParameters:{...DEFAULT_NOD_PARAMETERS,smoothingMs:0},samples:{elder:structuredClone(pulse),caregiver:structuredClone(pulse)}}],events:[{id:'theme-a',runId:'r',eventType:'theme_display',role:null,tStartMs:0,tEndMs:null,topicId:'a',topicIndex:0,playbackId:null,utteranceId:null,promptEventId:null,timeMethod:'screen_render',timingUncertaintyMs:2,status:'observed'},{id:'theme-b',runId:'r',eventType:'theme_display',role:null,tStartMs:1400,tEndMs:null,topicId:'b',topicIndex:1,playbackId:null,utteranceId:null,promptEventId:null,timeMethod:'screen_render',timingUncertaintyMs:2,status:'observed'}],utterances:[{id:'u',speaker:'caregiver',text:'Synthetic speech',startMs:900,endMs:1800,source:'local_voice',topicId:'a',topicIndex:0,updatedAt:'2026-01-01T00:00:00.000Z'}],annotations:[annotation('utterance','u',{label:'substantive',speaker:'caregiver',startMs:900,endMs:1800,timingQuality:'annotated'}),annotation('audio_window','audio',{label:'audio_available',speaker:'both',startMs:0,endMs:2900,timingQuality:'annotated'})]};}
test('session and themes use full source times, annotation and unioned listening intervals',()=>{
 const result=analyzeSession(fixture(),settings),elder=result.listening.session[0];
 assert.equal(elder.nodCount,1);assert.equal(elder.candidateListenerMs,900);assert.equal(elder.validListenerMs,900);assert.equal(elder.coveragePercent,100);assert.ok(Math.abs(elder.nodsPerMinute-60000/900)<1e-9);
 assert.deepEqual(result.listening.byTopic.map(t=>t.summaries[0].nodCount),[1,0]);
 assert.deepEqual(result.listening.byTopic.map(t=>t.summaries[0].validListenerMs),[500,400]);
 assert.equal(result.provenance[0].runId,'r');
});
test('missing speech classification or audio observation never becomes a verified zero rate',()=>{
 const source=fixture();source.annotations=[];const result=analyzeSession(source,settings);
 assert.equal(result.listening.session[0].nodsPerMinute,null);assert.equal(result.listening.session[0].coveragePercent,null);assert.equal(result.listening.session[0].quality.status,'audio_unobservable');assert.deepEqual(result.quality.unannotatedUtteranceIds,['u']);
 source.annotations=[fixture().annotations[1]];const withoutSpeech=analyzeSession(source,settings);assert.equal(withoutSpeech.listening.session[0].quality.status,'needs_annotation');
});
test('missing pose breaks a nod and detection calibration is excluded from coverage',()=>{
 const source=fixture();source.runs[0].samples.elder[13]={tMs:1300,pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'};
 const result=analyzeSession(source,settings);assert.equal(result.nods.filter(n=>n.role==='elder').length,0);
 assert.ok(result.camera.some(o=>o.role==='elder'&&!o.usable&&o.reason==='face_missing'));
 assert.ok(result.detection.some(o=>o.role==='elder'&&!o.usable&&o.reason==='calibrating'));
 assert.ok(result.listening.session[0].coveragePercent<100);
});
test('manual nod exclusions append to raw detection interpretation without mutating samples',()=>{
 const source=fixture(),first=analyzeSession(source,settings),id=first.nods.find(n=>n.role==='elder').sourceEventId,original=JSON.stringify(source.runs);
 source.annotations.push(annotation('event',id,{label:'exclude_nod'}));
 const excluded=analyzeSession(source,settings);assert.equal(excluded.listening.session[0].nodCount,0);assert.equal(excluded.nods.find(n=>n.role==='elder').excluded,true);assert.equal(JSON.stringify(source.runs),original);
 source.annotations.push(annotation('event',id,{label:'include_nod'},2));assert.equal(analyzeSession(source,settings).listening.session[0].nodCount,1);
});
test('AI audio reference uses actual ended proxy; human presentation uses annotated end',()=>{
 const source=fixture();const base=source.events[0];source.events.push({...base,id:'audio-start',eventType:'ai_audio_start',tStartMs:100,playbackId:'p',timeMethod:'audio_start_proxy',metadata:{presentationKind:'question'}},{...base,id:'audio-end',eventType:'ai_audio_end',tStartMs:500,playbackId:'p',timeMethod:'audio_ended_proxy',status:'completed'});
 source.annotations[0].payload.label='human_question';
 const result=analyzeSession(source,settings);assert.equal(result.presentations.find(p=>p.id==='audio-start').endMs,500);assert.equal(result.responses.presentations.find(p=>p.presentationId==='audio-start').referenceMs,500);assert.equal(result.responses.presentations.find(p=>p.presentationId==='human:u').referenceMs,1800);
 source.events.at(-1).status='cancelled';assert.equal(analyzeSession(source,settings).responses.presentations.find(p=>p.presentationId==='audio-start').roles[0].reactions[0].after.status,'not_evaluable');
 delete source.events.at(-2).metadata;assert.deepEqual(analyzeSession(source,settings).quality.unresolvedPresentationIds,['audio-start']);
});
test('multiple runs remain independent, overlap is flagged and cycle/bout mixtures are explicit',()=>{
 const source=fixture();source.runs.push({...structuredClone(source.runs[0]),id:'r2'});
 const result=analyzeSession(source,settings);assert.equal(result.listening.session[0].nodsPerMinute,null);assert.ok(result.listening.session[0].quality.overlappingRunIds.length);
 source.runs[1].detectorParameters.mergeWindowMs=0;assert.throws(()=>analyzeSession(source,{...settings,countUnit:'bout'}));
 assert.equal(analyzeSession(source,settings).settings.countUnit,'cycle');
 source.runs[0].status='running';assert.throws(()=>analyzeSession(source,settings));
 assert.throws(()=>analyzeSession(fixture(),{...settings,runIds:['foreign']}));
});
test('source fingerprint is order stable for object keys and changes with timing, text or annotation',()=>{
 const source=fixture(),original=sourceFingerprint(source,settings),reordered=structuredClone(source);reordered.runs[0].detectorParameters=Object.fromEntries(Object.entries(reordered.runs[0].detectorParameters).reverse());
 assert.equal(sourceFingerprint(reordered,settings),original);
 source.utterances[0].text='corrected text';assert.notEqual(sourceFingerprint(source,settings),original);
 assert.notEqual(sourceFingerprint(fixture(),{...settings,reactionWindowMs:10000}),original);
});
test('CSV keeps unavailable values empty, includes provenance and protects spreadsheet cells',()=>{
 const source=fixture();source.annotations=[];const result=analyzeSession(source,settings);
 const csv=toAnalysisCsv({sessionId:'=unsafe',revision:'revision',sourceHash:'hash',result},'summary');
 assert.ok(csv.includes("'=unsafe"));assert.ok(csv.includes('"audio_unobservable"'));assert.ok(csv.includes('"provenance"'));assert.ok(csv.endsWith('\r\n'));
 assert.equal(csvCell(null),'""');assert.equal(csvCell(0),'"0"');assert.equal(csvCell('a,"b"'),'"a,""b"""');
 const responses=toAnalysisCsv({sessionId:'s',revision:'revision',sourceHash:'hash',result},'responses');assert.ok(responses.includes('"reference_ms"'));assert.ok(responses.includes('"reaction_window_ms"'));
});
test('annotation input refuses inconsistent times, unknown labels and inappropriate target labels',()=>{
 const input={id:'a',targetType:'utterance',targetId:'u',expectedRevision:0,payload:{label:'substantive',speaker:'elder',startMs:0,endMs:1000,timingQuality:'annotated'}};
 assert.equal(annotationInput(input).payload.endMs,1000);
 assert.throws(()=>annotationInput({...input,payload:{...input.payload,endMs:0}}));assert.throws(()=>annotationInput({...input,targetType:'event'}));assert.throws(()=>analysisSettings({countUnit:'mixed'}));assert.throws(()=>analysisSettings({reactionWindowMs:0}));
});
test('downsampled views do not bridge missing bins and fine views return original points',()=>{
 const samples=Array.from({length:10000},(_,i)=>({tMs:i*100,pitch:Math.sin(i),yaw:Math.cos(i),roll:0,valid:true}));samples[123]={...samples[123],pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'};
 const reduced=plotPoints(samples,0,1000000);assert.equal(reduced.reduced,true);assert.ok(reduced.samples.length<=2400);assert.ok(reduced.samples.some(s=>!s.valid&&s.reason==='reduced_missing_bin'));
 const fine=plotPoints(samples,12000,13000);assert.equal(fine.reduced,false);assert.equal(fine.samples.find(s=>s.tMs===12300).reason,'face_missing');
});

test('timeline exposes selectable nods, speech and missing intervals without an invented connecting line',()=>{
 const source=fixture();source.runs[0].samples.elder[13]={tMs:1300,pitch:null,yaw:null,roll:null,valid:false,reason:'face_missing'};
 const result=analyzeSession(source,settings);const {AnalysisTimeline}=load('app/admin/nonverbal/[sessionId]/timeline.tsx');
 const plots=['elder','caregiver'].map(role=>({runId:'r',role,samples:source.runs[0].samples[role],reduced:false,maxSampleGapMs:250,pitchDownSign:1}));
 const html=renderToStaticMarkup(React.createElement(AnalysisTimeline,{events:source.events,utterances:source.utterances,result,plots,view:{startMs:0,endMs:2900},angle:'pitch',onSelect(){}}));
 assert.ok(html.includes('子世代のうなずき 1.10秒'));assert.ok(html.includes('親世代 欠測'));assert.ok(html.includes('nv-missing-hatch'));assert.ok(html.includes('role="button"'));assert.ok(!html.includes('NaN'));
});
test('unknown speakers withhold a first speech response and conflicting themes stay unassigned',()=>{
 const source=fixture();source.annotations[0].payload.speaker='unknown';source.events.push({...source.events[0],id:'conflicting',topicId:'different'});
 const result=analyzeSession(source,settings);assert.deepEqual(result.quality.ambiguousThemeTimes,[0]);assert.equal(result.themes[0].topicId,'b');
 const speech=result.responses.presentations[0].roles[0].reactions.find(r=>r.kind==='speech_start');assert.equal(speech.after.latencyMs,null);assert.equal(speech.after.status,'needs_annotation');
});
