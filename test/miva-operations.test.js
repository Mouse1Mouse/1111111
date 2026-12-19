import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { kyivDay } from '../netlify/lib/fiscal-shift.js';
import { dayBefore } from '../netlify/lib/ops-store.js';
import catalog from '../src/shop-catalog.json' with {type:'json'};
import { fakeStore,sampleOrder } from './fixtures/fake-ops-store.js';
import { indexOrder,history,read,stateKey,operators,webKey } from '../netlify/lib/ops-store.js';
import { registerSiteOrder,reserveInvoice,bindInvoice,applyPayment } from '../netlify/lib/site-orders.js';
import { priceCart } from '../netlify/lib/site-catalog.js';
import { readCheckbox,readCarrier,inspectProject,issue } from '../netlify/lib/delivery-audit.js';
import { checkboxDeliveryAdvanceId } from '../netlify/lib/checkbox-delivery-linked-attempt.js';
import { audit } from '../netlify/functions/miva-operations.js';
import { reportRows,compactButtons,warnDuplicate,panel } from '../netlify/lib/ops-dashboard.js';
import { report,recordCosts } from '../netlify/lib/ops-report.js';

const day = dayBefore(kyivDay());
const at = day+'T14:00:00.000Z';
const ttn = '20450000000011';
const id = 'MIVA-IG-'+day.slice(2).replaceAll('-','')+'-ABCDEF';
const item = {id,createdAt:at,source:'instagram',customerName:'Test',phone:sampleOrder.phone,ttn,linked:true,
  totalAmount:1750,codAmount:1550,prepaymentAmount:200,novaPoshtaCreatedAt:at,
  checkboxDeliveryIntent:{version:2,fiscalItems:[{sku:'MIVA-BED-200',quantity:1,unitPrice:1750}]}};
const register = randomUUID();
const project = {id:randomUUID(),ettnNumber:ttn,receiptRelationId:'abc',provider:'novapost',status:'created',
  totalSum:155000,cashRegister:{id:register}};
const journal = {version:2,ttn,orderId:id,advanceConfirmedAt:at,projectId:project.id,receiptId:checkboxDeliveryAdvanceId(ttn),
  relationId:'abc',state:'created'};
const env = {TELEGRAM_OPERATOR_CHAT_IDS:'123,456,-10',MIVA_MONOBANK_OPERATOR_CHAT_IDS:'123,456'};

test('website prices: all colors, sizes, pillows and fitted sheets; forged prices rejected',()=>{
  let count = 0;
  for (const [id,title] of Object.entries(catalog.colors)) for (const set of catalog.sets) for (const pillow of catalog.pillows) {
    const row = {id,title,chosenPillow:pillow.label,chosenSet:set.label,quantity:2,price:set.price};
    assert.equal(priceCart([row],set.price*2).total,set.price*2);
    const fitted = {...row,chosenSet:set.label.replace(/\d+×\d+ простирадло/,'простирадло на резинці 160×200×20'),price:set.price+250};
    assert.equal(priceCart([fitted],fitted.price*2).parts.length,2);
    assert.throws(()=>priceCart([{...row,price:1}],2));
    count++;
  }
  assert.equal(count,230);
  assert.throws(()=>priceCart([{...sampleOrder.items[0],quantity:-1}],-250));
});

test('website: reserve once, match amount, currency and invoice, ignore stale events; reversal is terminal',async()=>{
  const store=fakeStore();
  await registerSiteOrder(store,sampleOrder);
  assert.equal((await registerSiteOrder(store,sampleOrder)).changed,false);
  await assert.rejects(registerSiteOrder(store,{...sampleOrder,city:'Інше'}));
  const body={...sampleOrder,customerName:sampleOrder.fullName,customerEmail:sampleOrder.contact,amount:250};
  const reservations=await Promise.all([reserveInvoice(store,body),reserveInvoice(store,body)]);
  assert.equal(reservations.filter(x=>x.reserved).length,1);
  const event={reference:sampleOrder.orderId,invoiceId:'test-invoice',status:'success',ccy:980,amount:25000,modifiedDate:at};
  await bindInvoice(store,reservations.find(x=>x.reserved).invoice,{invoiceId:event.invoiceId,pageUrl:'https://pay.monobank.ua/test'});
  for(const bad of [{amount:24999},{invoiceId:'other'},{ccy:840}]) assert.equal(await applyPayment(store,{...event,...bad}),null);
  assert.equal((await read(store,webKey(event.reference))).status,'awaiting_payment');
  assert.equal((await applyPayment(store,event)).status,'success');
  assert.equal((await applyPayment(store,{...event,modifiedDate:day+'T12:00Z',status:'failure'})).status,'success');
  assert.equal((await applyPayment(store,{...event,modifiedDate:day+'T15:00Z',status:'reversed'})).status,'reversed');
  assert.equal((await applyPayment(store,{...event,modifiedDate:day+'T16:00Z'})).status,'reversed');
  await indexOrder(store,item);
  assert.equal((await history(store,'+380501234567')).length,2);
});

