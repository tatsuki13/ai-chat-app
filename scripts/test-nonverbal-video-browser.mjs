// Optional real Chromium check with synthetic canvas frames, an in-memory DB,
// and temporary local files. No camera, microphone, external network or app DB.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import webpackPackage from 'next/dist/compiled/webpack/webpack.js';
import { videoEnvironment } from './test-helpers/video-environment.mjs';
const moduleArg = process.argv.indexOf('--playwright-module');
if (moduleArg < 0 || !process.argv[moduleArg + 1]) throw new Error('Pass --playwright-module /absolute/path/to/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(resolve(process.argv[moduleArg + 1])).href);
const env = await videoEnvironment(), temporary = await mkdtemp(join(tmpdir(), 'acp-video-browser-'));
let server, browser;
try {
  const { sessionId, runId } = await env.seed();
  const entry = join(temporary, 'entry.js');
  await writeFile(entry, `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {CameraVideoRecorder} from ${JSON.stringify(resolve('lib/client/nonverbal/video-recorder.ts'))};
import {VideoReview} from ${JSON.stringify(resolve('app/admin/nonverbal/[sessionId]/video-review.tsx'))};
const {sessionId,runId}=window.seed; let videoRecorder, timer, stream, initial;
window.startSynthetic=()=>{const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;const context=canvas.getContext('2d');let frame=0;timer=setInterval(()=>{context.fillStyle='#244658';context.fillRect(0,0,640,360);context.fillStyle='white';context.font='28px sans-serif';context.fillText('Synthetic video: '+frame++,40,170);},33);stream=canvas.captureStream(30);initial=performance.now();videoRecorder=CameraVideoRecorder.start({runId,stream,time:at=>Math.round(10000+at-initial),notify:state=>window.videoState=state});};
window.stopSynthetic=async()=>{const closed=videoRecorder.close();clearInterval(timer);stream.getTracks().forEach(track=>track.stop());await closed;};
function App(){const [selection,select]=useState(null),[revision,refresh]=useState(0);return React.createElement(React.Fragment,null,React.createElement('button',{onClick:()=>refresh(value=>value+1)},'Reload recordings'),React.createElement('button',{onClick:()=>select({type:'event',id:'synthetic-nod',value:{runId,eventType:'nod',tStartMs:13500,tEndMs:14000}})},'Select synthetic nod'),React.createElement('button',{onClick:()=>select({type:'event',id:'unrecorded-nod',value:{runId:'unrecorded-run',eventType:'nod',tStartMs:13500,tEndMs:14000}})},'Select unrecorded nod'),React.createElement(VideoReview,{sessionId,selection,refreshKey:revision}));}
createRoot(document.getElementById('root')).render(React.createElement(App));
`);
  await new Promise((done, fail) => {
    const compiler = webpackPackage.webpack({ mode: 'production', entry, output: { path: temporary, filename: 'bundle.js' }, resolve: { extensions: ['.js', '.ts', '.tsx'], modules: [resolve('node_modules')] }, module: { rules: [{ test: /\.tsx?$/, use: resolve('scripts/test-helpers/video-browser-loader.cjs') }] }, optimization: { minimize: false }, performance: false });
    compiler.run((error, stats) => compiler.close(() => error || stats.hasErrors() ? fail(error || new Error(stats.toString({ all: false, errors: true }))) : done()));
  });
  const bundle = await readFile(join(temporary, 'bundle.js'));
  const stylesheet = await readFile('app/admin/nonverbal/[sessionId]/style.css');
  const rangeStatuses = [];
  server = createServer(async (incoming, outgoing) => {
    try {
      const host = incoming.headers.host, url = new URL(incoming.url, `http://${host}`);
      if (url.pathname === '/') {
        outgoing.setHeader('Set-Cookie', `${env.cookie}; Path=/; SameSite=Strict`);
        outgoing.end(`<!doctype html><html lang="ja"><head><meta charset="utf-8"><style>${stylesheet}</style></head><body class="nv-analysis-page"><div id="root"></div><script>window.seed=${JSON.stringify({ sessionId, runId })}</script><script src="/bundle.js"></script></body></html>`); return;
      }
      if (url.pathname === '/bundle.js') { outgoing.setHeader('Content-Type', 'text/javascript'); outgoing.end(bundle); return; }
      const match = /^\/api\/nonverbal\/(runs|sessions)\/([^/]+)\/(video(?:\/chunks|\/finish)?|videos)$/.exec(url.pathname);
      if (!match) { outgoing.writeHead(404); outgoing.end(); return; }
      const request = new Request(url, { method: incoming.method, headers: incoming.headers, ...(incoming.method === 'GET' ? {} : { body: Readable.toWeb(incoming), duplex: 'half' }) });
      const route = env.load(`app/api/nonverbal/${match[1]}/[id]/${match[3]}/route.ts`);
      const response = await route[incoming.method](request, { params: Promise.resolve({ id: match[2] }) });
      if (incoming.headers.range) rangeStatuses.push(response.status);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(outgoing); else outgoing.end();
    } catch { outgoing.writeHead(500); outgoing.end('test server failure'); }
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin); await page.waitForFunction(() => typeof window.startSynthetic === 'function');
  await page.evaluate(() => window.startSynthetic());
  await page.waitForFunction(() => window.videoState?.status === 'recording');
  await page.waitForFunction(() => window.videoState?.bytes > 0);
  // Collect enough real encoded frames to exercise a nonzero seek.
  await page.waitForTimeout(5000);
  await page.evaluate(() => window.stopSynthetic());
  const state = await page.evaluate(() => window.videoState); assert.equal(state.status, 'saved'); assert.ok(state.bytes > 1000);
  await page.getByText('Reload recordings', { exact: true }).click();
  await page.locator('video').waitFor(); await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
  await page.getByText('Select synthetic nod', { exact: true }).click();
  await page.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - .5) < .2);
  await page.getByRole('combobox', { name: '再生速度' }).selectOption('0.5');
  await page.getByRole('button', { name: '前後の映像を再生' }).click();
  await page.waitForFunction(() => document.querySelector('video').currentTime > 1 && document.querySelector('video').playbackRate === .5);
  await page.getByRole('slider', { name: '映像の位置（秒）' }).fill('4');
  await page.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - 4) < .3);
  await page.getByRole('button', { name: 'うなずきの前後に戻る' }).click();
  await page.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - .5) < .2);
  await page.getByRole('button', { name: '録画全体を自由に確認' }).click();
  await page.waitForFunction(() => document.querySelector('video').paused);
  await page.getByRole('slider', { name: '映像の位置（秒）' }).fill('4');
  await page.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - 4) < .3);
  const actual = await page.locator('video').evaluate(video => ({ duration: Number.isFinite(video.duration) ? video.duration : 'unknown', seekable: video.seekable.length }));
  await page.getByText('Select unrecorded nod', { exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('video') && document.body.textContent.includes('選択したうなずきの計測ランには録画がありません。'));
  assert.deepEqual(errors, []); assert.ok(rangeStatuses.includes(206));
  console.log(JSON.stringify({ result: 'passed', savedBytes: state.bytes, video: actual, rangeRequests: rangeStatuses.length, checks: ['synthetic MediaRecorder -> local file + DB', 'final bytes flushed before saved', 'real VideoReview selected-nod seek', 'half-speed playback', 'full-recording slider seek', 'authenticated range response', 'no fallback to footage from another run'] }, null, 2));
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  await env.close(); await rm(temporary, { recursive: true, force: true });
}
