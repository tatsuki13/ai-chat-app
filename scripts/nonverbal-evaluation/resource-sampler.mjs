import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,writeFile} from 'node:fs/promises';
import {cpus,platform,totalmem,freemem} from 'node:os';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const exec=promisify(execFile);
export function cpuTimeMs(value){
 const m=/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
 if(!m)throw Error('Invalid process CPU time');
 return ((Number(m[1]||0)*86400)+(Number(m[2]||0)*3600)+Number(m[3])*60+Number(m[4]))*1000;
}
export function parseProcesses(text){return text.trim().split('\n').filter(Boolean).map(line=>{
 const fields=line.trim().split(/\s+/);if(fields.length!==4)throw Error('Unexpected ps columns');
 const [pid,parent,cpu,rss]=fields;const row={pid:Number(pid),parent:Number(parent),cpuMs:cpuTimeMs(cpu),rssBytes:Number(rss)*1024};
 if(![row.pid,row.parent,row.rssBytes].every(Number.isFinite))throw Error('Invalid ps values');return row;
});}
export function descendants(rows,roots){const selected=new Set(roots);let changed=true;while(changed){changed=false;for(const row of rows)if(selected.has(row.parent)&&!selected.has(row.pid)){selected.add(row.pid);changed=true;}}return rows.filter(r=>selected.has(r.pid));}
export function cpuPercent(previous,current,elapsedMs){if(!previous||elapsedMs<=0||previous.identity!==current.identity||current.cpuMs<previous.cpuMs)return null;return (current.cpuMs-previous.cpuMs)/elapsedMs*100;}
export function stats(values){const ordered=values.filter(Number.isFinite).sort((a,b)=>a-b);const q=p=>ordered.length?ordered[Math.max(0,Math.ceil(p*ordered.length)-1)]:null;return {count:ordered.length,min:ordered[0]??null,median:q(.5),p95:q(.95),max:ordered.at(-1)??null};}
const systemCpu=()=>cpus().reduce((a,c)=>({idle:a.idle+c.times.idle,total:a.total+Object.values(c.times).reduce((x,y)=>x+y,0)}),{idle:0,total:0});
async function systemMemory(){
 if(platform()==='linux'){const text=await readFile('/proc/meminfo','utf8');const value=key=>Number(new RegExp(`^${key}:\\s+(\\d+)`,'m').exec(text)?.[1]??NaN)*1024;return {totalBytes:value('MemTotal'),availableBytes:value('MemAvailable'),swapUsedBytes:value('SwapTotal')-value('SwapFree')};}
 const {stdout}=await exec('sysctl',['-n','vm.swapusage']);const m=/used\s*=\s*([\d.]+)([KMG])/.exec(stdout);return {totalBytes:totalmem(),availableBytes:freemem(),swapUsedBytes:m?Number(m[1])*1024**({K:1,M:2,G:3}[m[2]]):null};
}
async function main(){
 const args=process.argv.slice(2),opts={};for(let i=0;i<args.length;i+=2){if(!['--condition','--pids','--seconds','--interval-ms','--out'].includes(args[i])||!args[i+1]||Object.hasOwn(opts,args[i]))throw Error('Use --condition A|B|C|tooling-smoke --pids PID,PID --seconds 1800 --out FILE [--interval-ms 1000]');opts[args[i]]=args[i+1];}
 const condition=opts['--condition'],roots=(opts['--pids']||'').split(',').map(Number),seconds=Number(opts['--seconds']),interval=Number(opts['--interval-ms']||1000);
 if(!['A','B','C','tooling-smoke'].includes(condition)||!roots.length||!roots.every(p=>Number.isSafeInteger(p)&&p>0)||!Number.isFinite(seconds)||seconds<1||seconds>14400||!Number.isFinite(interval)||interval<250||interval>60000||!opts['--out'])throw Error('Invalid sampling options');
 if(!['linux','darwin'].includes(platform()))throw Error('Only Linux and macOS are supported');
 const ticks=platform()==='linux'?Number((await exec('getconf',['CLK_TCK'])).stdout):null;
 if(ticks!==null&&(!Number.isFinite(ticks)||ticks<=0))throw Error('Cannot determine clock ticks');
 let stop=false;const terminate=()=>{stop=true;};process.once('SIGINT',terminate);process.once('SIGTERM',terminate);
 const startedAt=new Date().toISOString(),start=performance.now(),samples=[];let previous=new Map(),previousAt=null,previousSystem=null;
 while(!stop){
  const {stdout}=await exec('ps',['-A','-o','pid=,ppid=,time=,rss=']);const selected=descendants(parseProcesses(stdout),roots),at=performance.now(),elapsed=previousAt===null?null:at-previousAt,current=new Map(),processes=[];
  for(const row of selected){let swapBytes=null,identity=`${row.pid}`;
   if(platform()==='linux'){try{const raw=await readFile(`/proc/${row.pid}/stat`,'utf8'),fields=raw.slice(raw.lastIndexOf(')')+2).split(/\s+/);row.cpuMs=(Number(fields[11])+Number(fields[12]))/ticks*1000;identity=`${row.pid}:${fields[19]}`;const status=await readFile(`/proc/${row.pid}/status`,'utf8');swapBytes=Number(/^VmSwap:\s+(\d+)/m.exec(status)?.[1]??NaN)*1024;if(!Number.isFinite(swapBytes))swapBytes=null;}catch{continue;}}
   const value={...row,identity};current.set(row.pid,value);processes.push({pid:row.pid,parent:row.parent,rssBytes:row.rssBytes,swapBytes,cpuPercent:cpuPercent(previous.get(row.pid),value,elapsed??0)});
  }
  const sys=systemCpu(),totalDelta=previousSystem?sys.total-previousSystem.total:0;
  samples.push({elapsedMs:at-start,processes,missingRootPids:roots.filter(pid=>!processes.some(p=>p.pid===pid)),systemCpuPercent:totalDelta>0?(1-(sys.idle-previousSystem.idle)/totalDelta)*100:null,systemMemory:await systemMemory()});previous=current;previousAt=at;previousSystem=sys;
  if(at-start>=seconds*1000)break;await delay(Math.min(interval,Math.max(1,seconds*1000-(performance.now()-start))));
 }
 process.removeListener('SIGINT',terminate);process.removeListener('SIGTERM',terminate);
 const report={version:'nonverbal-resource-sampler-0.1.0',condition,startedAt,platform:platform(),logicalCpus:cpus().length,rootPids:roots,requestedSeconds:seconds,elapsedMs:performance.now()-start,stoppedEarly:stop,samples,summary:{systemCpuPercent:stats(samples.map(s=>s.systemCpuPercent)),selectedProcessRssBytes:stats(samples.map(s=>s.processes.length?s.processes.reduce((a,p)=>a+p.rssBytes,0):null)),selectedProcessCpuPercent:stats(samples.map(s=>s.processes.length&&s.processes.every(p=>p.cpuPercent!==null)?s.processes.reduce((a,p)=>a+p.cpuPercent,0):null)),systemSwapUsedBytes:stats(samples.map(s=>s.systemMemory.swapUsedBytes))},limitations:['Conditions are operator labels, not proof of running workloads.','Process CPU is per logical core (can exceed 100%); system CPU is normalized.','Summed RSS can count shared memory repeatedly; not unique physical memory.','New/exited processes have incomplete CPU intervals. Missing roots are reported, not treated as zero.','macOS ps CPU time has platform resolution; per-process swap is unavailable.','Does not measure camera, ASR, LLM, UI latency, audio loss, accuracy or network traffic.']};
 await writeFile(opts['--out'],JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({output:opts['--out'],condition,samples:samples.length,elapsedMs:report.elapsedMs,missingRoots:samples.some(s=>s.missingRootPids.length)}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});
