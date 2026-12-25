import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {isIP} from 'node:net';
import {localAppOrigin} from './preflight.mjs';
const unique=items=>[...new Map(items.map(item=>[JSON.stringify(item),item])).values()];
const loopbackHost=host=>host==='localhost'||host==='[::1]'||isIP(host)===4&&host.startsWith('127.');
export function safeRequest(url,appOrigin){
 try{const u=new URL(url);if(!['http:','https:','ws:','wss:'].includes(u.protocol))return null;
  const allowed=u.origin===appOrigin&&(/^\/_next\/static\//.test(u.pathname)||/^\/nonverbal\//.test(u.pathname)||['/nonverbal-test','/api/researcher/session','/favicon.ico'].includes(u.pathname));
  return {origin:u.origin,path:allowed?u.pathname:'[path omitted]'};
 }catch{return null;}
}
export function loopbackAddress(address){
 const found=String(address).match(/^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);if(!found)return false;
 const host=found[1]||found[2],port=Number(found[3]);return port>0&&port<=65535&&(host==='::1'||isIP(host)===4&&host.startsWith('127.'));
}
export function summarizeNetlog(raw,appOrigin){
 if(!Array.isArray(raw?.events)||!raw?.constants?.logEventTypes)throw Error('Invalid NetLog');
 const types=Object.fromEntries(Object.entries(raw.constants.logEventTypes).map(([name,id])=>[id,name])),urls=[],tcp=[],udp=[],udpSockets=new Map();
 for(const event of raw.events){
  const url=safeRequest(event.params?.url,appOrigin);if(url)urls.push(url);
  if(types[event.type]==='TCP_CONNECT_ATTEMPT'&&typeof event.params?.address==='string')tcp.push(event.params.address);
  if(types[event.type]==='UDP_CONNECT'&&typeof event.params?.address==='string')udp.push(event.params.address);
  const name=types[event.type];
  if(['UDP_CONNECT','UDP_BYTES_SENT','UDP_BYTES_RECEIVED'].includes(name)){
   const key=Number.isInteger(event.source?.type)&&Number.isInteger(event.source?.id)?`${event.source.type}:${event.source.id}`:Symbol();
   let socket=udpSockets.get(key);if(!socket){socket={address:null,sendEvents:0,knownBytesSent:0,unknownSendSizes:0,receiveEvents:0,knownBytesReceived:0};udpSockets.set(key,socket);}
   if(name==='UDP_CONNECT'&&typeof event.params?.address==='string')socket.address=event.params.address;
   if(name==='UDP_BYTES_SENT'){socket.sendEvents++;if(Number.isFinite(event.params?.byte_count)&&event.params.byte_count>=0)socket.knownBytesSent+=event.params.byte_count;else socket.unknownSendSizes++;}
   if(name==='UDP_BYTES_RECEIVED'){socket.receiveEvents++;if(Number.isFinite(event.params?.byte_count)&&event.params.byte_count>=0)socket.knownBytesReceived+=event.params.byte_count;}
  }
 }
 return {urlObservationCount:urls.length,urls:unique(urls),tcpConnectAddresses:unique(tcp),udpConnectAddresses:unique(udp),udpSockets:[...udpSockets.values()],externalHttpOrigins:unique(urls.map(u=>u.origin).filter(o=>!loopbackHost(new URL(o).hostname)))};
}
export function restrictedBrowserArgs(){
 return ['--disable-quic','--host-resolver-rules=MAP * ^NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1'];
}
export async function denyProxy(){
 let denied=0;const server=createServer((_req,res)=>{denied++;res.writeHead(403);res.end();});
 server.on('connect',(_req,socket)=>{denied++;socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 return {origin:`http://127.0.0.1:${server.address().port}`,count:()=>denied,close:()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);})};
}
async function main(){
 const opts={};for(let i=2;i<process.argv.length;i+=2){const k=process.argv[i];if(!['--mode','--out','--app-origin','--playwright-module','--chrome'].includes(k)||!process.argv[i+1]||Object.hasOwn(opts,k))throw Error('Invalid arguments');opts[k]=process.argv[i+1];}
 const mode=opts['--mode'],origin=localAppOrigin(opts['--app-origin']||'http://127.0.0.1:3012');
 if(!['baseline','camera','camera-proxy','camera-restricted'].includes(mode)||!opts['--out']||!opts['--playwright-module'])throw Error('Use --mode baseline|camera|camera-proxy|camera-restricted --out FILE --playwright-module /path/to/playwright/index.mjs [--app-origin URL] [--chrome FILE]');
 if(mode!=='baseline'&&!process.env.NONVERBAL_RESEARCHER_KEY)throw Error('NONVERBAL_RESEARCHER_KEY is required for camera modes');
 process.umask(0o077);const dir=await mkdtemp(join(tmpdir(),'nonverbal-network-')),netlog=join(dir,'netlog.json');
 let browser,proxy,report,phase='launch';const requests=[],workers=[],pageErrors=[];
 try{
  const {chromium}=await import(pathToFileURL(resolve(opts['--playwright-module'])).href);
  if(['camera-proxy','camera-restricted'].includes(mode))proxy=await denyProxy();
  const args=['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',`--log-net-log=${netlog}`,'--net-log-capture-mode=Default',...(proxy?[`--proxy-server=${proxy.origin}`,'--proxy-bypass-list=localhost;127.0.0.1;[::1]']:[]),...(mode==='camera-restricted'?restrictedBrowserArgs():[])];
  const context=await chromium.launchPersistentContext(join(dir,'profile'),{executablePath:opts['--chrome']||'/usr/bin/google-chrome',headless:true,args});
  browser=context.browser();const version=browser.version();
  context.on('request',req=>{const u=safeRequest(req.url(),origin);if(u)requests.push({...u,type:req.resourceType(),method:req.method()});});
  if(mode!=='baseline')await context.addInitScript(()=>{
   const probe=window.__nvNetworkProbe={frames:0,workerCreated:0,workerTerminated:0,constraints:[],tracks:[]},NativeWorker=window.Worker;
   window.Worker=class extends NativeWorker{constructor(...args){super(...args);probe.workerCreated++;this.addEventListener('message',e=>{if(e.data?.type==='frame')probe.frames++;});}terminate(){probe.workerTerminated++;return super.terminate();}};
   const getUserMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
   navigator.mediaDevices.getUserMedia=async constraints=>{probe.constraints.push({audio:constraints.audio,videoRequested:!!constraints.video});const stream=await getUserMedia(constraints);probe.tracks.push(...stream.getTracks());return stream;};
  });
  const page=context.pages()[0]||await context.newPage();page.on('worker',w=>workers.push(safeRequest(w.url(),origin)?.path||'[non-HTTP worker]'));page.on('pageerror',e=>pageErrors.push(e.name));
  let capture=null;
  if(mode==='baseline'){phase='baseline';await page.goto('about:blank');await new Promise(resolve=>setTimeout(resolve,20000));}
  else{
   phase='login';await page.goto(`${origin}/nonverbal-test`);await page.getByLabel('研究者キー（ログイン用パスワード）').fill(process.env.NONVERBAL_RESEARCHER_KEY);await page.getByRole('button',{name:'確認画面を開く',exact:true}).click();
   phase='camera';await page.getByRole('button',{name:'カメラを開始',exact:true}).click();await page.waitForFunction(()=>window.__nvNetworkProbe?.frames>=100,{},{timeout:60000});
   phase='stop';await page.getByRole('button',{name:'停止',exact:true}).click();
   capture=await page.evaluate(()=>{const p=window.__nvNetworkProbe;return {frames:p.frames,workerCreated:p.workerCreated,workerTerminated:p.workerTerminated,constraints:p.constraints,tracks:p.tracks.map(t=>({kind:t.kind,readyState:t.readyState})),videoDetached:document.querySelector('video')?.srcObject===null};});
   await page.getByRole('button',{name:'ログアウト',exact:true}).click();await page.getByRole('button',{name:'確認画面を開く',exact:true}).waitFor();
  }
  phase='netlog';await browser.close();browser=null;if((await stat(netlog)).size>32*1024*1024)throw Error('NetLog exceeds limit');
  const network=summarizeNetlog(JSON.parse(await readFile(netlog,'utf8')),origin),appExternalOrigins=unique(requests.map(r=>r.origin).filter(o=>!loopbackHost(new URL(o).hostname)));
  const required=['manifest.json','face_landmarker.task','wasm/vision_wasm_internal.js','wasm/vision_wasm_internal.wasm','wasm/vision_wasm_nosimd_internal.js','wasm/vision_wasm_nosimd_internal.wasm'];
  report={version:'nonverbal-browser-network-0.3.0',generatedAt:new Date().toISOString(),mode,chrome:version,origin,syntheticInput:mode!=='baseline',additionalBrowserRestrictions:mode==='camera-restricted'?restrictedBrowserArgs():[],capture,workerPaths:unique(workers),browserRequests:unique(requests),network,appExternalOrigins,pageErrors,
   checks:{browserPageErrorsAbsent:pageErrors.length===0,appRequestsLoopbackOnly:appExternalOrigins.length===0,requiredAssetsObserved:mode==='baseline'?null:required.every(p=>requests.some(r=>r.path===`/nonverbal/${p}`)),fakeCaptureStopped:mode==='baseline'?null:!!capture&&capture.frames>=100&&capture.workerCreated>0&&capture.workerCreated===capture.workerTerminated&&capture.constraints.length>0&&capture.constraints.every(c=>c.audio===false)&&capture.tracks.length>0&&capture.tracks.every(t=>t.kind==='video'&&t.readyState==='ended')&&capture.videoDetached,tcpConnectionsLoopbackOnly:network.tcpConnectAddresses.length>0&&network.tcpConnectAddresses.every(loopbackAddress),noNonLoopbackUdpConnectObserved:network.udpConnectAddresses.every(loopbackAddress),noNonLoopbackOrUnknownUdpSendObserved:network.udpSockets.every(s=>s.sendEvents===0||s.address!==null&&loopbackAddress(s.address)),networkEventsObserved:network.urlObservationCount>0,noExternalHttpOriginsObserved:network.externalHttpOrigins.length===0},
   proxy:proxy?{mode:'loopback HTTP reject proxy; app loopback bypasses proxy',origin:proxy.origin,deniedRequests:proxy.count()}:null,
   limitations:['Isolated headless Chrome; camera modes use only fake video and never request audio. No real participants or images were recorded.','No role confirmation, DB recording, dialogue, ASR, Ollama or VOICEVOX path was exercised. Not full-session acceptance.','Playwright default flags suppress some browser background services. No app request interception or offline API was installed. Proxy mode deliberately rejects external HTTP(S); it does not prove the absence of attempted requests.','NetLog covers this browser process and Workers, not the server or the whole machine. TCP/UDP observations are separate; this is not an OS firewall or packet capture.','External URL paths, all query strings, headers, bodies, cookies, credentials, images, face data and transcripts are omitted. Raw NetLog and temporary profile are deleted.','No two-person precision, Mac compatibility or A/B/C performance claim is supported by this synthetic component observation.']};
 }catch(error){throw Error(`Browser network check failed at ${phase} (${error.name})`);}
 finally{try{if(browser)await browser.close();}finally{try{if(proxy)await proxy.close();}finally{await rm(dir,{recursive:true,force:true});}}}
 await writeFile(opts['--out'],JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({out:opts['--out'],mode,checks:report.checks,externalHttpOrigins:report.network.externalHttpOrigins}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});
