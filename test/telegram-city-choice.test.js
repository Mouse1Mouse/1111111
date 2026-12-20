import assert from 'node:assert/strict';
import test from 'node:test';
import { handler } from '../netlify/functions/telegram-webhook.js';

// Every fetch below is intercepted. No real Telegram, Nova Poshta, Netlify,
// fiscal, or payment request is allowed to leave this test process.
test('Telegram city choice carries the selected settlement into a TTN preview', async () => {
  const originalFetch = globalThis.fetch;
  const names = [
    'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS',
    'NOVA_POSHTA_API_KEY', 'NOVA_POSHTA_DEFAULT_SENDER_WAREHOUSE',
    'NOVA_POSHTA_SENDER_REF', 'NOVA_POSHTA_SENDER_ADDRESS_REF',
    'NOVA_POSHTA_SENDER_CONTACT_REF', 'NOVA_POSHTA_SENDER_CITY_REF', 'NOVA_POSHTA_SENDER_PHONE'
  ];
  const oldEnv = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, {
    TELEGRAM_WEBHOOK_SECRET: 'fake-webhook-secret',
    TELEGRAM_BOT_TOKEN: 'fake-bot-token',
    TELEGRAM_OPERATOR_CHAT_IDS: '42',
    NOVA_POSHTA_API_KEY: 'fake-np-key',
    NOVA_POSHTA_DEFAULT_SENDER_WAREHOUSE: 'Нетішин, №2'
  });

  const orderId = 'MIVA-TEST-ORDER';
  const storage = new Map([[`orders/${orderId}.json`, JSON.stringify({
    id: orderId, status: 'ready_to_ship', customerName: 'Тестовий Клієнт',
    phone: '+380671111111', city: 'Неті', branch: 'Відділення №1',
    totalAmount: 1925, codAmount: 1725, itemsSummary: 'Комплект', color: 'Рожевий'
  })]]);
  const telegramRequests = [];
  const npRequests = [];
  const settlement = {
    Ref: 'netishyn-settlement-ref', DeliveryCity: 'netishyn-city-ref',
    MainDescription: 'Нетішин', Present: 'м. Нетішин, Хмельницька обл.'
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', etag: 'fake-etag' }
  });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'fake-blobs.invalid') {
      const marker = '/site:miva-instagram-orders/';
      assert.ok(url.pathname.includes(marker), `Unexpected mock storage path: ${url.pathname}`);
      const key = decodeURIComponent(url.pathname.split(marker)[1]);
      const method = String(options.method || 'get').toLowerCase();
      if (method === 'get') return storage.has(key) ? json(JSON.parse(storage.get(key))) : new Response(null, { status: 404 });
      if (method === 'put') {
        storage.set(key, String(options.body));
        return new Response(null, { status: 200, headers: { etag: 'fake-etag' } });
      }
      if (method === 'delete') {
        storage.delete(key);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected mock storage method: ${method}`);
    }
    if (url.hostname === 'api.telegram.org') {
      const method = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'editMessageText', 'sendMessage'].includes(method));
      telegramRequests.push({ method, payload: JSON.parse(options.body) });
      return json({ ok: true, result: { message_id: 7 } });
    }
    if (url.hostname === 'api.novaposhta.ua') {
      const body = JSON.parse(options.body);
      npRequests.push(body);
      const method = body.calledMethod;
      let data;
      if (method === 'getCounterparties') data = [{ Ref: 'sender-ref', City: 'sender-city-ref', Description: 'Тестовий відправник' }];
      else if (method === 'getCounterpartyContactPersons') data = [{ Ref: 'contact-ref', Phones: '380671111111' }];
      else if (method === 'searchSettlements') data = [{ Addresses: [settlement] }];
      else if (method === 'getWarehouses') {
        assert.equal(Object.hasOwn(body.methodProperties, 'CityName'), false);
        assert.equal(Object.hasOwn(body.methodProperties, 'CityRef'), false);
        assert.equal(body.methodProperties.SettlementRef, 'netishyn-settlement-ref');
        const number = String(body.methodProperties.WarehouseId || '1');
        data = [{ Ref: `warehouse-${number}`, Number: number, Description: `Відділення №${number}`,
          SettlementDescription: 'Нетішин', CityRef: 'netishyn-city-ref', WarehouseStatus: 'Working' }];
      } else throw new Error(`Forbidden Nova Poshta method: ${body.modelName}.${method}`);
      return json({ success: true, data });
    }
    throw new Error(`Forbidden network destination: ${url.hostname}`);
  };

  const event = (callbackData) => ({
    httpMethod: 'POST',
    headers: {
      'x-telegram-bot-api-secret-token': 'fake-webhook-secret',
      'x-nf-site-id': 'fake-site', 'x-nf-deploy-id': 'fake-deploy'
    },
    blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'fake-token' })).toString('base64'),
    body: JSON.stringify({ callback_query: {
      id: 'fake-callback', data: callbackData, message: { chat: { id: 42 }, message_id: 7 }
    } })
  });
  try {
    const first = await handler(event(`np_prepare:${orderId}`));
    assert.equal(first.statusCode, 200);
    const choiceSession = JSON.parse(storage.get('sessions/42.json'));
    assert.equal(choiceSession.mode, 'choose_np_settlement');
    assert.equal(choiceSession.settlementRole, 'recipient');
    assert.equal(choiceSession.settlements[0].Ref, 'netishyn-settlement-ref');
    assert.ok(telegramRequests.some(({ payload }) => payload.reply_markup?.inline_keyboard?.flat()
      .some((button) => button.callback_data === `np_city:0:${orderId}`)));

    const second = await handler(event(`np_city:0:${orderId}`));
    assert.equal(second.statusCode, 200);
    const previewSession = JSON.parse(storage.get('sessions/42.json'));
    assert.equal(previewSession.mode, 'confirm_nova_poshta_ttn');
    assert.equal(previewSession.shipmentOptions.recipientSettlementRef, 'netishyn-settlement-ref');
    assert.equal(previewSession.shipment.recipientCityName, 'Нетішин');
    assert.equal(previewSession.shipment.warehouseNumber, '1');
    assert.equal(previewSession.shipment.weight, 2);
    assert.deepEqual(previewSession.shipment.dimensions, { length: 33, width: 23, height: 10 });
    const buttons = telegramRequests.at(-1).payload.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some(b=>b.callback_data==='np_pack:5:'+orderId && b.text.includes('39×23×21')));
    const {weight,dimensions,...details}=previewSession.shipment;
    await handler(event('np_pack:5:'+orderId));
    const large=JSON.parse(storage.get('sessions/42.json')).shipment;
    assert.deepEqual(large,{...details,weight:5,dimensions:{length:39,width:23,height:21}});
    await handler(event('np_pack:2:'+orderId));
    assert.deepEqual(JSON.parse(storage.get('sessions/42.json')).shipment,{...details,weight,dimensions});
    assert.ok(telegramRequests.some(({ payload }) => payload.reply_markup?.inline_keyboard?.flat()
      .some((button) => button.callback_data === `np_create:${orderId}`)));
    assert.ok(npRequests.every(({ calledMethod }) => calledMethod !== 'save'));
    assert.equal(JSON.parse(storage.get(`orders/${orderId}.json`)).ttn, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) {
      if (oldEnv[name] === undefined) delete process.env[name];
      else process.env[name] = oldEnv[name];
    }
  }
});
