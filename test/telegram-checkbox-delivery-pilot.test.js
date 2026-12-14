import assert from 'node:assert/strict';
import test from 'node:test';
import { handler } from '../netlify/functions/telegram-webhook.js';
import { createOrder } from '../netlify/lib/order-core.js';

test('one Telegram confirmation saves the new waybill, reserves it, then requests one Checkbox project', async () => {
  const id = 'MIVA-SYNTHETIC-COD';
  const ttn = '20450000000011';
  const registerId = 'c3798eba-1e60-4570-9071-5a1a8956bb84';
  const projectId = 'fe422c47-cfe7-431e-8465-42ecf950c901';
  const siteId = 'f70335b2-44e1-4f20-8dbd-a5efbaacdfd9';
  const orderKey = `orders/${id}.json`;
  const attemptKey = `actions/checkbox-delivery/${ttn}.json`;
  const order = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Комплект постільної білизни двоспальний', totalAmount: 1750, prepaymentAmount: 0 });
  const settings = { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret', TELEGRAM_BOT_TOKEN: 'synthetic-bot',
    TELEGRAM_OPERATOR_CHAT_IDS: '42,99', MIVA_MONOBANK_OPERATOR_CHAT_IDS: '42,99',
    NOVA_POSHTA_API_KEY: 'synthetic-carrier-key', MIVA_CHECKBOX_DELIVERY_PILOT: `${id}@${new Date(Date.now() - 10_000).toISOString()}`,
    MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID: registerId, MIVA_CHECKBOX_DELIVERY_TAX_CODE: '8',
    CHECKBOX_CASHIER_PIN: '654321', CHECKBOX_LICENSE_KEY: 'synthetic-cashier-license', NETLIFY_BLOBS_CONTEXT: undefined };
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  const originalFetch = globalThis.fetch;
  const data = new Map(), messages = [], outbound = [];
  let version = 0, updateId = 700;
  const put = (key, text) => {
    const etag = `etag-${++version}`;
    data.set(key, { text, etag });
    return new Response(null, { status: 200, headers: { etag } });
  };
  const shipment = { recipientName: 'Synthetic Customer', recipientPhone: '380671111111', recipientCityName: 'Test',
    warehouseNumber: '1', totalAmount: 1750, codAmount: 1750, weight: 2, seatsAmount: 1, description: 'Synthetic',
    dimensions: { length: 44, width: 34, height: 5 }, deliveryPayer: 'Recipient',
    sender: { cityRef: 'city', ref: 'sender', addressRef: 'address', contactRef: 'contact', phone: '380671111111' } };
  put(orderKey, JSON.stringify(order));
  put('sessions/42.json', JSON.stringify({ mode: 'confirm_nova_poshta_ttn', orderId: id, shipment }));
  globalThis.fetch = async (target, options = {}) => {
    const url = new URL(String(target)), method = options.method?.toUpperCase() ?? 'GET';
    const headers = new Headers(options.headers);
    if (url.hostname === 'api.netlify.com') {
      assert.equal(headers.get('authorization'), 'Bearer synthetic-blob-token');
      assert.match(url.pathname, new RegExp(`/api/v1/blobs/${siteId}/site:miva-instagram-orders/`));
      return Response.json({ url: `https://signed-storage.example.com${url.pathname}?sig=synthetic` });
    }
    if (['ordinary-blobs.invalid', 'signed-storage.example.com'].includes(url.hostname)) {
      const path = decodeURIComponent(url.pathname);
      const marker = /\/(orders|updates|actions|sessions|errors)\//u.exec(path);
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
      assert.equal(JSON.parse(options.body).methodProperties.AfterpaymentOnGoodsCost, '1750.00');
      return Response.json({ success: true, data: [{ IntDocNumber: ttn, Ref: 'synthetic-carrier-ref' }], errors: [], warnings: [] });
    }
    assert.equal(url.hostname, 'api.checkbox.ua', 'no other vendor egress');
    outbound.push(url.pathname);
    if (url.pathname === '/api/v1/cash-registers/info') return Response.json({ id: registerId, is_test: false });
    if (url.pathname === '/api/v1/cashier/signinPinCode') return Response.json({ access_token: 'synthetic.access.token' });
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
  const click = action => handler({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': siteId, 'x-nf-deploy-id': 'synthetic-deploy' },
  blobs: Buffer.from(JSON.stringify({ url: 'https://ordinary-blobs.invalid', token: 'synthetic-blob-token' })).toString('base64'),
  body: JSON.stringify({ update_id: ++updateId, callback_query: { id: 'synthetic', data: `${action}:${id}`,
    from: { id: 42, is_bot: false }, message: { chat: { id: 42, type: 'private' }, message_id: 7 } } }) });
  try {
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
});
