import { read,dayBefore } from './ops-store.js';
import { kyivDay } from './fiscal-shift.js';
import { getCatalogProduct } from './product-catalog.js';
import { setCostGuide, unitRate } from './set-costs.js';
import { originals, salesLines, setShades, addGroup } from './hub-sales.js';
import { exactKopecks as cents } from './exact-kopecks.js';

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

  const sizes=new Map(),colors=new Map(),seen=new Set(),duplicates=new Set();
  for(const {ttn} of sold.values()){
    if(!ttn)continue;
    if(seen.has(ttn))duplicates.add(ttn);
    seen.add(ttn);
  }
  // Never pick an arbitrary card when multiple sales claim the same shipment.
  const unique=[...sold.values()].filter(o=>!duplicates.has(o.ttn));
  if(duplicates.size)warnings.push('Повторених ТТН: '+duplicates.size+'. Спірні видачі не включено. Перевірте «Контроль».');
  const cards=await originals(store,unique);
  let unresolved=0, inferred=0;
  for(const order of unique){
    const card=cards.get(order.id);
    const lines=salesLines(order,card);
    const amount=cents(order.totalAmount);
    if(!cost(amount)){missing.add(order.id);unresolved++;continue}
    out.revenue+=amount;
    if(!lines.length || !lines.every(l=>l?.sku && Number.isSafeInteger(l.quantity) && l.quantity>0 && cost(cents(l.unitPrice))) ||
       lines.reduce((sum,l)=>sum+cents(l.unitPrice)*l.quantity,0)!==amount){
      missing.add(order.id);unresolved++;continue;
    }
    if(!order.lines?.length)inferred++;
    const shades=setShades(card,lines);
    for(const [index,l] of lines.entries()){
      const sku=l.sku;
      const product=getCatalogProduct(sku);
      const revenue=cents(l.unitPrice)*l.quantity;
      const rate=unitRate(rates?.rates,sku,kyivDay(order.createdAt));
      if(!rate){
        missing.add(sku);
      } else {
        out.fabric+=rate.fabric*l.quantity;
        out.sewing+=rate.sewing*l.quantity;
      }
      const lineCost=rate?(rate.fabric+rate.sewing)*l.quantity:null;
      addGroup(products,sku,l.quantity,revenue,lineCost);
      if(product?.kind==='bed_set'){
        const size=product.name.split(' — ').at(-1);
        addGroup(sizes,size[0].toUpperCase()+size.slice(1),l.quantity,revenue,lineCost);
        addGroup(colors,shades[index]||'Колір не визначено',l.quantity,revenue,lineCost);
      }
    }
  }
  if(!state?.start || state.start>dates.at(-1)) warnings.push('Перевірка доставки не охоплює весь період.');
  if(!state?.lastCheck || !(now-Date.parse(state.lastCheck)<3600000) || state.health)
    warnings.push('Неповні або застарілі статуси доставки.');
  if(returns.size)warnings.push('Потрібна звірка повернень.');
  if(skipped.length)warnings.push('Не внесено витрат за днів: '+skipped.length+'.');
  if(missing.size)warnings.push('Бракує собівартості або складу замовлення: '+[...missing].slice(0,8).join(', ')+'.');
  if(!warnings.length)out.profit=out.revenue-out.fabric-out.sewing-out.ads-out.packaging-out.extra;
  return {...out,skipped,missing:missing.size,warnings,delivered:unique.length,refused:refused.size,returns:returns.size,
    sales:{sizes:[...sizes.values()],colors:[...colors.values()],unresolved,inferred},
    setCosts:setCostGuide(rates?.rates,today),products:[...products.values()].map(row=>({...row,sku:row.name,
      name:getCatalogProduct(row.name)?.name||row.name})).sort((a,b)=>b.qty-a.qty)};
}
