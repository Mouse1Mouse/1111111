import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrder, formatOrderHtml, ORDER_STATUSES } from '../netlify/lib/order-core.js';
import { handler } from '../netlify/functions/telegram-webhook.js';

test('prepayment card and callback state that payment is manually marked, without provider calls', async () => {
  const names = ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret',
    TELEGRAM_BOT_TOKEN: 'synthetic-bot', TELEGRAM_OPERATOR_CHAT_IDS: '42' });
  const id = 'MIVA-PREPAY-MANUAL-TEST';
  let order = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Synthetic item', totalAmount: 1750, prepaymentAmount: 200 },
  { now: '2026-01-02T03:04:05.000Z' });
  assert.equal(order.status, ORDER_STATUSES.AWAITING_PREPAYMENT);
  const messages = []; let writes = 0; let providerCalls = 0;
  const json = body => new Response(JSON.stringify(body), { status: 200,
    headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || 'get').toLowerCase();
    if (url.hostname === 'fake-blobs.invalid') {
      const path = decodeURIComponent(url.pathname);
      if (method === 'put' && /\/updates\/\d+$/.test(path)) return new Response(null, { status: 200, headers: { etag: 'synthetic-etag' } });
      if (method === 'delete' && path.endsWith('/sessions/42.json')) return new Response(null, { status: 200 });
      assert.ok(path.endsWith(`/orders/${id}.json`), 'only synthetic order storage is allowed');
      if (method === 'get') return json(order);
      if (method === 'put') { order = JSON.parse(String(options.body)); writes++; return new Response(null, { status: 200, headers: { etag: 'synthetic-etag' } }); }
      throw new Error('unexpected synthetic storage operation');
    }
    if (url.hostname === 'api.telegram.org') {
      const methodName = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'sendMessage', 'editMessageText'].includes(methodName));
      messages.push({ methodName, payload: JSON.parse(options.body) });
      return json({ ok: true, result: { message_id: 7 } });
    }
    providerCalls++;
    throw new Error('All bank, carrier, fiscal and other real network calls are forbidden');
  };
  let update = 100;
  const event = data => ({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': 'synthetic-site', 'x-nf-deploy-id': 'synthetic-deploy' },
  blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'synthetic-token' })).toString('base64'),
  body: JSON.stringify({ update_id: ++update, callback_query: { id: 'synthetic', data,
    message: { chat: { id: 42 }, message_id: 7 } } }) });
  try {
    assert.equal((await handler(event(`order_back:${id}`))).statusCode, 200);
    const before = messages.findLast(x => x.methodName === 'editMessageText' || x.methodName === 'sendMessage').payload;
    assert.match(before.text, /Перевірте переказ у Monobank і звірте замовлення/);
    assert.match(before.text, /Ця кнопка не перевіряє банк і лише ставить позначку/);
    const button = before.reply_markup.inline_keyboard.flat().find(x => x.callback_data === `prepaid:${id}`);
    assert.ok(button);
    assert.match(button.text, /Позначити передоплату вручну/);
    assert.equal(writes, 0);

    messages.length = 0;
    assert.equal((await handler(event(`prepaid:${id}`))).statusCode, 200);
    assert.equal(writes, 1);
    assert.equal(order.status, ORDER_STATUSES.READY_TO_SHIP);
    assert.equal(order.prepaymentReceivedAmount, 200);
    assert.equal(order.prepaymentTransactionId, '');
    assert.ok(order.prepaymentReceivedAt);
    const after = messages.findLast(x => x.methodName === 'editMessageText' || x.methodName === 'sendMessage').payload;
    assert.match(after.text, /вручну позначено в картці/);
    assert.match(after.text, /Ця дія не перевіряє банк і не створює чек Checkbox/);
    assert.match(after.text, /позначено в картці/);
    assert.ok(after.reply_markup.inline_keyboard.flat().some(x => x.callback_data === `np_prepare:${id}`));
    assert.ok(after.reply_markup.inline_keyboard.flat().some(x => x.callback_data === `order_back:${id}`));
    assert.equal(providerCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) { if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
  }
});

test('a card without a prepayment does not receive a manual prepayment warning', () => {
  const order = createOrder({ id: 'MIVA-NO-PREPAY-TEST', customerName: 'Synthetic customer',
    phone: '+380671111111', itemsSummary: 'Synthetic item', totalAmount: 1750, prepaymentAmount: 0 });
  assert.doesNotMatch(formatOrderHtml(order), /Ця кнопка не перевіряє банк і лише ставить позначку/);
});
