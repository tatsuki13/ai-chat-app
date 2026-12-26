import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {tsLoader} from './test-helpers/load-ts.mjs';
import {componentFunctions} from './test-helpers/component-functions.mjs';
const load=tsLoader();
const {translateUi,ENGLISH,topicPresentation}=load('lib/i18n/dictionary.ts');
const {LANGUAGE_STORAGE_KEY}=load('lib/i18n/language.ts');
const {localizeUi}=load('app/session/localized-ui.tsx');
const {DISCUSSION_TOPIC,DISCUSSION_TOPICS,getSubSlotDefinitions}=load('lib/acp-mvp.ts');

test('all existing theme, aspect and fixed question labels have English text without changing IDs',()=>{
 assert.equal(DISCUSSION_TOPICS.length,6);
 for(const value of [DISCUSSION_TOPIC.title,DISCUSSION_TOPIC.description]){
  assert.ok(ENGLISH[value],value);
  assert.equal(translateUi(value,'ja'),value);
  const html=renderToStaticMarkup(localizeUi(React.createElement('p',null,value),text=>translateUi(text,'en')));
  assert.doesNotMatch(html,/[ぁ-んァ-ヶ一-龠]/);
 }

 for(const topic of DISCUSSION_TOPICS){const frozen=JSON.stringify(topic);for(const value of [topic.title,topic.displayTitle,topic.introduction,topic.openingQuestion]){assert.ok(ENGLISH[value],value);assert.doesNotMatch(translateUi(value,'en'),/[ぁ-んァ-ヶ一-龠]/);}assert.equal(topicPresentation(topic,'ja').question,topic.openingQuestion);assert.equal(JSON.stringify(topic),frozen);}
 for(const slot of getSubSlotDefinitions())assert.ok(ENGLISH[slot.label],slot.label);
});
test('translation changes UI text and accessible names while preserving raw data, values, handlers and element identity',()=>{
 const handler=()=>{};
 const node=React.createElement('section',{key:'measurement'},React.createElement('button',{'aria-label':'マイクを接続しています',onClick:handler},'保存'),React.createElement('p',{'data-preserve-language':true},'保存'),React.createElement('input',{value:'保存',placeholder:'本文を入力してください。',readOnly:true}));
 const english=localizeUi(node,text=>translateUi(text,'en'));
 assert.equal(english.key,node.key);assert.equal(english.type,node.type);assert.equal(english.props.children[0].props.onClick,handler);
 const html=renderToStaticMarkup(english);assert.match(html,/Connecting microphones/);assert.match(html,/>Save</);assert.match(html,/data-preserve-language="true">保存/);assert.match(html,/value="保存"/);assert.match(html,/Enter the utterance text/);
 assert.equal(renderToStaticMarkup(localizeUi(node,text=>translateUi(text,'ja'))),renderToStaticMarkup(node));
});
test('compound labels, revisions and dynamic messages use the shared dictionary',()=>{
 assert.equal(translateUi('第12版','en'),'Revision 12');assert.equal(translateUi('入力 3','en'),'Input 3');assert.equal(translateUi('本人のPCマイク音量','en'),'Person computer microphone level');
 assert.equal(translateUi('今の生活で大切にしていること／趣味や楽しみ','en'),'What matters in your life today / Hobbies and sources of enjoyment');
 assert.match(translateUi('保留 の過去ログを呼び出しますか？現在の自動作成セッションが未使用なら破棄します。','en'),/^Load the previous log for 保留\?/);
});
test('researcher bootstrap is localized before the portal mounts, including safe Japanese fallback',async()=>{
 const {GET}=load('app/researcher-window/route.ts');
 const en=await GET(new Request('http://localhost/researcher-window?language=en')).text();assert.match(en,/<html lang="en">/);assert.match(en,/Waiting for the participant page/);assert.doesNotMatch(en,/[ぁ-んァ-ヶ一-龠]/);
 const invalid=await GET(new Request('http://localhost/researcher-window?language=%3Cscript%3E')).text();assert.match(invalid,/<html lang="ja">/);assert.ok(!invalid.includes('<script>'));
});
test('storage restores only after a Japanese initial render and keeps the language getter current',()=>{
 const state=[],deps=[];let cursor=0,effects=[];
 const memo=(fn,next)=>{const i=cursor++;if(!state[i]||!next?.every((x,j)=>Object.is(x,deps[i]?.[j]))){state[i]=fn();deps[i]=next;}return state[i];};
 const react={...React,useState(initial){const i=cursor++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=cursor++;return state[i]??(state[i]={current:initial});},useEffect(fn,next){const i=cursor++;if(deps[i]===undefined || !next?.every((x,j)=>Object.is(x,deps[i]?.[j]))){effects.push(fn);deps[i]=next;}},useMemo:memo,useCallback:(fn,next)=>memo(()=>fn,next)};
 const previous={localStorage:globalThis.localStorage,document:globalThis.document};const storage=new Map([[LANGUAGE_STORAGE_KEY,'en']]);globalThis.localStorage={getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)};globalThis.document={documentElement:{lang:''}};
 try{
  const module=tsLoader({react})('app/session/language-context.tsx');
  const render=()=>{cursor=0;effects=[];return module.LanguageProvider({children:null});};
  const initial=render();assert.equal(initial.props.value.language,'ja');const getter=initial.props.value.getLanguage;effects.forEach(fn=>fn());assert.equal(storage.get(LANGUAGE_STORAGE_KEY),'en');
  const restored=render();assert.equal(restored.props.value.language,'en');effects.forEach(fn=>fn());assert.equal(globalThis.document.documentElement.lang,'en');assert.equal(getter(),'en');
  restored.props.value.setLanguage('ja');render();effects.forEach(fn=>fn());assert.equal(getter(),'ja');assert.equal(storage.get(LANGUAGE_STORAGE_KEY),'ja');
 }finally{for(const[key,value]of Object.entries(previous)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});
test('English counterparts preserve explicit refusal, deferral and difficulty safeguards',()=>{
 const {responseBarrier}=load('lib/ai/question-policy.ts');
 for(const [text,kind]of[["I don't want to discuss this.",'declined'],['Please do not ask me about that.','declined'],['Not now.','held'],["I'm not ready to decide.",'held'],["I don't know.",'difficulty'],["I can't put it into words.",'difficulty']])assert.equal(responseBarrier(text),kind,text);
 assert.equal(responseBarrier('I enjoy gardening.'),null);
});
test('English theme guidance updates while a Japanese question already in progress retains its language',()=>{
 const englishLoad=tsLoader({react:{...React,useState:initial=>React.useState(initial==='ja'?'en':initial)}});
 const {LanguageProvider}=englishLoad('app/session/language-context.tsx');
 const {PromptPanel}=englishLoad('app/session/session-ui.tsx');
 const topic=DISCUSSION_TOPICS[0];
 const html=renderToStaticMarkup(React.createElement(LanguageProvider,null,React.createElement(PromptPanel,{prompt:{title:'AI質問',body:topic.openingQuestion,topicIntroduction:topic.introduction,tone:'question',contentLanguage:'ja'},topicTitle:'今の暮らし',topicIntroduction:topic.introduction,topicIndex:1,topicCount:6,aiSpeechActive:false})));
 assert.match(html,/Theme introduction/);assert.match(html,/AI question/);assert.ok(html.includes(topic.openingQuestion));assert.ok(html.includes(topicPresentation(topic,'en').introduction));assert.ok(!html.includes(topic.introduction));assert.ok(!html.includes(topicPresentation(topic,'en').question));assert.ok(!html.includes('テーマ提示'));
});
test('theme guidance survives Japanese-English-Japanese switches and subsequent topic actions',()=>{
 let language='ja';
 const localizedLoad=tsLoader({'app/session/language-context.tsx':{useLanguage:()=>({t:text=>translateUi(text,language)})}});
 const {PromptPanel}=localizedLoad('app/session/session-ui.tsx');
 const builders=componentFunctions('app/session/page.tsx',['createOpeningPrompt','createTopicTransitionPrompt'],{DISCUSSION_TOPICS,topicPresentation});
 for(const topic of DISCUSSION_TOPICS){
  // The retained prompt was accepted in English, even after returning to Japanese.
  const accepted=topicPresentation(topic,'en');
  const prompt=(topic===DISCUSSION_TOPICS[0]?builders.createOpeningPrompt:builders.createTopicTransitionPrompt)(topic,'en');
  const frozen=JSON.stringify(prompt);
  for(const target of ['ja','en','ja','en']){
   language=target;
   const html=renderToStaticMarkup(React.createElement(PromptPanel,{prompt,topicTitle:topic.displayTitle,topicIntroduction:topic.introduction,topicIndex:1,topicCount:6,aiSpeechActive:false}));
   const expected=topicPresentation(topic,target).introduction;
   const previous=topicPresentation(topic,target==='ja'?'en':'ja').introduction;
   assert.ok(html.includes(expected),`${topic.id}: ${target}`);
   assert.ok(!html.includes(previous),`${topic.id}: stale guidance in ${target}`);
   assert.ok(html.includes(accepted.question),'accepted question and its speech keep the same text');
   assert.equal(JSON.stringify(prompt),frozen);
  }
 }
 // Exercise the actual page's prop expression rather than a pretranslated fixture.
 const page=fs.readFileSync('app/session/page.tsx','utf8');
 assert.match(page,/<SharedPromptPanel\s[\s\S]*?topicIntroduction=\{currentTopic\.introduction\}/);
});
test('imported camera states translate in both directions without changing operational state',()=>{
 const {cameraStatusLabel}=load('lib/client/nonverbal/session-status.ts');
 const states=[null,{capture:'starting'},{capture:'running'},{save:'saving'},{save:'saved'},{save:'failed'},{error:true}];
 for(const value of states){
  const state=value?{sessionId:'camera-session',...value}:null;
  const frozen=JSON.stringify(state),label=cameraStatusLabel(state,'camera-session');
  for(const language of ['ja','en','ja']){
   const html=renderToStaticMarkup(localizeUi(React.createElement('p',null,label),text=>translateUi(text,language)));
   if(language==='en')assert.doesNotMatch(html,/[ぁ-んァ-ヶ一-龠]/,label);
   else assert.ok(html.includes(label));
  }
  assert.equal(JSON.stringify(state),frozen);
 }
});
test('all Japanese interface literals in participant, researcher and measurement panels have dictionary entries',async()=>{
 const ts=await import('typescript');
 const files=['app/session/page.tsx','app/session/session-ui.tsx','app/session/researcher-window.tsx','app/session/researcher-information-monitor.tsx','app/session/stereo-microphone-panel.tsx','app/session/nonverbal-performance-panel.tsx','app/session/nonverbal-session-panel.tsx','app/session/participant-id-input.tsx','app/nonverbal-test/nonverbal-test.tsx','app/nonverbal-test/nod-panel.tsx','app/nonverbal-test/face-overlays.tsx'];
 const missing=[];
 for(const file of files){const ast=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);function walk(node){if((ts.isStringLiteralLike(node)||ts.isJsxText(node))&&/[ぁ-んァ-ヶ一-龠]/.test(node.text)){const text=node.text.trim().replace(/\s+/g,' ');if(ENGLISH[text]===undefined)missing.push({file,text});}ts.forEachChild(node,walk);}walk(ast);}
 assert.deepEqual(missing,[]);
});
