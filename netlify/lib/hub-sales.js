import { read, validId, webKey } from './ops-store.js';
import { BASE_FISCAL_CATALOG, getCatalogProduct, matchOrderSummaryToCatalog } from './product-catalog.js';
import { exactKopecks } from './exact-kopecks.js';

const isSet=line=>getCatalogProduct(line?.sku)?.kind==='bed_set';

// The delivery index contains no colour and truncates descriptions. Read originals
// only for the sales report. Never write inferred products back to a card or a receipt.
export async function originals(store, orders) {
  const cards=new Map(), deadline=Date.now()+6500;
  const pending=orders.filter(o=>validId(o.id)&&(!o.lines?.length||Array.isArray(o.lines)&&o.lines.some(isSet)));
  async function worker(){
    while(pending.length&&Date.now()<deadline){
      const o=pending.pop();
      try{
        const card=await read(store,o.id.startsWith('MIVA-IG-')?'orders/'+o.id+'.json':webKey(o.id));
        if(card?.id===o.id && card.ttn===o.ttn && !card.cancelledAt && card.status!=='cancelled' &&
          exactKopecks(card.totalAmount)===exactKopecks(o.totalAmount))cards.set(o.id,card);
      }catch{ /* Missing details stay unclassified; do not hide confirmed issues. */ }
    }
  }
  await Promise.all(Array.from({length:12},worker));
  return cards;
}

export function salesLines(order,card){
  if(order.lines?.length)return Array.isArray(order.lines)?order.lines:[];
  if(!card?.itemsSummary||card.source==='site'||order.source==='site')return [];
  // Fully prepaid Instagram orders can have no Checkbox Delivery intent.
  // Require an explicit size and exact reconciliation, never identify by price alone.
  if(!/півтора|1[,.]5[- ]спал|полутор|дво(?:х)?[- ]?спал|[єе]вро|сімейн|семейн/iu.test(card.itemsSummary))return [];
  const result=matchOrderSummaryToCatalog(card.itemsSummary,card.totalAmount,{mode:BASE_FISCAL_CATALOG});
  return result.status==='matched'&&result.items.some(isSet)?result.items:[];
}

function shade(value){
  const name=String(value||'').trim().toLowerCase().replace(/^колір\s*[:–-]?\s*/u,'')
    .replace(/\s+комплект$/u,'').replace(/[«»"]/g,'').replace(/\s*[&/]\s*/g,' / ')
    .replace(/\s+/g,' ').replace(/\s*[№#]?\s*(\d{1,4})$/u,' $1').trim();
  if(!name||name.length>80||/^(?:невідом[ио]й?|не вказано|без кольору|[-—])$/u.test(name))return '';
  return name[0].toUpperCase()+name.slice(1);
}

export function setShades(card,lines){
  if(card?.source==='site'){
    const parts=card.items?.flatMap(i=>(i.parts||[]).map(part=>({...part,title:i.title})))||[];
    if(parts.length!==lines.length||!parts.every((p,i)=>p.sku===lines[i].sku&&
      p.quantity===lines[i].quantity&&p.unitPrice===lines[i].unitPrice))return [];
    return parts.map(p=>shade(p.title));
  }
  const single=lines.filter(isSet).length===1;
  return lines.map(l=>shade(l.color||(single?card?.color:'')));
}

export function addGroup(map,name,qty,revenue,cost){
  const row=map.get(name)||{name,qty:0,revenue:0,cost:0};
  row.qty+=qty;
  row.revenue+=revenue;
  row.cost=cost===null||row.cost===null?null:row.cost+cost;
  map.set(name,row);
}
