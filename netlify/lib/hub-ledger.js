import { read,dayBefore } from './ops-store.js';
import { kyivDay } from './fiscal-shift.js';
import { getCatalogProduct } from './product-catalog.js';

const cents=value=>Math.round(value*100);
const cost=value=>Number.isSafeInteger(value) && value>=0;

export async function periodLedger(store,today,days,now) {
  const dates=Array.from({length:days},(_,n)=>dayBefore(today,n));
  const [state,rates,events,expenses]=await Promise.all([
    read(store,'ops/problems'), read(store,'ops/rates'),
    Promise.all(dates.map(d=>read(store,'ops/events/'+d))),
    Promise.all(dates.map(d=>read(store,'ops/expenses/'+d)))
  ]);
  const warnings=[],missing=new Set(),sold=new Map(),products=new Map();
  const out={ads:0,packaging:0,extra:0,fabric:0,sewing:0,revenue:0,profit:null};
  const skipped=[];
  const refused=new Set(),returns=new Set();
  for(const [i,d] of dates.entries()){
    const exp=expenses[i];
    if(!exp || !['ads','packaging','extra'].every(k=>cost(exp[k]))) skipped.push(d);
    else for(const key of ['ads','packaging','extra']) out[key]+=exp[key];
    for(const order of Object.values(events[i]?.entries||{})){
      const s=order.ops||{};
      if(s.refusedDay===d) refused.add(order.id);
      if(s.returnDay===d) returns.add(order.id);
      if(!order.cancelled && s.receivedAt && kyivDay(s.receivedAt)===d) sold.set(order.id,order);
    }
  }

  for(const order of sold.values()){
    const lines=order.lines||[];
    const amount=cents(order.totalAmount);
    if(!cost(amount)){missing.add(order.id);continue}
    out.revenue+=amount;
    if(!lines.length || !lines.every(l=>l.sku && Number.isSafeInteger(l.quantity) && l.quantity>0 && cost(cents(l.unitPrice))) ||
       lines.reduce((sum,l)=>sum+cents(l.unitPrice)*l.quantity,0)!==amount){
      missing.add(order.id);continue;
    }
    for(const l of lines){
      const sku=l.sku;
      const entry=products.get(sku)||{sku,name:getCatalogProduct(sku)?.name||sku,qty:0,revenue:0,cost:0};
      entry.qty+=l.quantity;
      entry.revenue+=cents(l.unitPrice)*l.quantity;
      const history=rates?.rates?.[sku]||{};
      const date=Object.keys(history).filter(d=>d<=kyivDay(order.createdAt)).sort().at(-1);
      const rate=history[date];
      if(!cost(rate?.fabric)||!cost(rate?.sewing)){
        missing.add(sku);entry.cost=null;
      } else {
        out.fabric+=rate.fabric*l.quantity;
        out.sewing+=rate.sewing*l.quantity;
        if(entry.cost!==null)entry.cost+=(rate.fabric+rate.sewing)*l.quantity;
      }
      products.set(sku,entry);
    }
  }
  if(!state?.start || state.start>dates.at(-1)) warnings.push('Перевірка доставки не охоплює весь період.');
  if(!state?.lastCheck || !(now-Date.parse(state.lastCheck)<3600000) || state.health)
    warnings.push('Неповні або застарілі статуси доставки.');
  if(returns.size)warnings.push('Потрібна звірка повернень.');
  if(skipped.length)warnings.push('Не внесено витрат за днів: '+skipped.length+'.');
  if(missing.size)warnings.push('Бракує собівартості або складу замовлення: '+[...missing].slice(0,8).join(', ')+'.');
  if(!warnings.length)out.profit=out.revenue-out.fabric-out.sewing-out.ads-out.packaging-out.extra;
  return {...out,skipped,missing:missing.size,warnings,delivered:sold.size,refused:refused.size,returns:returns.size,
    products:[...products.values()].sort((a,b)=>b.qty-a.qty)};
}
