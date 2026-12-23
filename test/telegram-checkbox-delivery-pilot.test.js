import assert from 'node:assert/strict';
import test from 'node:test';
import { handler } from '../netlify/functions/telegram-webhook.js';
import { createOrder } from '../netlify/lib/order-core.js';
import { checkboxDeliveryAdvanceId } from '../netlify/lib/checkbox-delivery-linked-attempt.js';
import { linkedCheckoutPreview } from '../netlify/lib/checkbox-delivery-linked.js';
import { quotedIndividualSet } from '../netlify/lib/product-catalog.js';

const customSummary = 'Комплект постільної білизни, індивідуальний розмір: підковдра 190х220; наволочки (2 шт) 50/70; простирадло 220х260; додаткова підковдра 155х210. Загальна вартість: 2700 грн';

async function checkoutFixture({ mode = 'plain', advanceStatus = 'done', wrongChain = false, callback,
  stale = false, mutateDuringCarrier = false, createdBeforeCutover = false, closedShift = false,
  advancePaused = false, fittedEuro = false, sendEmail = false, bundle = false, draftTest = false, onExtract, sample } = {}) {
  const mixed = mode === 'linked';
  const total = sample?.total ?? (bundle ? 2700 : fittedEuro ? 2250 : 1750);
  const advance = bundle ? 1350 : mixed ? 200 : 0;
  const cod = total - advance;
  const id = draftTest ? 'MIVA-IG-261221-00FADE' : mixed ? 'MIVA-SYNTHETIC-LINKED' : 'MIVA-SYNTHETIC-COD';
  const ttn = '20450000000011';
  const registerId = 'c3798eba-1e60-4570-9071-5a1a8956bb84';
  const fiscalNumber = '4999000002';
  const projectId = 'fe422c47-cfe7-431e-8465-42ecf950c901';
  const shiftId = '7691d783-57d5-4db4-bf9f-677b0569981d';
  const relationId = 'server-unique-173';
  const advanceId = checkboxDeliveryAdvanceId(ttn);
  const siteId = 'f70335b2-44e1-4f20-8dbd-a5efbaacdfd9';
  const orderKey = `orders/${id}.json`;
  const attemptKey = `actions/checkbox-delivery/${ttn}.json`;
  const nonce = 'validNonce12';
  const order = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    email:'test@example.com', itemsSummary: bundle ? customSummary : fittedEuro
      ? 'комплект постільної білизни, Євро; наволочки (2 шт), 50/70; простирадло на резинці, 165/200/25; 2250 грн'
      : 'Комплект постільної білизни двоспальний', totalAmount: total, prepaymentAmount: advance },
  createdBeforeCutover ? { now: new Date(Date.now() - 3_600_000).toISOString() } : {});
  if (sample) order.itemsSummary = sample.text;
  if (draftTest) order.createdByChatId = '42';
  const settings = { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret', TELEGRAM_BOT_TOKEN: 'synthetic-bot',
    TELEGRAM_OPERATOR_CHAT_IDS: '42,99', MIVA_MONOBANK_OPERATOR_CHAT_IDS: '42,99',
    NOVA_POSHTA_API_KEY: 'synthetic-carrier-key', MIVA_CHECKBOX_DELIVERY_PILOT: mixed ? undefined : `${id}@${new Date(Date.now() - 10_000).toISOString()}`,
    MIVA_CHECKBOX_LINKED_START_AT: mixed ? new Date(Date.now() - 10_000).toISOString() : undefined,
    MIVA_CHECKBOX_LINKED_ADVANCE_MODE: advancePaused ? undefined : 'enabled',
    MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID: mixed ? undefined : registerId, MIVA_CHECKBOX_DELIVERY_TAX_CODE: '8',
    MIVA_CHECKBOX_LINKED_FISCAL_REGISTER: mixed ? fiscalNumber : undefined,
    CHECKBOX_CASHIER_PIN: '654321', CHECKBOX_LICENSE_KEY: 'synthetic-cashier-license', NETLIFY_BLOBS_CONTEXT: undefined };
  if(onExtract) Object.assign(settings,{OPENAI_API_KEY:'synthetic',OPENAI_BASE_URL:'https://synthetic-ai.invalid'});
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  const originalFetch = globalThis.fetch;
  const data = new Map(), messages = [], outbound = [], waybills = [];
  const advanceDone = {
    id: advanceId, shift_id: shiftId, cash_register_id: registerId, type: 'SELL', status: 'DONE',
    total_sum: advance * 100, total_payment: advance * 100, total_rest: 0, payments: [{ type: 'CASHLESS', value: advance * 100 }],
    pre_payment_relation_id: relationId, fiscal_code: '1234567890', fiscal_date: new Date().toISOString()
  };
  let version = 0, updateId = 700;
  const put = (key, text) => {
    const etag = `etag-${++version}`;
    data.set(key, { text, etag });
    return new Response(null, { status: 200, headers: { etag } });
  };
  const shipment = { orderId: id, recipientName: 'Synthetic Customer', recipientPhone: '380671111111', recipientCityName: 'Test',
    warehouseNumber: '1', totalAmount: total, codAmount: cod, weight: 2, seatsAmount: 1, description: 'Synthetic',
    dimensions: { length: 44, width: 34, height: 5 }, deliveryPayer: 'Recipient',
    sender: { cityRef: 'city', ref: 'sender', addressRef: 'address', contactRef: 'contact', phone: '380671111111' } };
  if (mixed && !stale) {
    const stamp = linkedCheckoutPreview(order, shipment);
    if (stamp) shipment.linkedCheckout = { ...stamp, nonce };
  }
  put(orderKey, JSON.stringify(order));
  put('sessions/42.json', JSON.stringify({ mode: 'confirm_nova_poshta_ttn', orderId: id, shipment }));
  globalThis.fetch = async (target, options = {}) => {
    const url = new URL(String(target)), method = options.method?.toUpperCase() ?? 'GET';
    const headers = new Headers(options.headers);
    if (url.hostname === 'synthetic-ai.invalid' && onExtract) {
      onExtract(data);
      return Response.json({output:[{content:[{type:'output_text',text:JSON.stringify(order)}]}]});
    }
    if (url.hostname === 'api.netlify.com') {
      assert.equal(headers.get('authorization'), 'Bearer synthetic-blob-token');
      assert.match(url.pathname, new RegExp(`/api/v1/blobs/${siteId}/site:miva-instagram-orders/`));
      return Response.json({ url: `https://signed-storage.example.com${url.pathname}?sig=synthetic` });
    }
    if (['ordinary-blobs.invalid', 'signed-storage.example.com'].includes(url.hostname)) {
      const path = decodeURIComponent(url.pathname);
      const marker = /\/(orders|updates|actions|sessions|errors|ops|prepayments)\//u.exec(path);
      assert.ok(marker, 'only expected journal/order/session paths');
      const key = path.slice(marker.index + 1);
      if (key === attemptKey) assert.equal(url.hostname, 'signed-storage.example.com');
      if (url.hostname === 'signed-storage.example.com') assert.equal(headers.get('authorization'), null);
      const current = data.get(key);
      if (method === 'GET') return current ? new Response(current.text, { status: 200,
        headers: { 'content-type': 'application/json', etag: current.etag } }) : new Response(null, { status: 404 });
      if (method === 'DELETE') { data.delete(key); return new Response(null, { status: 200 }); }
      assert.equal(method, 'PUT');
      if ((headers.get('if-none-match') === '*' && current) ||
          (headers.has('if-match') && headers.get('if-match') !== current?.etag)) return new Response(null, { status: 412 });
      return put(key, String(options.body));
    }
    if (url.hostname === 'api.telegram.org') {
      const operation = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'sendMessage', 'editMessageText'].includes(operation));
      if (operation !== 'answerCallbackQuery') messages.push(JSON.parse(options.body));
      return Response.json({ ok: true, result: { message_id: 7 } });
    }
    if (url.hostname === 'api.novaposhta.ua') {
      outbound.push('waybill');
      waybills.push(JSON.parse(options.body).methodProperties);
      assert.equal(JSON.parse(options.body).methodProperties.AfterpaymentOnGoodsCost, cod.toFixed(2));
      if (mutateDuringCarrier) put(orderKey, JSON.stringify({ ...order, city: 'ConcurrentEdit' }));
      return Response.json({ success: true, data: [{ IntDocNumber: ttn, Ref: 'synthetic-carrier-ref' }], errors: [], warnings: [] });
    }
    assert.equal(url.hostname, 'api.checkbox.ua', 'no other vendor egress');
    outbound.push(url.pathname);
    if (url.pathname === '/api/v1/cash-registers/info') return Response.json({ id: registerId,
      fiscal_number: fiscalNumber, is_test: false, has_shift: !closedShift });
    if (url.pathname === '/api/v1/cashier/signinPinCode') return Response.json({ access_token: 'synthetic.access.token' });
    if (mixed) {
      if (url.pathname === '/api/v1/cashier/shift') {
        return Response.json({ id: shiftId, cash_register: { id: registerId, active: true },
          status: closedShift ? 'CLOSED' : 'OPENED', taxes: [{ code: 8 }] });
      }
      if (url.pathname === '/api/v1/prepayment-receipts') {
        assert.equal(method, 'POST');
        const saved = JSON.parse(data.get(orderKey).text);
        assert.equal(saved.ttn, ttn);
        assert.ok(saved.prepaymentReceivedAt, 'same click records operator attestation, not a bank verification');
        assert.equal(saved.prepaymentTransactionId, '');
        assert.equal(saved.checkboxDeliveryIntent.state, 'linked_hold');
        assert.equal(JSON.parse(data.get(attemptKey).text).state, 'advance_reserved');
        const payload = JSON.parse(options.body);
        assert.equal(payload.id, advanceId);
        assert.deepEqual(payload.goods.map(({ good, quantity }) => [good.code, good.price, quantity]), sample ? sample.goods : bundle
          ? [['MIVA-BED-INDIVIDUAL', 270000, 1000]] : fittedEuro
          ? [['MIVA-BED-EURO', 180000, 1000], ['MIVA-SHEET-FITTED-TIER-450', 45000, 1000]]
          : [['MIVA-BED-200', 175000, 1000]]);
        assert.equal(payload.payments[0].value, advance * 100);
        assert.equal(payload.ettn, ttn);
        assert.deepEqual(payload.delivery,sendEmail ? {emails:['test@example.com']} : undefined);
        if (advanceStatus === 'unknown') throw new Error('simulated lost fiscal reply');
        if (advanceStatus === 'pending') return Response.json({ ...advanceDone, status: 'CREATED', fiscal_code: null,
          pre_payment_relation_id: null, fiscal_date: null }, { status: 201 });
        return Response.json(advanceDone, { status: 201 });
      }
      if (url.pathname === `/api/v1/receipts/${advanceId}`) {
        return advanceStatus === 'pending' ? Response.json({}, { status: 429 }) : Response.json(advanceDone);
      }
      if (url.pathname === `/api/v1/prepayment-receipts/${relationId}`) {
        return Response.json({ relation_id: relationId, pre_payment_status: 'PARTIAL_PAID', total_sum: total * 100,
          paid_sum: advance * 100, left_to_pay: (cod - (wrongChain ? 1 : 0)) * 100, receipt_chain: { pre_payment_receipts: [advanceId] } });
      }
      assert.equal(url.pathname, '/api/v1/ettn/prepayment', 'never sell or send a manual receipt');
      assert.equal(method, 'POST');
      const state = JSON.parse(data.get(attemptKey).text);
      assert.equal(state.state, 'project_reserved');
      assert.equal(state.relationId, relationId);
      const payload = JSON.parse(options.body);
      assert.equal(payload.receiptRelationId, relationId);
      assert.equal(payload.receipt_body.relationId, relationId);
      assert.equal(payload.receipt_body.payments[0].ettn, ttn);
      assert.equal(payload.receipt_body.payments[0].value, cod * 100);
      assert.deepEqual(payload.receipt_body.delivery,sendEmail ? {emails:['test@example.com']} : undefined);
      return Response.json({ id: projectId, ettnNumber: ttn, receiptRelationId: relationId, totalSum: cod * 100,
        cashRegister: { id: registerId }, status: 'created' });
    }
    assert.equal(url.pathname, '/api/v1/ettn', 'only a deferred project, never a receipt or SMS endpoint');
    assert.equal(method, 'POST');
    assert.equal(JSON.parse(data.get(orderKey).text).ttn, ttn);
    assert.equal(JSON.parse(data.get(orderKey).text).checkboxDeliveryIntent.state, 'pilot_hold');
    assert.equal(JSON.parse(data.get(attemptKey).text).state, 'unknown');
    const payload = JSON.parse(options.body);
    assert.equal(payload.receipt_body.payments[0].value, 175000);
    assert.equal(payload.receipt_body.delivery, undefined);
    return Response.json({ id: projectId, ettnNumber: ttn, status: 'created', provider: 'novapost',
      cashRegister: { id: registerId }, totalSum: 175000 });
  };
  const update = payload => handler({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': siteId, 'x-nf-deploy-id': 'synthetic-deploy' },
  blobs: Buffer.from(JSON.stringify({ url: 'https://ordinary-blobs.invalid', token: 'synthetic-blob-token' })).toString('base64'),
  body: JSON.stringify({ update_id: ++updateId, ...payload }) });
  const type = text => update({message:{chat:{id:42,type:'private'},from:{id:42,is_bot:false},text,message_id:8}});
  const click = (action, suppliedNonce = shipment.linkedCheckout ? nonce : undefined) => update({ callback_query: { id: 'synthetic',
    data: `${action}:${['np_create','np_bundle','np_email'].includes(action) && suppliedNonce ? `${suppliedNonce}:` : ''}${id}`,
    from: { id: 42, is_bot: false }, message: { chat: { id: 42, type: 'private' }, message_id: 7 } } });
  try {
    if (callback) {
      await callback({ click, type, messages, outbound, data, orderKey, attemptKey, waybills });
      return;
    }
    assert.equal((await click('np_create')).statusCode, 200);
    assert.deepEqual(outbound, ['waybill', '/api/v1/cash-registers/info', '/api/v1/cashier/signinPinCode', '/api/v1/ettn']);
    assert.equal(JSON.parse(data.get(attemptKey).text).state, 'created');
    assert.match(messages.at(-1).text, /створено в Checkbox Delivery/u);
    assert.match(messages.at(-1).text, /Фінальний чек ще не підтверджено/u);
    assert.equal((await click('np_create')).statusCode, 200);
    assert.equal((await click('fiscal_preview')).statusCode, 200);
    assert.match(messages.at(-1).text, /щоб не оформити другий чек/u);
    assert.equal((await click('cb_ettn_status')).statusCode, 200);
    assert.match(messages.at(-1).text, /створено в Checkbox Delivery/u);
    assert.equal(outbound.length, 4);
    assert.equal(JSON.parse(data.get(orderKey).text).receiptNumber, '');
    assert.equal(JSON.parse(data.get(orderKey).text).fiscalReceipt, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

test('one Telegram confirmation saves the new waybill, reserves it, then requests one Checkbox project', checkoutFixture);

for (const late of [false,true]) test('recognition only updates its live session: late='+late,()=>checkoutFixture({
  draftTest:true,onExtract:data=>{if(late)data.delete('sessions/42.json')},
  callback:async({type,data,outbound,messages})=>{
    const sess=data.get('sessions/42.json');
    sess.text=JSON.stringify({mode:'await_order_input',previewMessageId:7});
    assert.equal((await type('Тестове замовлення постільної білизни 1750 грн')).statusCode,200);
    if(late) assert.equal(data.has('sessions/42.json'),false);
    else {
      const current=JSON.parse(data.get('sessions/42.json').text);
      assert.equal(current.mode,'confirm_ai_order');
      assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='discard:ai:'+current.draft.id));
    }
    assert.deepEqual(outbound,[]);
  }
}));

