import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {safeRequest,loopbackAddress,summarizeNetlog,denyProxy} from './nonverbal-evaluation/browser-network.mjs';
const origin='http://127.0.0.1:3012';
test('network summaries omit credentials, query strings and external or unknown paths',()=>{
 assert.deepEqual(safeRequest(`${origin}/nonverbal/face_landmarker.task?secret=private`,origin),{origin,path:'/nonverbal/face_landmarker.task'});
 assert.deepEqual(safeRequest('https://user:password@example.org/private-person/path?token=secret',origin),{origin:'https://example.org',path:'[path omitted]'});
 assert.deepEqual(safeRequest(`${origin}/session?sessionId=private`,origin),{origin,path:'[path omitted]'});
 for(const url of [undefined,'not a URL','data:image/png;anything','file:///private'])assert.equal(safeRequest(url,origin),null);
});
test('only explicit valid loopback connection endpoints count as local',()=>{
 for(const address of ['127.0.0.1:3012','127.0.0.2:9','[::1]:3000'])assert.equal(loopbackAddress(address),true);
 for(const address of ['127.999.1.1:80','127.0.0.1.example:80','1.1.1.1:443','[2001:db8::1]:443','localhost:80','127.0.0.1:99999','127.0.0.1:0','private'])assert.equal(loopbackAddress(address),false);
});
test('NetLog URL and TCP/UDP scopes remain separate and observed external attempts are retained',()=>{
 const raw={constants:{logEventTypes:{URL_REQUEST:1,TCP_CONNECT_ATTEMPT:2,UDP_CONNECT:3}},events:[{type:1,params:{url:`${origin}/nonverbal/manifest.json?key=private`}},{type:1,params:{url:'https://example.org/opaque-private-path?key=private'}},{type:2,params:{address:'127.0.0.1:3012'}},{type:3,params:{address:'1.1.1.1:443'}}]};
 const r=summarizeNetlog(raw,origin);assert.deepEqual(r.externalHttpOrigins,['https://example.org']);assert.deepEqual(r.tcpConnectAddresses,['127.0.0.1:3012']);assert.deepEqual(r.udpConnectAddresses,['1.1.1.1:443']);assert.doesNotMatch(JSON.stringify(r),/private|key=/);assert.throws(()=>summarizeNetlog({},origin));
});
test('owned loopback proxy rejects HTTP and CONNECT instead of forwarding', {timeout:5000},async()=>{
 const proxy=await denyProxy();
 try{
  const ordinary=await new Promise((resolve,reject)=>{const req=request(proxy.origin,{path:'http://unavailable.invalid/'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});assert.equal(ordinary,403);
  const tunnel=await new Promise((resolve,reject)=>{const req=request(proxy.origin,{method:'CONNECT',path:'unavailable.invalid:443'});req.on('connect',(res,socket)=>{socket.destroy();resolve(res.statusCode);});req.on('error',reject);req.end();});assert.equal(tunnel,403);assert.equal(proxy.count(),2);
 }finally{await proxy.close();}
});


test('UDP connect-only probes stay separate from observed sends and unknown destination sends',()=>{
 const types={UDP_CONNECT:1,UDP_BYTES_SENT:2,UDP_BYTES_RECEIVED:3},source={id:1,type:100};
 const r=summarizeNetlog({constants:{logEventTypes:types},events:[{type:1,source,params:{address:'[2001:db8::1]:443'}},{type:2,source:{id:2,type:100},params:{byte_count:12}},{type:2,source:{id:2,type:100},params:{}},{type:3,source,params:{byte_count:8}}]},origin);
 assert.deepEqual(r.udpSockets,[{address:'[2001:db8::1]:443',sendEvents:0,knownBytesSent:0,unknownSendSizes:0,receiveEvents:1,knownBytesReceived:8},{address:null,sendEvents:2,knownBytesSent:12,unknownSendSizes:1,receiveEvents:0,knownBytesReceived:0}]);
 const unknown=summarizeNetlog({constants:{logEventTypes:types},events:[{type:1,params:{address:'127.0.0.1:53'}},{type:2,params:{byte_count:12}}]},origin);assert.equal(unknown.udpSockets[1].address,null);assert.equal(unknown.udpSockets[1].sendEvents,1);
});
