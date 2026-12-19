import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrder, markPrepaymentReceived } from '../netlify/lib/order-core.js';
import { handler } from '../netlify/functions/telegram-webhook.js';

test('unknown waybill result retains its action claim and offers manual verification only', async () => {
  const names = ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS', 'NOVA_POSHTA_API_KEY'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret', TELEGRAM_BOT_TOKEN: 'synthetic-bot',
    TELEGRAM_OPERATOR_CHAT_IDS: '42', NOVA_POSHTA_API_KEY: 'synthetic-key' });
  const id = 'MIVA-UNKNOWN-TEST';
  const order = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Synthetic item', totalAmount: 1750, prepaymentAmount: 0 }, { now: '2026-01-02T03:04:05.000Z' });
  const shipment = { recipientName: 'Synthetic Customer', recipientPhone: '380671111111', recipientCityName: 'Test',
    customerOrderNumber: '100', warehouseNumber: '1', totalAmount: 1750, codAmount: 1750, weight: 2,
    dimensions: { length: 44, width: 34, height: 5 }, seatsAmount: 1, description: 'Synthetic 100',
    deliveryPayer: 'Recipient', sender: { cityRef: 'city', ref: 'sender', addressRef: 'address', contactRef: 'contact', phone: '380671111111' } };
  const keySession = 'sessions/42.json';
  const keyAction = `actions/create-ttn/${id}.json`;
  const session = { mode: 'confirm_nova_poshta_ttn', orderId: id, shipment };
  const values = new Map([[`orders/${id}.json`, JSON.stringify(order)], [keySession, JSON.stringify(session)]]);
  const seen = []; let providerCalls = 0; let loseClaimEtag = false;
  const ok = (payload) => new Response(JSON.stringify(payload), { status: 200,
    headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input)); const method = String(options.method || 'get').toLowerCase();
    if (url.hostname === 'fake-blobs.invalid') {
      const path = decodeURIComponent(url.pathname);
      const marker = ['/actions/', '/sessions/', '/orders/', '/updates/', '/errors/'].find(part => path.includes(part));
      assert.ok(marker, 'unexpected synthetic blob key');
      const key = path.slice(path.indexOf(marker) + 1);
      seen.push({ method, key });
      if (method === 'get') return values.has(key) ? new Response(values.get(key), { status: 200,
        headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } }) : new Response(null, { status: 404 });
      if (method === 'put') {
        if (key === keyAction && values.has(key)) return new Response(null, { status: 412 });
        if (key === keyAction && loseClaimEtag) {
          // A write may have landed while its acknowledgement lacks an ETag.
          // The caller must not send a waybill request on this uncertainty.
          values.set(key, String(options.body)); return new Response(null, { status: 200 });
        }
        values.set(key, String(options.body)); return new Response(null, { status: 200, headers: { etag: 'synthetic-etag' } });
      }
      if (method === 'delete') { values.delete(key); return new Response(null, { status: 200 }); }
      throw new Error('unexpected synthetic store method');
    }
    if (url.hostname === 'api.telegram.org') {
      const methodName = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'sendMessage', 'editMessageText'].includes(methodName));
      seen.push({ method: methodName, payload: JSON.parse(options.body) });
      return ok({ ok: true, result: { message_id: 7 } });
    }
    if (url.hostname === 'api.novaposhta.ua') {
      providerCalls++;
      assert.equal(options.redirect, 'error');
      throw new TypeError('synthetic timeout after possible send');
    }
    throw new Error('unexpected network in synthetic test');
  };
  let update = 500;
  const event = () => ({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': 'synthetic-site', 'x-nf-deploy-id': 'synthetic-deploy' },
    blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'synthetic-token' })).toString('base64'),
    body: JSON.stringify({ update_id: ++update, callback_query: { id: 'synthetic-callback', data: `np_create:${id}`,
      message: { chat: { id: 42 }, message_id: 7 } } }) });
  try {
    assert.equal((await handler(event())).statusCode, 200);
    assert.equal(providerCalls, 1);
    assert.ok(values.has(keyAction), `synthetic keys: ${JSON.stringify([...values.keys()])}`);
    assert.equal(seen.some(x => x.method === 'delete' && x.key === keyAction), false);
    const message = seen.findLast(x => x.method === 'editMessageText' || x.method === 'sendMessage').payload;
    assert.match(message.text, /Результат створення ТТН невідомий/);
    assert.doesNotMatch(message.text, /Checkbox Delivery/);
    assert.match(JSON.stringify(message.reply_markup), /ttn:/);
    assert.doesNotMatch(JSON.stringify(message.reply_markup), /np_create:/);
    values.set(keySession, JSON.stringify(session)); // emulate an old stale preview
    await handler(event());
    assert.equal(providerCalls, 1, 'replaying the stale preview must not send another write in this model');

    // Independent synthetic case: successful-looking storage response has no
    // ETag, even though its write may have landed. No provider POST is made.
    values.delete(keyAction); values.set(keySession, JSON.stringify(session));
    loseClaimEtag = true; seen.length = 0;
    assert.equal((await handler(event())).statusCode, 200);
    assert.equal(providerCalls, 1);
    assert.ok(values.has(keyAction));
    const unverified = seen.findLast(x => x.method === 'editMessageText' || x.method === 'sendMessage').payload;
    assert.match(unverified.text, /не надіслано/);
    assert.doesNotMatch(JSON.stringify(unverified.reply_markup), /np_create:/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) { if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
  }
});