for (const mode of ['inline','keyboard']) test('cancel a saved draft using '+mode+' and refuse replay',()=>checkoutFixture({
  mode:'linked',draftTest:true,
  callback:async({click,type,data,orderKey,messages,outbound})=>{
    const sess=data.get('sessions/42.json');
    sess.text=JSON.stringify({...JSON.parse(sess.text),updatedAt:new Date().toISOString(),previewMessageId:7});
    const result=mode==='inline'?await click('card_cancel'):await type('❌ Скасувати');
    assert.equal(result.statusCode,200);
    assert.equal(JSON.parse(data.get(orderKey).text).status,'cancelled');
    assert.equal(data.has('sessions/42.json'),false);
    assert.match(messages.map(m=>m.text).join(' '),/Скасовано картку/);
    data.set('sessions/42.json',sess);
    await click('np_create');
    assert.match(messages.at(-1).text,/скасовано/);
    assert.deepEqual(outbound,[]);
  }
}));

test('cancelling old draft cannot clear a different active session or cancel issued TTN',()=>checkoutFixture({
  mode:'linked',draftTest:true,
  callback:async({click,data,orderKey,messages,outbound})=>{
    const current=data.get('sessions/42.json');
    current.text=JSON.stringify({mode:'confirm_ai_order',draft:{id:'MIVA-IG-261221-ABC123'}});
    await click('discard:ai');
    assert.equal(data.get('sessions/42.json'),current);
    const card=data.get(orderKey);
    card.text=JSON.stringify({...JSON.parse(card.text),ttn:'20450000000011'});
    await click('card_cancel');
    assert.match(messages.at(-1).text,/Картку не скасовано/);
    assert.equal(JSON.parse(data.get(orderKey).text).cancelledAt,null);
    assert.equal(data.get('sessions/42.json'),current);
    assert.deepEqual(outbound,[]);
  }
}));

