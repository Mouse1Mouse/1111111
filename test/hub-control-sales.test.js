import { test } from 'node:test';
import assert from 'node:assert/strict';
import { controlStart, review } from '../src/hub/control.ts';
import { periodLedger } from '../netlify/lib/hub-ledger.js';
import { fakeStore } from './fixtures/fake-ops-store.js';

const today='2026-12-24', created=today+'T09:00:00Z', now=Date.parse(created)+3600000;
const row={id:'MIVA-IG-261224-A12345',created,issued:created,phone:'+380501234567',ttn:'20000000000001',
  color:'Моховий №33',total:1800,items:'Євро',warning:'',carrier:'prepared',cod:1600};

test('Control suggests replacements without merging cards or declaring missing numbers deleted',()=>{
  const original=Object.freeze({...row,carrier:'deleted',first:'x',project:'waiting'});
  const next={...row,phone:'0501234567',color:'моховий33',items:'Інший опис',id:'next',ttn:'20000000000002'};
  const [a,b,c,d]=review([original,next,{...next,id:'old',ttn:'',created:'2026-12-22T09:15Z'},
    {...next,id:'other',ttn:'20000000000003',carrier:'not_found',total:1650}],now);
  assert.deepEqual(a.checks.sort(),['carrier','checkbox','duplicate']);
  assert.match(a.warning,/заміна: …0002/);
  assert.deepEqual(b.checks,['duplicate']);
  assert.equal(c.warning,'');
  assert.match(d.warning,/Видалення не підтверджено/);
  assert.equal(original.warning,'');
});

test('Control checks exact TTNs across phones, ignores cancellations and does not infer a duplicate from money alone',()=>{
  const flags=review([row,{...row,phone:'',id:'other'},{...row,id:'cancel',cancelled:true},
    {...row,id:'other2',ttn:'',color:'Моховий 99',items:'Сімейний'}],now);
  assert.deepEqual(flags.map(r=>r.checks),[['duplicate'],['duplicate'],[],[]]);
  assert.match(flags[0].warning,/other/);
});

test('Control distinguishes stale carrier alerts, missing project and an unconfirmed final receipt',()=>{
  const check=values=>review([{...row,...values}],now)[0];
  assert.equal(check({warning:'Нова пошта не підтвердила ТТН.',carrier:'transit'}).warning,'');
  assert.match(check({first:'x',project:'missing'}).warning,/Не повторюйте/);
  assert.equal(check({first:'x',project:'missing',issued:new Date(now-60000).toISOString()}).warning,'');
  assert.match(check({carrier:'received',received:created,project:'waiting'}).warning,/фінальний чек/);
  assert.equal(check({carrier:'received'}).warning,'');
  assert.equal(check({carrier:'received',received:created,final:'y'}).warning,'');
  assert.equal(check({carrier:'received',received:created,cod:0}).warning,'');
  assert.equal(check({carrier:'received',received:created,site:true}).warning,'');
  assert.deepEqual(check({carrier:'transit',pickup:true,pickupSince:'2026-12-20',project:'conflict'}).checks,['pickup','checkbox']);
});

test('Control reset leaves history intact and starts with newly issued waybills, not reindexed drafts',()=>{
  const before=new Date(Date.parse(controlStart)-1).toISOString();
  const old=Object.freeze({...row,created:before,issued:before,updated:created,carrier:'received',
    warning:'old alert',linked:true});
  const rows=[old,{...old,id:'gone',carrier:'deleted'},{...row,id:'draft',ttn:'',editable:true},
    {...row,id:'new',created:before,issued:controlStart,project:'missing',first:'x'}];
  const result=review(rows,now);
  assert.deepEqual(result.map(r=>r.checks),[[],[],[],['checkbox']]);
  assert.equal(result[0].ttn,old.ttn);
  assert.equal(old.warning,'old alert');
  assert.equal(review([{...row,carrier:'deleted'}],now)[0].warning,'');
});

test('A pending lookup is not a failed receipt. Stalled sync and confirmed problems still surface',()=>{
  const recent={...row,linked:true,carrier:'received',issued:new Date(now-25*60000).toISOString()};
  assert.equal(review([recent],now)[0].warning,'');
  assert.match(review([recent],now+3600000)[0].warning,/не оновився/);
  assert.match(review([{...recent,project:'error'}],now)[0].warning,/помилку/);
  assert.equal(review([{...recent,project:'done',final:'y'}],now+3600000)[0].warning,'');
});

