import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrder } from '../netlify/lib/order-core.js';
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
    assert.doesNotMatch(JSON.stringify(message.reply_markup), /np_create:/);
    values.set(keySession, JSON.stringify(session));
    await handler(event());
    assert.equal(providerCalls, 1, 'replaying the stale preview must not repeat the carrier POST');
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) { if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
  }
});