test('switching to 5 kg changes both seat and gross weight, never COD, label or declared value',()=>checkoutFixture({
  mode:'linked',advancePaused:true,
  callback:async({click,outbound,data,waybills})=>{
    await click('np_pack:5');
    const preview=JSON.parse(data.get('sessions/42.json').text);
    assert.deepEqual(outbound,[]);
    await click('np_create',preview.shipment.linkedCheckout.nonce);
    assert.deepEqual(outbound,['waybill']);
    const [payload]=waybills;
    assert.equal(payload.Weight,'5');
    assert.deepEqual(payload.OptionsSeat,[{volumetricLength:'39',volumetricWidth:'23',volumetricHeight:'21',weight:'5'}]);
    assert.equal(payload.Cost,'1750');
    assert.equal(payload.AfterpaymentOnGoodsCost,'1550.00');
    assert.equal(payload.InfoRegClientBarcodes,'Synthetic');
  }
}));

test('colour code edits only a matching preview and survives the carrier save, not a second order',()=>checkoutFixture({
  mode:'linked',advancePaused:true,
  callback:async({click,type,messages,outbound,data,orderKey,waybills})=>{
    const stored=data.get('sessions/42.json'), s=JSON.parse(stored.text);
    s.shipment.description='моховий';
    s.previewMessageId=7;
    s.updatedAt=new Date().toISOString();
    stored.text=JSON.stringify(s);
    await type('Бордо01');
    assert.match(messages.at(-1).text,/Напис не змінено/);
    await type('Моховий33');
    const preview=JSON.parse(data.get('sessions/42.json').text);
    assert.equal(preview.shipment.description,'Моховий33');
    assert.deepEqual(outbound,[]);
    await click('np_create');
    assert.deepEqual(outbound,[],'old confirmation cannot submit an earlier label');
    await click('np_create',preview.shipment.linkedCheckout.nonce);
    assert.deepEqual(outbound,['waybill']);
    assert.equal(waybills[0].Description,'Моховий33');
    assert.equal(waybills[0].InfoRegClientBarcodes,'Моховий33');
    const order=JSON.parse(data.get(orderKey).text);
    assert.deepEqual(order.novaPoshtaLabel,{ttn:order.ttn,text:'Моховий33'});
    assert.match(JSON.stringify(messages),/Передано в Нову пошту: <b>Моховий33/);
    await type('Моховий34');
    assert.match(messages.at(-1).text,/Напис не змінено/);
    assert.deepEqual(outbound,['waybill']);
  }
}));

