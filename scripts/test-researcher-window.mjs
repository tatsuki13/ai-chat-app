import test from 'node:test';import assert from 'node:assert/strict';
import {tsLoader} from './test-helpers/load-ts.mjs';
const load=tsLoader(),{watchCameraPage}=load('lib/client/nonverbal/camera-page.ts'),{cameraStatusLabel}=load('lib/client/nonverbal/session-status.ts');
function page(){const doc=new EventTarget();doc.hidden=false;doc.defaultView=new EventTarget();return doc;}
test('camera watches the research video document, not visibility of the participant page',()=>{
 const participant=page(),research=page();let stops=0;const unwatch=watchCameraPage(research,()=>stops++);
 participant.hidden=true;participant.dispatchEvent(new Event('visibilitychange'));participant.defaultView.dispatchEvent(new Event('pagehide'));assert.equal(stops,0);
 research.dispatchEvent(new Event('visibilitychange'));assert.equal(stops,0);research.hidden=true;research.dispatchEvent(new Event('visibilitychange'));assert.equal(stops,1);
 research.defaultView.dispatchEvent(new Event('pagehide'));assert.equal(stops,2);unwatch();research.dispatchEvent(new Event('visibilitychange'));research.defaultView.dispatchEvent(new Event('pagehide'));assert.equal(stops,2);
});
test('minimal participant status handles initialization and ignores stale sessions',()=>{
 assert.equal(cameraStatusLabel(null,undefined),'カメラ待機中');assert.equal(cameraStatusLabel(null,'s'),'カメラ待機中');assert.equal(cameraStatusLabel({sessionId:'old',error:true},'s'),'カメラ待機中');
 assert.equal(cameraStatusLabel({sessionId:'s',capture:'running'},'s'),'カメラ計測中');assert.equal(cameraStatusLabel({sessionId:'s',capture:'stopped',save:'saving'},'s'),'カメラ保存中');assert.equal(cameraStatusLabel({sessionId:'s',capture:'stopped',save:'saved'},'s'),'カメラ保存完了');assert.equal(cameraStatusLabel({sessionId:'s',capture:'running',save:'failed'},'s'),'カメラ要確認');
});