test('returned TTN is shown and claim retained when saving the order fails', async () => {
  const names = ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS', 'NOVA_POSHTA_API_KEY'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret', TELEGRAM_BOT_TOKEN: 'synthetic-bot',
    TELEGRAM_OPERATOR_CHAT_IDS: '42', NOVA_POSHTA_API_KEY: 'synthetic-key' });
  const id = 'MIVA-SAVE-FAIL-TEST';
  const order = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Synthetic item', totalAmount: 1750, prepaymentAmount: 0 }, { now: '2026-01-02T03:04:05.000Z' });
  const shipment = { recipientName: 'Synthetic Customer', recipientPhone: '380671111111', recipientCityName: 'Test',
    customerOrderNumber: '100', warehouseNumber: '1', totalAmount: 1750, codAmount: 1750, weight: 2,
    dimensions: { length: 44, width: 34, height: 5 }, seatsAmount: 1, description: 'Synthetic 100',
    deliveryPayer: 'Recipient', sender: { cityRef: 'city', ref: 'sender', addressRef: 'address', contactRef: 'contact', phone: '380671111111' } };
  const keySession = 'sessions/42.json';
  const keyAction = `actions/create-ttn/${id}.json`;
  const session = { mode: 'confirm_nova_poshta_ttn', orderId: id, shipment };
  const values = new Map([[`orders/${id}.json`, JSON.stringify(order)], [keySession, JSON.stringify(session)]]);
  const seen = []; let providerCalls = 0;
  const ok = (payload) => new Response(JSON.stringify(payload), { status: 200,
    headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input)); const method = String(options.method || 'get').toLowerCase();
    if (url.hostname === 'fake-blobs.invalid') {
      const path = decodeURIComponent(url.pathname);
      const marker = ['/actions/', '/sessions/', '/orders/', '/updates/', '/errors/'].find(part => path.includes(part));
      assert.ok(marker, 'unexpected synthetic blob key');
      const key = path.slice(path.indexOf(marker) + 1);
      seen.push({ method, key });
      if (method === 'get') return values.has(key) ? new Response(values.get(key), { status: 200,
        headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } }) : new Response(null, { status: 404 });
      if (method === 'put') {
        if (key === `orders/${id}.json`) return new Response(null, { status: 403 });
        if (key === keyAction && values.has(key) && new Headers(options.headers).has('If-None-Match')) return new Response(null, { status: 412 });
        values.set(key, String(options.body)); return new Response(null, { status: 200, headers: { etag: 'synthetic-etag' } });
      }
      if (method === 'delete') { values.delete(key); return new Response(null, { status: 200 }); }
      throw new Error('unexpected synthetic store method');
    }
    if (url.hostname === 'api.telegram.org') {
      const methodName = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'sendMessage', 'editMessageText'].includes(methodName));
      seen.push({ method: methodName, payload: JSON.parse(options.body) });
      return ok({ ok: true, result: { message_id: 7 } });
    }
    if (url.hostname === 'api.novaposhta.ua') {
      providerCalls++;
      assert.equal(options.redirect, 'error');
      return ok({ success: true, data: [{ IntDocNumber: '20450000000001', Ref: 'synthetic-ref' }], errors: [], warnings: [] });
    }
    throw new Error('unexpected network in synthetic test');
  };
  let update = 800;
  const event = () => ({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': 'synthetic-site', 'x-nf-deploy-id': 'synthetic-deploy' },
    blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'synthetic-token' })).toString('base64'),
    body: JSON.stringify({ update_id: ++update, callback_query: { id: 'synthetic-callback', data: `np_create:${id}`,
      message: { chat: { id: 42 }, message_id: 7 } } }) });
  try {
    assert.equal((await handler(event())).statusCode, 200);
    assert.equal(providerCalls, 1);
    assert.ok(values.has(keyAction));
    assert.equal(seen.some(x => x.method === 'delete' && x.key === keyAction), false);
    const message = seen.findLast(x => x.method === 'editMessageText' || x.method === 'sendMessage').payload;
    assert.match(message.text, /20450000000001/);
    assert.match(message.text, /введіть його вручну/);
    assert.doesNotMatch(message.text, /Checkbox Delivery/);
    assert.doesNotMatch(JSON.stringify(message.reply_markup), /np_create:/);
    values.set(keySession, JSON.stringify(session));
    await handler(event());
    assert.equal(providerCalls, 1, 'replaying the stale preview must not repeat the carrier POST');
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) { if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
  }
});