test('with automatic advances paused, Telegram saves the controlled waybill without any Checkbox call', () => checkoutFixture({
  mode: 'linked', advancePaused: true, closedShift: true,
  callback: async ({ click, messages, outbound, data, orderKey, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.deepEqual(outbound, ['waybill']);
    const saved = JSON.parse(data.get(orderKey).text);
    assert.equal(saved.ttn, '20450000000011');
    assert.equal(saved.checkboxDeliveryIntent.state, 'linked_hold');
    assert.equal(saved.receiptNumber, '');
    assert.equal(data.has(attemptKey), false);
    assert.match(messages.at(-1).text, /Автофіскалізація авансу на паузі/u);
  }
}));

test('same Telegram click attests the card advance, issues it and links the actual TTN once', () => checkoutFixture({
  mode: 'linked', callback: async ({ click, messages, outbound, data, orderKey, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.equal(JSON.parse(data.get(attemptKey).text).state, 'created');
    assert.match(messages.at(-2).text, /Аванс фіскалізовано.*Проєкт на залишок прив’язано/u);
    assert.match(messages.at(-2).text, /зараз його ще не підтверджено/u);
    assert.match(messages.at(-1).text, /Проєкт є/u);
    const saved = JSON.parse(data.get(orderKey).text);
    assert.equal(saved.receiptNumber, '');
    assert.equal(saved.fiscalReceipt, undefined);
    assert.equal((await click('np_create')).statusCode, 200);
    assert.equal((await click('novapay_confirm')).statusCode, 200);
    assert.equal((await click('fiscal_preview')).statusCode, 200);
    assert.equal(outbound.filter(path => path === 'waybill').length, 1);
    assert.equal(outbound.filter(path => path === '/api/v1/prepayment-receipts').length, 1);
    assert.equal(outbound.filter(path => path === '/api/v1/ettn/prepayment').length, 1);
    assert.match(messages.at(-1).text, /щоб не оформити другий чек/u);
    assert.doesNotMatch(JSON.stringify(messages), /mono_card:|novapay_check:|cb_ettn_status:/u);
  }
}));

test('one individual set: explicitly attest the 2700 bundle once, link 1350 advance and 1350 COD', () => checkoutFixture({
  mode: 'linked', bundle: true, callback: async ({ click, messages, outbound, data, attemptKey }) => {
    await click('np_pack:2');
    const preview = messages.at(-1);
    const nonce = JSON.parse(data.get('sessions/42.json').text).shipment.linkedCheckout.nonce;
    assert.match(preview.text, /1 індивідуальний комплект за 2700\.00 грн/u);
    assert.ok(preview.reply_markup.inline_keyboard.flat().some(button =>
      button.callback_data.startsWith('np_bundle:' + nonce + ':') && button.text.includes('1 комплект')));
    await click('np_create', nonce);
    await click('np_bundle');
    assert.deepEqual(outbound, []);
    await click('np_bundle', nonce);
    assert.equal(JSON.parse(data.get(attemptKey).text).state, 'created');
    assert.match(messages.at(-2).text, /Аванс фіскалізовано.*Проєкт на залишок прив’язано/u);
    await click('np_bundle', nonce);
    for (const path of ['waybill','/api/v1/prepayment-receipts','/api/v1/ettn/prepayment']) {
      assert.equal(outbound.filter(p => p === path).length, 1);
    }
  }
}));

test('individual bundle includes its extra duvet and pillowcases once at the stated total', () => {
  for (const extra of ['додаткова наволочка, 50/70, 1 шт', 'додаткові наволочки (2 шт), 70×70',
    'додаткові наволочки 50х70 (2 шт)', 'додаткова наволочка 50×70']) {
    const text = customSummary.replace('. Загальна', '; ' + extra + '. Загальна').replace('2700', '3 050');
    const line = quotedIndividualSet(text, 3050);
    assert.deepEqual([line.sku, line.quantity, line.unitPrice], ['MIVA-BED-INDIVIDUAL', 1, 3050]);
    assert.equal(quotedIndividualSet(text, 2700), null);
    assert.equal(quotedIndividualSet(text.replace(extra, extra + ' за 350 грн'), 3050), null);
    assert.equal(quotedIndividualSet(text.replace(extra, extra + '; ' + extra), 3050), null);
  }
});

test('an individual set cannot absorb another product, quantity, conflicting price or placeholder', () => {
  for (const summary of [customSummary.replace('2700','2750'), customSummary.replace('155х210','155х210 за 900 грн'),
    customSummary.replace('2 шт', '1 або 2 шт'), customSummary.replace('2 шт', '2 шт), 50/70; додаткова наволочка (2 шт'),
    '2 ' + customSummary, customSummary + '; рушники', 'Комплект двоспальний', 'Комплект індивідуальний розмір + плед']) {
    assert.equal(quotedIndividualSet(summary, 2700), null);
  }
  assert.equal(quotedIndividualSet('Комплект індивідуальний розмір', 1), null);
});

for (const sample of [
  {text:'комплект постільної білизни, однотон, Євро — 1 шт.; наволочки (2 шт), 50/70 — кількість 1 комплект',total:1800,goods:[['MIVA-BED-EURO',180000,1000]]},
  {text:'Комплект постільної білизни, сімейний; Наволочки (2 шт), розмір 70/70',total:1950,goods:[['MIVA-BED-FAMILY',195000,1000]]},
  {text:'Комплект постільної білизни, євро двоспальний, кількість 2; наволочки (2 шт) 70/70',total:3700,goods:[['MIVA-BED-EURO-2',185000,2000]]}
]) test('linked Telegram checkout with 200 advance for ' + sample.total, () => checkoutFixture({
  mode:'linked', sample, callback:async ({click, outbound, data, attemptKey})=>{
    await click('np_create');
    assert.equal(JSON.parse(data.get(attemptKey).text).state,'created');
    assert.equal(outbound.filter(x=>x==='/api/v1/prepayment-receipts').length,1);
    assert.equal(outbound.filter(x=>x==='/api/v1/ettn/prepayment').length,1);
  }
}));

test('Telegram links a Euro set and a 165x200x25 fitted sheet with a 200 advance and 2050 due', () => checkoutFixture({
  mode: 'linked', fittedEuro: true, callback: async ({ click, messages, outbound, data, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.equal(JSON.parse(data.get(attemptKey).text).state, 'created');
    assert.match(messages.at(-2).text, /Аванс фіскалізовано.*Проєкт на залишок прив’язано/u);
    assert.equal(outbound.filter(path => path === '/api/v1/prepayment-receipts').length, 1);
    assert.equal(outbound.filter(path => path === '/api/v1/ettn/prepayment').length, 1);
  }
}));

for (const [advanceStatus, wrongChain, state, notice] of [
  ['unknown', false, 'advance_reserved', /Статус чека авансу невідомий/u],
  ['pending', false, 'advance_processing', /ще не підтвердив фіскалізацію/u],
  ['done', true, 'project_reserved', /Аванс фіскалізовано, але проєкт на залишок не надіслано/u]
]) {
  test(`linked checkout is safe after advance ${advanceStatus} (chain mismatch=${wrongChain})`, () => checkoutFixture({
    mode: 'linked', advanceStatus, wrongChain, callback: async ({ click, messages, outbound, data, orderKey, attemptKey }) => {
      assert.equal((await click('np_create')).statusCode, 200);
      assert.equal(JSON.parse(data.get(attemptKey).text).state, state);
      assert.match(messages.at(-1).text, notice);
      assert.ok(JSON.parse(data.get(orderKey).text).ttn);
      await click('np_create');
      assert.equal(outbound.filter(path => path === '/api/v1/prepayment-receipts').length, 1);
      assert.equal(outbound.filter(path => path === '/api/v1/ettn/prepayment').length, 0);
    }
  }));
}

test('pre-activation Telegram preview cannot quietly attest or fiscalize a mixed payment', () => checkoutFixture({
  mode: 'linked', stale: true, callback: async ({ click, messages, outbound, data, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.doesNotMatch(JSON.stringify(messages), /Аванс фіскалізовано/u);
    assert.match(messages.at(-1).text, /Картка або суми змінилися/u);
    assert.deepEqual(outbound, []);
    assert.equal(data.has(attemptKey), false);
  }
}));

test('a stale callback for the same card cannot attest the current mixed payment', () => checkoutFixture({
  mode: 'linked', callback: async ({ click, messages, outbound }) => {
    assert.equal((await click('np_create', 'olderNonce12')).statusCode, 200);
    assert.match(messages.at(-1).text, /Картка або суми змінилися/u);
    assert.deepEqual(outbound, []);
  }
}));

test('a concurrent canonical card edit after carrier POS creation suppresses fiscal calls and preserves the edit', () => checkoutFixture({
  mode: 'linked', mutateDuringCarrier: true, callback: async ({ click, messages, outbound, data, orderKey, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.deepEqual(outbound, ['/api/v1/cash-registers/info', '/api/v1/cashier/signinPinCode', '/api/v1/cashier/shift', 'waybill']);
    assert.equal(data.has(attemptKey), false);
    assert.equal(JSON.parse(data.get(orderKey).text).city, 'ConcurrentEdit');
    assert.match(messages.at(-1).text, /Не створюйте другу ТТН/u);
  }
}));

test('a closed production shift is reported before creating a waybill or consuming the fiscal journal', () => checkoutFixture({
  mode: 'linked', closedShift: true, callback: async ({ click, outbound, messages, data, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.deepEqual(outbound, ['/api/v1/cash-registers/info', '/api/v1/cashier/signinPinCode', '/api/v1/cashier/shift']);
    assert.match(messages.at(-1).text, /ТТН не створено.*відкриту зміну/u);
    assert.equal(data.has(attemptKey), false);
  }
}));

test('only explicit email selection applies to both linked documents; selection invalidates old button',()=>checkoutFixture({
  mode:'linked',sendEmail:true,callback:async ({click,data,attemptKey,outbound})=>{
    await click('np_email');
    const stamp = JSON.parse(data.get('sessions/42.json').text).shipment.linkedCheckout;
    assert.equal(stamp.sendEmail,true);
    await click('np_create');
    assert.deepEqual(outbound,[]);
    await click('np_create',stamp.nonce);
    assert.equal(JSON.parse(data.get(attemptKey).text).state,'created');
  }
}));

test('an order created before the cutover never enters linked checkout even on a newly issued TTN', () => checkoutFixture({
  mode: 'linked', createdBeforeCutover: true, callback: async ({ click, outbound, data, attemptKey }) => {
    assert.equal((await click('np_create')).statusCode, 200);
    assert.deepEqual(outbound, ['waybill']);
    assert.equal(data.has(attemptKey), false);
  }
}));
