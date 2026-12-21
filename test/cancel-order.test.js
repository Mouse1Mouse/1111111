import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeStore } from './fixtures/fake-ops-store.js';
import { createOrder } from '../netlify/lib/order-core.js';
import { history, indexOrder, read, stateKey } from '../netlify/lib/ops-store.js';
import { cancelUnshipped } from '../netlify/lib/cancel-order.js';
import { warnDuplicate } from '../netlify/lib/ops-dashboard.js';

const card = createOrder({customerName:'Synthetic', phone:'+380501234567',
  itemsSummary:'Комплект', totalAmount:1750, prepaymentAmount:200}, {chatId:'42'});
const id = card.id;
const key = 'orders/' + id + '.json';
const action = 'actions/create-ttn/' + id + '.json';
const replacement = {...card,id:'MIVA-IG-261220-ABC456'};
const bot = {sendMessage:async()=>{}};

test('cancellation archives the card, fences old previews and permits a corrected restart',async()=>{
  const store=fakeStore();
  assert.equal(await warnDuplicate(store,bot,'42',card),false);
  await store.setJSON(key,card);
  await indexOrder(store,card);
  assert.equal(await cancelUnshipped(store,id,'42'),'cancelled');
  assert.equal(await cancelUnshipped(store,id,'42'),'cancelled');
  assert.equal((await read(store,key)).status,'cancelled');
  assert.equal((await history(store,card.phone))[0].cancelled,true);
  assert.equal((await store.setJSON(action,{state:'processing'},{onlyIfNew:true})).modified,false);
  assert.equal(await warnDuplicate(store,bot,'42',replacement),false);
  assert.equal(await warnDuplicate(store,bot,'42',{...card,id:'MIVA-IG-261220-DEF456'}),true);
});

test('a TTN, receipt, protected binding, pending checkout or other operator cannot be cancelled',async()=>{
  for (const fields of [{ttn:'20450000000011'},{novaPoshtaCreatedAt:card.createdAt},
    {receiptNumber:'A'},{fiscalReceipt:{}},{checkboxDeliveryIntent:{}},{prepaymentTransactionId:'txn'},
    {createdByChatId:'99'},{status:'closed'}]) {
    const store=fakeStore();
    await store.setJSON(key,{...card,...fields});
    assert.notEqual(await cancelUnshipped(store,id,'42'),'cancelled');
    assert.equal(await read(store,action),null);
  }
  for (const protection of [stateKey(id),'prepayments/monobank/v1/orders/'+id+'.json',action]) {
    const store=fakeStore();
    await store.setJSON(key,card);
    await store.setJSON(protection,{state:'processing',advance:'ref'});
    assert.notEqual(await cancelUnshipped(store,id,'42'),'cancelled');
    assert.deepEqual(await read(store,key),card);
    assert.equal((await read(store,protection)).state,'processing');
  }
});

test('old order cannot be overridden as distinct during an uncertain carrier request',async()=>{
  const store=fakeStore();
  await indexOrder(store,card);
  let buttons;
  const recipient={sendMessage:async(c,t,opts)=>{buttons=opts.reply_markup.inline_keyboard.flat()}};
  await warnDuplicate(store,recipient,'42',replacement);
  const proof=buttons.find(b=>b.callback_data.startsWith('distinct:')).callback_data.split(':')[1];
  await store.setJSON(action,{state:'processing'});
  assert.equal(await warnDuplicate(store,recipient,'42',replacement,proof),true);
  assert.ok(!buttons.some(b=>b.callback_data.startsWith('distinct:')));
});
