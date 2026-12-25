export type TimeInterval = { startMs: number; endMs: number };
export function assertInterval(value: TimeInterval) {
  if(!value || !Number.isFinite(value.startMs) || !Number.isFinite(value.endMs) || value.startMs<0 || value.endMs<value.startMs || value.endMs>Number.MAX_SAFE_INTEGER) throw new Error("Invalid time interval");
}
/** All operations use half-open intervals [start,end), merging adjacent spans. */
export function normalizeIntervals(input: readonly TimeInterval[]): TimeInterval[] {
  if(!Array.isArray(input)) throw new Error("Expected time intervals");
  const sorted=input.map(value=>{assertInterval(value);return {...value};}).filter(i=>i.endMs>i.startMs).sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs);
  const result:TimeInterval[]=[];
  for(const value of sorted) { const previous=result.at(-1); if(previous && value.startMs<=previous.endMs) previous.endMs=Math.max(previous.endMs,value.endMs); else result.push({startMs:value.startMs,endMs:value.endMs}); }
  return result;
}
export function intersectIntervals(left: readonly TimeInterval[],right: readonly TimeInterval[]): TimeInterval[] {
  const a=normalizeIntervals(left),b=normalizeIntervals(right),out:TimeInterval[]=[];let i=0,j=0;
  while(i<a.length&&j<b.length) {const startMs=Math.max(a[i].startMs,b[j].startMs),endMs=Math.min(a[i].endMs,b[j].endMs);if(endMs>startMs)out.push({startMs,endMs});if(a[i].endMs<b[j].endMs)i++;else j++;}
  return normalizeIntervals(out);
}
export function subtractIntervals(left: readonly TimeInterval[],right: readonly TimeInterval[]): TimeInterval[] {
  const a=normalizeIntervals(left),b=normalizeIntervals(right),out:TimeInterval[]=[];let j=0;
  for(const source of a) {
    while(j<b.length&&b[j].endMs<=source.startMs)j++;
    let cursor=source.startMs;
    for(let k=j;k<b.length&&b[k].startMs<source.endMs;k++) {if(b[k].startMs>cursor)out.push({startMs:cursor,endMs:Math.min(source.endMs,b[k].startMs)});cursor=Math.max(cursor,b[k].endMs);if(cursor>=source.endMs)break;}
    if(cursor<source.endMs)out.push({startMs:cursor,endMs:source.endMs});
  }
  return out;
}
export function intervalDurationMs(intervals: readonly TimeInterval[]) {return normalizeIntervals(intervals).reduce((sum,i)=>sum+i.endMs-i.startMs,0);}
export function containsTime(intervals: readonly TimeInterval[],time: number) {
  if(!Number.isFinite(time)||time<0)return false;
  const values=normalizeIntervals(intervals);let low=0,high=values.length-1;
  while(low<=high){const mid=(low+high)>>1,item=values[mid];if(time<item.startMs)high=mid-1;else if(time>=item.endMs)low=mid+1;else return true;}return false;
}
export function coversInterval(intervals: readonly TimeInterval[],target: TimeInterval) {
  assertInterval(target);if(target.endMs===target.startMs)return containsTime(intervals,target.startMs);
  return Math.abs(intervalDurationMs(intersectIntervals(intervals,[target]))-(target.endMs-target.startMs))<1e-7;
}
