import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { labels } from '../netlify/lib/hub-print.js';
import { periodLedger } from '../netlify/lib/hub-ledger.js';
import { observation } from '../netlify/lib/delivery-audit.js';
import { fakeStore } from './fixtures/fake-ops-store.js';
import { session } from '../netlify/lib/hub-auth.js';
import { serveHub } from '../netlify/functions/miva-hub.js';

const today='2026-07-14', now=Date.parse(today+'T12:00Z');
const items=[1,2].map(n=>({id:'MIVA-IG-260101-00000'+n,ttn:'2000000000000'+n}));
const env={TELEGRAM_OPERATOR_CHAT_IDS:'123,456',MIVA_MONOBANK_OPERATOR_CHAT_IDS:'123,456',TELEGRAM_BOT_TOKEN:'test-only'};
const auth=session('123','tg',env,now);
function post(store,body){
  return serveHub({httpMethod:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)},env,()=>store,now);
}

test('archive includes old cards without relying on paid/shipment indexes, excludes internal data',async()=>{
  const store=fakeStore();
  for(const item of items)await store.setJSON('orders/'+item.id+'.json',item);
  await store.setJSON('ops/site/MIVA-1234567890123-1234567890',{});
  await store.setJSON('orders/private.json',{});
  assert.equal((await post(store,{action:'archive'})).statusCode,401);
  const list=JSON.parse((await post(store,{action:'archive',...auth})).body);
  assert.equal(list.ids.length,3);
  assert.ok(list.ids.includes(items[0].id));
});
test('only active pickup statuses count time at the branch',()=>{
  const pickup=observation({}, {code:'7',status:'transit'},null,null,now);
  assert.ok(pickup.pickupSince);
  const onRoute=observation({ops:pickup},{code:'4',status:'transit'},null,null,now+60000);
  assert.equal(onRoute.pickupSince,null);
});

test('labels revalidate the saved TTN, refuse mismatches, cancelled, duplicates and partial files',async()=>{
  const store=fakeStore();
  for(const item of items)await store.setJSON('orders/'+item.id+'.json',item);
  const fake=async()=>{
    const page=await PDFDocument.create();
    page.addPage([283,283]);
    return {bytes:await page.save()};
  };
  assert.equal((await post(store,{action:'print',items,format:'a4'})).statusCode,401);
  assert.equal(await labels(store,[items[0],items[0]],'a4',fake),null);
  const file=await labels(store,items,'zebra',fake);
  assert.equal((await PDFDocument.load(Buffer.from(file,'base64'))).getPageCount(),2);
  await assert.rejects(labels(store,items,'zebra',async ttn=>ttn===items[0].ttn ? fake():{bytes:Buffer.from('bad')}));
  await store.setJSON('orders/'+items[1].id+'.json',{...items[1],ttn:'20000000000999'});
  assert.equal(await labels(store,items,'a4',fake),null);
  await store.setJSON('orders/'+items[1].id+'.json',{...items[1],cancelledAt:today});
  assert.equal(await labels(store,items,'a4',fake),null);
});

test('ledger attributes issuance once, uses cost on order date, and withholds profit on missing costs and returns',async()=>{
  const store=fakeStore(),sku='MIVA-BED-150';
  const events={entries:{a:{id:items[0].id,totalAmount:1650,createdAt:'2026-07-07T10:00Z',
    lines:[{sku,quantity:1,unitPrice:1650}],ops:{receivedAt:today+'T10:00Z'}}}};
  await store.setJSON('ops/events/'+today,events);
  await store.setJSON('ops/problems',{start:today,lastCheck:new Date(now).toISOString()});
  const read=()=>periodLedger(store,today,1,now);
  assert.equal((await read()).profit,null);
  await store.setJSON('ops/expenses/'+today,{ads:20000,packaging:1500,extra:0});
  assert.equal((await read()).profit,null);
  await store.setJSON('ops/rates',{rates:{[sku]:{'2026-07-06':{fabric:50000,sewing:25000},[today]:{fabric:90000,sewing:10000}}}});
  const report=await read();
  assert.equal(report.revenue,165000);
  assert.equal(report.profit,68500);
  assert.equal(report.products[0].cost,75000);
  events.entries.a.ops.returnDay=today;
  await store.setJSON('ops/events/'+today,events);
  assert.equal((await read()).profit,null);
});