test('only a newly persisted bot-created TTN gets a local Checkbox Delivery preview', async () => {
  const names = ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS', 'NOVA_POSHTA_API_KEY'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret', TELEGRAM_BOT_TOKEN: 'synthetic-bot',
    TELEGRAM_OPERATOR_CHAT_IDS: '42', NOVA_POSHTA_API_KEY: 'synthetic-key' });
  const now = new Date().toISOString();
  const freshId = 'MIVA-FRESH-PREVIEW';
  const oldId = 'MIVA-EXISTING-TTN';
  const manualId = 'MIVA-MANUAL-TTN';
  const newTtn = '20450000000011';
  const orderKey = id => `orders/${id}.json`;
  const makeOrder = (id, ttn = '') => markPrepaymentReceived(createOrder({
    id, ttn, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Комплект постільної білизни — двоспальний',
    totalAmount: 1750, prepaymentAmount: 200
  }, { now }), 200, now);
  const keySession = 'sessions/42.json';
  const orderBefore = new Map([
    [orderKey(freshId), JSON.stringify(makeOrder(freshId))],
    [orderKey(oldId), JSON.stringify({ ...makeOrder(oldId, '20450000000012'),
      novaPoshtaCreatedAt: '2026-01-02T03:04:05.000Z', novaPoshtaRef: 'synthetic-earlier-ref' })],
    [orderKey(manualId), JSON.stringify(makeOrder(manualId))]
  ]);
  const values = new Map(orderBefore);
  const shipment = { recipientName: 'Synthetic Customer', recipientPhone: '380671111111', recipientCityName: 'Test',
    customerOrderNumber: '100', warehouseNumber: '1', totalAmount: 1750, codAmount: 1550, weight: 2,
    dimensions: { length: 44, width: 34, height: 5 }, seatsAmount: 1, description: 'Synthetic 100',
    deliveryPayer: 'Recipient', sender: { cityRef: 'city', ref: 'sender', addressRef: 'address', contactRef: 'contact', phone: '380671111111' } };
  const putSession = orderId => values.set(keySession, JSON.stringify({
    mode: 'confirm_nova_poshta_ttn', orderId, shipment: { ...shipment, orderId }
  }));
  putSession(freshId);
  const telegram = [];
  const outbound = [];
  let carrierPosts = 0;
  const etag = 'synthetic-etag';
  const ok = payload => new Response(JSON.stringify(payload), { status: 200,
    headers: { 'content-type': 'application/json', etag } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || 'get').toLowerCase();
    outbound.push(url.hostname);
    if (url.hostname === 'api.netlify.com') {
      assert.match(url.pathname,/^\/api\/v1\/blobs\/synthetic-site\/site:miva-instagram-orders\/ops\//);
      return ok({url:'https://fake-blobs.invalid'+url.pathname});
    }
    if (url.hostname === 'fake-blobs.invalid') {
      const path = decodeURIComponent(url.pathname);
      const marker = ['/actions/', '/sessions/', '/orders/', '/updates/', '/errors/', '/ops/'].find(part => path.includes(part));
      assert.ok(marker, 'only existing storage namespaces can be touched');
      const key = path.slice(path.indexOf(marker) + 1);
      if (method === 'get') return values.has(key) ? new Response(values.get(key), { status: 200,
        headers: { 'content-type': 'application/json', etag } }) : new Response(null, { status: 404 });
      if (method === 'put') {
        if (values.has(key) && new Headers(options.headers).get('if-none-match') === '*') return new Response(null, { status: 412 });
        values.set(key, String(options.body));
        return new Response(null, { status: 200, headers: { etag } });
      }
      if (method === 'delete') { values.delete(key); return new Response(null, { status: 200 }); }
    } else if (url.hostname === 'api.telegram.org') {
      const operation = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'sendMessage', 'editMessageText'].includes(operation));
      telegram.push({ operation, payload: JSON.parse(options.body) });
      return ok({ ok: true, result: { message_id: 7 } });
    } else if (url.hostname === 'api.novaposhta.ua') {
      carrierPosts++;
      assert.equal(options.redirect, 'error');
      const request = JSON.parse(options.body);
      assert.equal(request.calledMethod, 'save');
      assert.equal(request.methodProperties.AfterpaymentOnGoodsCost, '1550.00');
      return ok({ success: true, data: [{ IntDocNumber: newTtn, Ref: 'synthetic-new-ref' }], errors: [], warnings: [] });
    }
    throw new Error('unexpected network in a strictly local Checkbox preview test');
  };
  let seq = 900;
  const chat = { id: 42, type: 'private' };
  const from = { id: 42, is_bot: false };
  const event = data => ({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': 'synthetic-site', 'x-nf-deploy-id': 'synthetic-deploy' },
    blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'synthetic-token' })).toString('base64'),
    body: JSON.stringify({ update_id: ++seq, ...data }) });
  const click = data => handler(event({ callback_query: { id: 'synthetic-callback', data, from,
    message: { chat, message_id: 7 } } }));
  const latest = () => telegram.findLast(x => x.operation === 'editMessageText' || x.operation === 'sendMessage').payload;
  try {
    assert.equal((await click(`np_create:${freshId}`)).statusCode, 200);
    assert.equal(carrierPosts, 1);
    const persistedFresh = JSON.parse(values.get(orderKey(freshId)));
    assert.equal(persistedFresh.ttn, newTtn);
    assert.ok(persistedFresh.checkboxDeliveryPreview, 'fresh success saved the local preview');
    assert.ok(JSON.stringify(persistedFresh.checkboxDeliveryPreview).includes('prepayment_link_required'));
    assert.equal(persistedFresh.checkboxDelivery, undefined, 'local preview is not a registered provider project');
    assert.equal(persistedFresh.receiptNumber, '');
    assert.match(latest().text, /Checkbox Delivery/);
    assert.match(latest().text, /нічого не надсилали/i);
    const storedFresh = values.get(orderKey(freshId));

    putSession(freshId); // replay with a fresh Telegram update id, after a durable TTN
    assert.equal((await click(`np_create:${freshId}`)).statusCode, 200);
    assert.equal(values.get(orderKey(freshId)), storedFresh, 'replay must not change the stored preview');
    assert.match(latest().text, /У замовленні вже є ТТН/);

    putSession(oldId);
    assert.equal((await click(`np_create:${oldId}`)).statusCode, 200);
    assert.equal(values.get(orderKey(oldId)), orderBefore.get(orderKey(oldId)), 'no backfill on pre-existing TTN');
    assert.doesNotMatch(latest().text, /Checkbox Delivery/);

    assert.equal((await click(`ttn:${manualId}`)).statusCode, 200);
    assert.equal((await handler(event({ message: { chat, from, text: '20450000000013', message_id: 8 } }))).statusCode, 200);
    const manual = JSON.parse(values.get(orderKey(manualId)));
    assert.equal(manual.ttn, '20450000000013');
    assert.equal(manual.checkboxDeliveryPreview, undefined, 'manual TTN is not a bot-created TTN');
    assert.equal(carrierPosts, 1, 'replay, old TTN, and manually attached TTN must not contact the carrier');
    assert.ok(JSON.parse(values.get('ops/shipments')).entries[freshId].ttn === newTtn);
    assert.deepEqual(new Set(outbound), new Set(['fake-blobs.invalid', 'api.netlify.com','api.telegram.org', 'api.novaposhta.ua']));
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) { if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
  }
});

