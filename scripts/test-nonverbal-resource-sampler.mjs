import test from 'node:test';
import assert from 'node:assert/strict';
import {cpuTimeMs,parseProcesses,descendants,cpuPercent,stats} from './nonverbal-evaluation/resource-sampler.mjs';
test('resource sampling handles process trees, CPU intervals and missing values',()=>{
 assert.equal(cpuTimeMs('01:02.50'),62500);assert.equal(cpuTimeMs('1-02:03:04'),93784000);assert.throws(()=>cpuTimeMs('oops'));
 const rows=parseProcesses(' 10 1 00:00:02 100\n 11 10 00:00:01 200\n 12 11 00:00:00 300\n 20 1 00:00:00 50\n');assert.deepEqual(descendants(rows,[10]).map(r=>r.pid),[10,11,12]);assert.equal(rows[1].rssBytes,204800);
 assert.equal(cpuPercent({identity:'10:a',cpuMs:10},{identity:'10:a',cpuMs:2010},1000),200);assert.equal(cpuPercent({identity:'10:a',cpuMs:10},{identity:'10:b',cpuMs:20},1000),null);assert.equal(cpuPercent(null,rows[0],1000),null);
 assert.deepEqual(stats([null,NaN,0,10]),{count:2,min:0,median:0,p95:10,max:10});assert.equal(stats([]).p95,null);
});
