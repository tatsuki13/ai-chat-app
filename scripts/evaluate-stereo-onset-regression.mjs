// Opt-in Japanese long-turn/quiet-turn check. Synthetic inputs, local inference only.
import { writeFile, readFile, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { StereoEnhancementEngine } from '../public/worklets/stereo-enhancement-core.mjs';
globalThis.WorkerGlobalScope = class {};
const { Rnnoise } = await import('@shiguredo/rnnoise-wasm');
const model = await Rnnoise.load();
const load = tsLoader();
const { StereoUtteranceSegmenter, DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');
const { DEFAULT_ENHANCEMENT_OPTIONS } = load('lib/client/stereo-mic/enhancement.ts');
const references = {
  long: '今日は、普段の暮らしについて少し長く話します。朝は七時ごろに起きて、窓を開けて外の天気を確かめます。晴れていれば朝食の後で近くの公園まで歩きます。公園では季節の花を見ながら、急がずに自分のペースで散歩します。雨の日には家で本を読んだり、写真を整理したりして過ごします。昼食の後は少し休み、午後には買い物に出かけることもあります。夕方になったら家族と一緒に夕食の支度をします。食事をしながら、その日にあった出来事や、明日の予定について話します。これからも、こうした毎日の時間を大切にしていきたいと思っています。',
  quiet: '今日は天気が良いので、近くの公園まで散歩に出かけます。',
};
function decode(buffer) {
  const view = new DataView(buffer); let rate, channels, bits, format, range;
  for (let pos = 12; pos + 8 <= buffer.byteLength;) {
    const tag = String.fromCharCode(...new Uint8Array(buffer, pos, 4)), length = view.getUint32(pos + 4, true);
    if (tag === 'fmt ') { format = view.getUint16(pos + 8, true); channels = view.getUint16(pos + 10, true); rate = view.getUint32(pos + 12, true); bits = view.getUint16(pos + 22, true); }
    if (tag === 'data') range = [pos + 8, length]; pos += 8 + length + length % 2;
  }
  if (format !== 1 || channels !== 1 || rate !== 48000 || bits !== 16 || !range) throw new Error('Expected mono 48kHz PCM16');
  return Float32Array.from({ length: range[1] / 2 }, (_, i) => view.getInt16(range[0] + i * 2, true) / 32768);
}
async function synthesize(text, speaker = 3) {
  const url = new URL('http://127.0.0.1:50021/audio_query'); url.searchParams.set('text', text); url.searchParams.set('speaker', String(speaker));
  const response = await fetch(url, { method: 'POST', redirect: 'error' }); if (!response.ok) throw new Error('Local synthesis query failed');
  const query = await response.json(); query.outputSamplingRate = 48000; query.outputStereo = false;
  const audio = await fetch(`http://127.0.0.1:50021/synthesis?speaker=${speaker}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query), redirect: 'error' });
  if (!audio.ok) throw new Error('Local synthesis failed'); return decode(await audio.arrayBuffer());
}
// Recognition POSTs have no persistence side effects. Match the live queue's
// bounded retries when the development server closes a reused connection.
async function recognize(form) {
 for (let attempt=1; attempt<=3; attempt++) {
  try {
   const response=await fetch('http://127.0.0.1:3000/api/transcribe-utterance',{method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(65000)});
   const result=await response.json();
   if(!response.ok) {
    if((response.status===429||response.status>=500)&&attempt<3){await delay(attempt*1000);continue;}
    throw new Error(result.error||'Local recognition failed');
   }
   return {...result,attempts:attempt};
  } catch(error) {
   if(!(error instanceof TypeError)||attempt===3)throw error;
   await delay(attempt*1000);
  }
 }
 throw new Error('Local recognition retry limit reached');
}
const normalize = text => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu, '');
function cer(reference, text) {
  const a = [...normalize(reference)], b = [...normalize(text)]; let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) { const next = [i + 1]; for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1))); row = next; }
  return row[b.length] / Math.max(1, a.length);
}

const texts = [references.quiet, '午後は家に戻って、家族とお茶を飲みながら明日の予定を相談します。', '朝は窓を開けて、外の景色を眺めながらゆっくりお茶を飲みます。'];
const audio = [await synthesize(texts[0], 3), await synthesize(texts[1], 2), await synthesize(texts[2], 3)];
const baseCore = await readFile('public/worklets/stereo-enhancement-core.mjs', 'utf8');
const folder = await mkdtemp(join(tmpdir(), 'stereo-onset-compare-'));
const baselineCore = baseCore.replace('MODEL_INPUT_GAIN = 4', 'MODEL_INPUT_GAIN = 1');
if (baselineCore === baseCore) throw new Error('Cannot build the reference model path');
await writeFile(join(folder, 'baseline.mjs'), baselineCore);
const { StereoEnhancementEngine: Baseline } = await import(pathToFileURL(join(folder, 'baseline.mjs')));
const rms = input => Math.sqrt(input.reduce((sum, x) => sum + x*x, 0) / input.length);
const trials = [
 { name:'quiet_original',indices:[0,null],levels:[.004,0],noise:.003,seed:17 },
 { name:'quiet_other_voice',indices:[null,1],levels:[0,.004],noise:.003,seed:31 },
 { name:'quiet_other_phrase',indices:[2,null],levels:[.0045,0],noise:.002,seed:47 },
 { name:'normal_left',indices:[0,null],levels:[.04,0],noise:.002,seed:17 },
 { name:'normal_right',indices:[null,1],levels:[0,.04],noise:.002,seed:31 },
 { name:'normal_simultaneous',indices:[0,1],levels:[.04,.04],noise:.002,seed:17 },
 { name:'unequal_simultaneous',indices:[0,1],levels:[.04,.0045],noise:.002,seed:17 },
 { name:'faint_bleed',indices:[0,0],levels:[.04,.0007],noise:.0003,seed:59,expectedEmptyRight:true },
 { name:'noise_only',indices:[null,null],levels:[0,0],noise:.003,seed:71 },
];
const thresholdArg = process.argv.find(value => value.startsWith('--threshold='));
const outputArg = process.argv.find(value => value.startsWith('--output='));
const output = outputArg?.slice(9) || '/tmp/stereo-onset-regression.json';
const activeDetection = thresholdArg ? { ...DEFAULT_DETECTION_SETTINGS, thresholdDb: { left: Number(thresholdArg.split('=')[1]), right: Number(thresholdArg.split('=')[1]) } } : DEFAULT_DETECTION_SETTINGS;
const results=[];
try {
 for(const trial of (process.argv.includes('--quiet-only') ? trials.slice(0,3) : trials)) {
  const length=Math.max(...trial.indices.map(index=>index===null?0:audio[index].length),48000)+96000;
  const inputs=trial.indices.map((index,channel)=>{
   let seed=trial.seed+channel*14;const scale=index===null?0:trial.levels[channel]/rms(audio[index]);
   return Float32Array.from({length},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return(index===null?0:(audio[index][i]??0)*scale)+(seed/2**32*2-1)*Math.sqrt(3)*trial.noise;});
  });
  const comparison={trial,results:{}};
  for(const [variant,Engine] of [['before',Baseline],['after',StereoEnhancementEngine]]) {
   const segments=[];
   const segmenter=new StereoUtteranceSegmenter({sampleRate:48000,mapping:{left:'elder',right:'caregiver'},settings:activeDetection,onSegment:item=>segments.push(item)});
   const engine=new Engine(model,DEFAULT_ENHANCEMENT_OPTIONS,frame=>segmenter.push(variant==='before'?{...frame,quietLeft:undefined,quietRight:undefined}:frame));
   for(let i=0;i<length;i+=2048)engine.push({firstFrame:i,left:inputs[0].slice(i,i+2048),right:inputs[1].slice(i,i+2048),sampleRate:48000});engine.finish();segmenter.close();
   const decoded=[];
   for(const segment of segments) {
    const form=new FormData();form.append('speaker',segment.speaker);form.append('audio',new Blob([segment.wav],{type:'audio/wav'}),segment.id+'.wav');
    const result=await recognize(form);
    decoded.push({channel:segment.channel,text:result.transcript,firstFrame:segment.firstFrame,endFrame:segment.endFrame,provider:result.provider,model:result.model,attempts:result.attempts,onsetEnhanced:segment.onsetEnhanced,wavSha256:createHash('sha256').update(new Uint8Array(segment.wav)).digest('hex')});
   }
   comparison.results[variant]=[0,1].map((index)=>{
    const channel=index?'right':'left',reference=trial.indices[index]===null||(index===1&&trial.expectedEmptyRight)?'':texts[trial.indices[index]];
    const text=decoded.filter(item=>item.channel===channel).map(item=>item.text).join('');
    return {channel,reference,text,cer:reference?cer(reference,text):null,falsePositive:!reference&&Boolean(text),segments:decoded.filter(item=>item.channel===channel)};
   });
  }
  results.push(comparison);
  console.log(JSON.stringify({name:trial.name,before:comparison.results.before.map(x=>({channel:x.channel,text:x.text,cer:x.cer,falsePositive:x.falsePositive})),after:comparison.results.after.map(x=>({channel:x.channel,text:x.text,cer:x.cer,falsePositive:x.falsePositive}))}));
  await writeFile(output,JSON.stringify({kind:'synthetic_onset_regression_not_hardware_guarantee',credit:['VOICEVOX:ずんだもん（ノーマル）','VOICEVOX:四国めたん（ノーマル）'],settings:DEFAULT_ENHANCEMENT_OPTIONS,detection:activeDetection,results},null,2)+'\n');
 }
 const ordinary = results.filter(item => ['normal_left','normal_right','normal_simultaneous'].includes(item.trial.name));
 const checks = {
  originalQuietPrefixRecovered: results[0].results.after[0].text.startsWith('今日は'),
  // A phonetic error in another voice is recorded separately. Gate every quiet
  // condition against its own baseline rather than require a particular spelling.
  quietRecognitionNoWorse: results.filter(item => item.trial.name.startsWith('quiet_')).every(item => item.results.before.every((before,i) => before.cer === null || item.results.after[i].cer <= before.cer)),
  ordinaryRecognitionPcmUnchanged: ordinary.every(item => item.results.before.every((before, i) => JSON.stringify(before.segments.map(segment => segment.wavSha256)) === JSON.stringify(item.results.after[i].segments.map(segment => segment.wavSha256)))),
  normalAndSimultaneousNoWorse: results.filter(item => /normal_|unequal_/.test(item.trial.name)).every(item => item.results.before.every((before,i) => before.cer === null || item.results.after[i].cer <= before.cer)),
  noNewFalsePositiveChannels: results.every(item => item.results.before.every((before,i) => !item.results.after[i].falsePositive || before.falsePositive)),
 };
 const target=output, report=JSON.parse(await readFile(target,'utf8'));
 report.observations={otherQuietPrefixRecovered:results[1].results.after[1].text.startsWith('午後')};
 report.checks=checks; report.baselineCoreSha256=createHash('sha256').update(baselineCore).digest('hex'); report.currentCoreSha256=createHash('sha256').update(baseCore).digest('hex');
 await writeFile(target,JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify({checks})); if(Object.values(checks).some(value=>!value))process.exitCode=1;
} finally { await rm(folder,{recursive:true,force:true}); }