test('duplicate override is bound to the exact card and previous order',async()=>{
  const store=fakeStore(),messages=[];
  const bot={sendMessage:async(...a)=>messages.push(a)};
  const original={...item,createdAt:new Date().toISOString()};
  await indexOrder(store,original);
  const copy={...original,id:'MIVA-IG-260103-ABC123'};
  assert.equal(await warnDuplicate(store,bot,'123',copy),true);
  const proof=messages[0][2].reply_markup.inline_keyboard[1][0].callback_data.split(':')[1];
  assert.equal(await warnDuplicate(store,bot,'123',copy,proof),false);
  assert.equal(await warnDuplicate(store,bot,'123',{...copy,itemsSummary:'Інше'},proof),true);
  assert.deepEqual(operators(env),['123','456']);
  assert.deepEqual(operators({...env,MIVA_MONOBANK_OPERATOR_CHAT_IDS:'123,456,-10,789'}),[]);
  await panel({store,bot,chat:'123',actor:{chat:{type:'group'}},input:'/cost 150 1 1'});
  assert.equal(await read(store,'ops/rates'),null);
});

test('audit calls only parcel tracking, register info, auth and project list',async()=>{
  const keys = {...env,NOVA_POSHTA_API_KEY:'synthetic',CHECKBOX_LICENSE_KEY:'fake',CHECKBOX_CASHIER_PIN:'fake',MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID:register};
  const calls=[];
  const request = async (target,options)=>{
    const url=new URL(target);
    calls.push(options.method+' '+url.pathname);
    if(url.hostname==='api.novaposhta.ua') {
      assert.equal(JSON.parse(options.body).calledMethod,'getStatusDocuments');
      return Response.json({success:true,data:[{Number:ttn,StatusCode:'9'}]});
    }
    assert.equal(url.hostname,'api.checkbox.ua');
    if(url.pathname.endsWith('/info'))return Response.json({is_test:false,id:register,has_shift:false});
    if(url.pathname.endsWith('/signinPinCode'))return Response.json({access_token:'synthetic-cashier-token'});
    if(url.pathname.endsWith('/cashier/shift'))return Response.json(null);
    if(url.pathname.endsWith('/ettn'))return Response.json([project]);
    assert.fail('Unexpected outbound call');
  };
  assert.equal((await readCarrier([ttn],keys,request)).get(ttn).status,'received');
  const data=await readCheckbox(at,keys,request);
  assert.equal(inspectProject(item,journal,data).project,'waiting');
  assert.deepEqual(calls,['POST /v2.0/json/','GET /api/v1/cash-registers/info','POST /api/v1/cashier/signinPinCode','GET /api/v1/cashier/shift','GET /api/v1/ettn']);
  for (const bad of [{receiptRelationId:'another'},{totalSum:1},{id:randomUUID()},{cashRegister:{id:randomUUID()}}]) {
    const ops=inspectProject(item,journal,{register,projects:[{...project,...bad}]});
    assert.equal(ops.project,'conflict');
    assert.equal(ops.final,null);
  }
  assert.equal(inspectProject(item,journal,{register,projects:[project,project]}).project,'conflict');
  assert.equal(inspectProject(item,null,data).project,'unverified');
  assert.match(issue({...item,ops:{carrier:'refused'}}),/Відмова/);
});

test('missing project, missing final, resolution, retained receipts, costs, and one report per private chat',async()=>{
  const store=fakeStore(),messages=[];
  const bot={sendMessage:async(...a)=>messages.push(a)};
  await store.setJSON('orders/'+id+'.json',item);
  await store.setJSON('actions/checkbox-delivery/'+ttn+'.json',journal);
  let status='prepared',projects=[];
  const tick=minutes=>audit({store,env,bot,now:Date.parse(at)+minutes*60000,
    carrier:async()=>new Map([[ttn,{status}]]),checkbox:async()=>({register,projects})});
  await tick(1);
  assert.equal(messages.length,0);
  await tick(22);
  await tick(37);
  assert.equal(messages.length,2);
  assert.match(messages[0][1],/Аванс є/);
  status='received';
  projects=[project];
  await tick(40);
  assert.equal(messages.length,2);
  await tick(56);
  assert.match(messages[2][1],/фінальний чек/);
  const receiptId=randomUUID();
  projects=[{...project,status:'done',receiptId}];
  assert.equal((await tick(71)).issues,0);
  const state=await read(store,stateKey(id));
  assert.equal(state.final,receiptId);
  assert.equal(compactButtons(item,state,true).reply_markup.inline_keyboard.at(-1).length,2);
  const rows=await reportRows(store,day);
  assert.match(await report(store,rows,day),/Прибуток не пораховано/);
  await recordCosts(store,'/cost 200 500 100 '+day);
  await recordCosts(store,'/expenses 100 50 0 '+day);
  assert.match(await report(store,rows,day),/результат за внесеними витратами: 1000.00 грн/i);
  await tick(490);
  await tick(505);
  assert.equal(messages.length,6);
  assert.equal(messages.filter(m=>m[1].includes('MIVA · '+day)).length,2);
  assert.deepEqual(await read(store,'orders/'+id+'.json'),item);
  assert.deepEqual(await read(store,'actions/checkbox-delivery/'+ttn+'.json'),journal);
});