const bed={sku:'MIVA-BED-EURO',quantity:1,unitPrice:1800};
test('Read-only checks flag missing settlements, changed shade codes and inconsistent deposits',()=>{
  const bad={...row,city:'',branch:'—',label:'Моховий',advance:100};
  const [a]=review([bad],now);
  assert.deepEqual(a.checks,['card']);
  assert.equal(a.warning.split('\n').length,4);
  assert.equal(review([{...bad,city:'Нетішин',branch:'№2',label:'Моховий33 007',advance:200}],now)[0].warning,'');
});
const order={id:row.id,ttn:row.ttn,createdAt:created,totalAmount:1800,lines:[bed],ops:{receivedAt:created}};
async function ledger(orders,cards=[]){
  const store=fakeStore();
  await store.setJSON('ops/problems',{start:today,lastCheck:new Date(now).toISOString()});
  await store.setJSON('ops/expenses/'+today,{ads:30000,packaging:0,extra:0});
  await store.setJSON('ops/events/'+today,{entries:orders});
  for(const card of cards)await store.setJSON(card.source==='site'?'ops/site/'+card.id:'orders/'+card.id+'.json',card);
  store.setJSON=()=>assert.fail('read only');
  return periodLedger(store,today,1,now);
}

test('Sales use actual issuance, keep add-ons separate and do not deduct overhead twice',async()=>{
  const extra={sku:'MIVA-PILLOWCASE-SINGLE-50X70',quantity:1,unitPrice:175};
  const other={...order,id:'MIVA-IG-261224-ABCDEF',ttn:'20000000000004',lines:[bed,extra],totalAmount:1975};
  const result=await ledger([order,other,{...order,id:'old',ops:{receivedAt:'2026-12-22'}},
    {...order,id:'void',cancelled:true}],[
    {...order,color:'Смарагд&Бордо01'},{...other,color:'смарагд / бордо №01'}]);
  assert.equal(result.delivered,2);
  assert.equal(result.profit,null);
  assert.equal(result.revenue,377500);
  assert.deepEqual(result.sales.colors,[{name:'Смарагд / бордо 01',qty:2,revenue:360000,cost:224000}]);
  assert.equal(result.sales.sizes[0].name,'Євро');
  assert.equal(result.products.find(p=>p.sku===extra.sku).cost,null);
});

test('Prepaid card can supply a missing exact composition but not by amount alone',async()=>{
  const prepaid={...order,lines:[]};
  const card={...prepaid,color:'Шавлія',itemsSummary:'Комплект постільної білизни, Євро, 1 шт.'};
  const result=await ledger([prepaid],[card]);
  assert.equal(result.sales.inferred,1);
  assert.equal(result.profit,38000);
  const unsure=await ledger([prepaid],[{...card,itemsSummary:'Комплект постільної білизни'}]);
  assert.equal(unsure.sales.unresolved,1);
  assert.equal(unsure.profit,null);
});

test('Sales do not attribute disputed TTNs twice or hide unknown cost',async()=>{
  const result=await ledger([order,{...order,id:'other'}]);
  assert.equal(result.revenue,0);
  assert.equal(result.profit,null);
  assert.match(result.warnings[0],/Повторених ТТН/);
  const older=await ledger([{...order,createdAt:'2026-11-02'}]);
  assert.equal(older.sales.colors[0].cost,null);
  assert.equal(older.sales.colors[0].name,'Колір не визначено');
});

test('Site colours follow each matched line, not the first colour in the order',async()=>{
  const second={sku:'MIVA-BED-150',quantity:2,unitPrice:1650};
  const site={...order,id:'MIVA-1234567890123-1234567890',source:'site',lines:[bed,second],totalAmount:5100};
  const result=await ledger([site],[{...site,items:[{title:'Пудра комплект',parts:[bed]},{title:'Льон комплект',parts:[second]}]}]);
  assert.deepEqual(result.sales.colors.map(x=>[x.name,x.qty,x.revenue]),[['Пудра',1,180000],['Льон',2,330000]]);
  assert.equal(result.profit,168000);
});
