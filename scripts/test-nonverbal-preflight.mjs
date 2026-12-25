import test from 'node:test';
import assert from 'node:assert/strict';
import {localAppOrigin,checkJson} from './nonverbal-evaluation/preflight.mjs';
test('preflight only accepts loopback app origins and fails closed without logging responses',async()=>{
 assert.equal(localAppOrigin('http://127.0.0.1:3012/'),'http://127.0.0.1:3012');
 for(const url of ['https://example.org','http://user:pass@127.0.0.1','http://127.0.0.1/private','http://localhost/?key=secret','file:///etc/hosts'])assert.throws(()=>localAppOrigin(url));
 const url='http://127.0.0.1:3012/health';let options;
 assert.deepEqual(await checkJson(url,v=>v.ready,async(_,o)=>{options=o;return Response.json({ready:true});}),{ready:true,status:200});assert.equal(options.redirect,'error');
 assert.deepEqual(await checkJson(url,v=>v.ready,async()=>Response.json({ready:false})),{ready:false,status:200});
 assert.deepEqual(await checkJson(url,v=>v.ready,async()=>{throw Error('postgresql://private:secret@host');}),{ready:false,status:null});
 assert.deepEqual(await checkJson(url,v=>v.ready,async()=>new Response('credentials',{status:503})),{ready:false,status:503});
});
