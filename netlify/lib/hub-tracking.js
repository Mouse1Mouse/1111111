import { readCarrier } from './delivery-audit.js';
import { kyivDay } from './fiscal-shift.js';
import { dayBefore, validId } from './ops-store.js';

// Display-only lookup. Older shipments must not become today's sales or trigger
// receipt checks, so never feed these results into the scheduled audit journal.
export async function trackShipments(index, recent, state, env, now, lookup=readCarrier) {
  const cutoff=dayBefore(kyivDay(now),29);
  const candidates=new Map();
  for (const row of [...Object.values(index?.entries||{}),...recent]) {
    if (!validId(row?.id)) continue;
    const prev=candidates.get(row.id);
    if (!prev || String(row.updatedAt||'')>String(prev.updatedAt||'')) candidates.set(row.id,row);
  }
  const numbers=new Set(), byOrder=[];
  for(const row of candidates.values()){
    const ttn=String(row.ttn||'').trim();
    if(row.cancelled || !/^\d{14}$/.test(ttn) || state?.completed?.[row.id]) continue;
    const created=row.sentAt||row.createdAt;
    if(!Number.isFinite(Date.parse(created)) || kyivDay(created)<cutoff) continue;
    numbers.add(ttn);
    byOrder.push({id:row.id,ttn});
  }
  const queue=[...numbers], found=new Map(), deadline=Date.now()+7000;
  async function worker(){
    while(queue.length && Date.now()<deadline){
      const batch=queue.splice(0,40);
      try {
        const result=await lookup(batch,env);
        for(const number of batch){
          const hit=result.get(number);
          if(hit && hit.status!=='unknown' && hit.status!=='unavailable')found.set(number,hit);
        }
      } catch { /* Partial results are flagged; retain the last verified state. */ }
    }
  }
  await Promise.all([worker(),worker()]);
  const updates=[],include=[];
  for(const {id,ttn} of byOrder){
    const hit=found.get(ttn);
    if(!hit || hit.status==='transit')include.push(id);
    updates.push({id,ttn,carrier:hit?.status||'',pickup:hit?.status==='transit'&&['7','8'].includes(hit.code)});
  }
  return {updates,include,asOf:new Date(now).toISOString(),missing:numbers.size-found.size};
}
