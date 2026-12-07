import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrder } from '../netlify/lib/order-core.js';
import { handler } from '../netlify/functions/telegram-webhook.js';
import { checkboxReadinessCallback, checkboxReadinessPreviewEnabled,
  formatCheckboxReadinessPreview } from '../netlify/lib/checkbox-readiness-preview.js';

const id = 'MIVA-PREVIEW-TEST';
const order = () => createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
  itemsSummary: 'Synthetic item', totalAmount: 1750, prepaymentAmount: 0,
  ttn: '20450000000000' }, { now: '2026-01-02T03:04:05.000Z' });

test('gate is strict and callback identifiers cannot break parsing or Telegram limits', () => {
  for (const value of [undefined, '', 'true', '1', 'Enabled', ' enabled', 'enabled ']) {
    assert.equal(checkboxReadinessPreviewEnabled({ MIVA_CHECKBOX_READINESS_PREVIEW: value }), false);
  }
  assert.equal(checkboxReadinessPreviewEnabled({ MIVA_CHECKBOX_READINESS_PREVIEW: 'enabled' }), true);
  assert.equal(checkboxReadinessCallback(id), `cb_rd:${id}`);
  for (const value of ['', ':', 'x:y', 'ТЕСТ', 'x'.repeat(49), null]) {
    assert.equal(checkboxReadinessCallback(value), null);
  }
  assert.ok(Buffer.byteLength(checkboxReadinessCallback('x'.repeat(48))) <= 64);
});

test('preview reports only local facts; even matching data never becomes payment or receipt proof', () => {
  const sample = order();
  let text = formatCheckboxReadinessPreview(sample);
  assert.match(text, /лише перевірка записів картки/);
  assert.match(text, /не створює чек/);
  assert.match(text, /наявність і статус чека не перевірено/);
  assert.match(text, /Оплату й фіскалізацію ця перевірка не підтверджує/);
  assert.doesNotMatch(text, /Synthetic customer|380671111111|20450000000000/);

  sample.prepaymentAmount = 200; sample.codAmount = 1550; sample.prepaymentReceivedAt = '2026-01-01';
  text = formatCheckboxReadinessPreview(sample);
  assert.match(text, /перевірте її в банку/);
  assert.match(text, /факт оплати не перевірено/);
  sample.codAmount = 1500;
  assert.match(formatCheckboxReadinessPreview(sample), /Суми картки не узгоджені/);
  sample.codAmount = '17грн50';
  assert.match(formatCheckboxReadinessPreview(sample), /Суми картки неповні або некоректні/);
  sample.totalAmount = 0; sample.prepaymentAmount = 0; sample.codAmount = 0;
  assert.match(formatCheckboxReadinessPreview(sample), /Суми картки неповні або некоректні/);
  sample.receiptNumber = 'synthetic-receipt';
  assert.match(formatCheckboxReadinessPreview(sample), /є запис про Checkbox або номер чека/);
  sample.ttn = 'bad';
  assert.match(formatCheckboxReadinessPreview(sample), /немає коректного 14-значного номера ТТН/);
});

test('webhook gates the preview, preserves the order and never calls providers beyond Telegram and update dedupe', async () => {
  const envNames = ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS',
    'MIVA_CHECKBOX_READINESS_PREVIEW', 'NOVA_POSHTA_API_KEY'];
  const oldEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  const previousFetch = globalThis.fetch;
  for (const name of envNames) delete process.env[name];
  Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret',
    TELEGRAM_BOT_TOKEN: 'synthetic-bot-token', TELEGRAM_OPERATOR_CHAT_IDS: '42' });
  const calls = [];
  let storedOrder = order();
  const json = (body) => new Response(JSON.stringify(body), { status: 200,
    headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || 'get').toLowerCase();
    if (url.hostname === 'fake-blobs.invalid') {
      const path = decodeURIComponent(url.pathname);
      if (method === 'put' && /\/updates\/\d+$/.test(path)) {
        calls.push({ kind: 'dedupe_claim' });
        return new Response(null, { status: 200, headers: { etag: 'synthetic-etag' } });
      }
      assert.equal(method, 'get', 'preview must not mutate orders, sessions, fiscal or delivery state');
      assert.ok(path.endsWith(`/orders/${id}.json`));
      calls.push({ kind: 'order_read' });
      return json(storedOrder);
    }
    if (url.hostname === 'api.telegram.org') {
      const methodName = url.pathname.split('/').at(-1);
      assert.ok(['answerCallbackQuery', 'sendMessage', 'editMessageText'].includes(methodName));
      calls.push({ kind: methodName, payload: JSON.parse(options.body) });
      return json({ ok: true, result: { message_id: 7 } });
    }
    throw new Error('Any Checkbox, NovaPay, Nova Poshta or other network call is forbidden in this test');
  };
  let updateId = 100;
  const event = (update) => ({ httpMethod: 'POST', headers: {
    'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': 'synthetic-site', 'x-nf-deploy-id': 'synthetic-deploy' },
  blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'synthetic-token' })).toString('base64'),
  body: JSON.stringify({ update_id: ++updateId, ...update }) });
  const callback = (data, chat = 42) => ({ callback_query: { id: 'synthetic-callback', data,
    message: { chat: { id: chat }, message_id: 7 } } });
  const viewOrder = { message: { chat: { id: 42 }, text: `/order ${id}` } };
  try {
    assert.equal((await handler(event(viewOrder))).statusCode, 200);
    let orderMessage = calls.find((call) => call.kind === 'sendMessage');
    assert.ok(!orderMessage.payload.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `cb_rd:${id}`));

    calls.length = 0;
    assert.equal((await handler(event(callback(`cb_rd:${id}`)))).statusCode, 200);
    assert.equal(calls.filter((call) => call.kind === 'order_read').length, 0);
    assert.equal(calls.filter((call) => call.kind === 'dedupe_claim').length, 1);
    assert.match(calls.find((call) => call.kind === 'sendMessage').payload.text, /вимкнено/);

    process.env.MIVA_CHECKBOX_READINESS_PREVIEW = 'enabled';
    calls.length = 0;
    assert.equal((await handler(event(viewOrder))).statusCode, 200);
    orderMessage = calls.find((call) => call.kind === 'sendMessage');
    assert.ok(orderMessage.payload.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `cb_rd:${id}`));

    calls.length = 0;
    assert.equal((await handler(event(callback(`cb_rd:${id}`)))).statusCode, 200);
    assert.equal(calls.filter((call) => call.kind === 'order_read').length, 1);
    assert.equal(calls.filter((call) => call.kind === 'dedupe_claim').length, 1);
    const sent = calls.find((call) => call.kind === 'sendMessage').payload;
    assert.equal(sent.reply_to_message_id, 7);
    const reply = sent.text;
    assert.match(reply, /не створює чек/);
    assert.match(reply, /банк не перевірялися/);
    assert.doesNotMatch(reply, /Synthetic customer|380671111111|20450000000000/);

    calls.length = 0;
    assert.equal((await handler(event(callback(`cb_rd:wrong:${id}`)))).statusCode, 200);
    assert.equal(calls.filter((call) => call.kind === 'order_read').length, 0);

    calls.length = 0;
    const missingMessageId = callback(`cb_rd:${id}`);
    delete missingMessageId.callback_query.message.message_id;
    assert.equal((await handler(event(missingMessageId))).statusCode, 200);
    assert.equal(calls.filter((call) => call.kind === 'order_read').length, 0);

    storedOrder = { ...order(), id: 'MIVA-OTHER-ORDER' };
    calls.length = 0;
    assert.equal((await handler(event(callback(`cb_rd:${id}`)))).statusCode, 200);
    const mismatch = calls.find((call) => call.kind === 'sendMessage').payload;
    assert.match(mismatch.text, /не вдалося надійно зіставити/);
    assert.doesNotMatch(mismatch.text, /Synthetic customer|380671111111|20450000000000/);
    assert.equal(mismatch.reply_to_message_id, 7);

    calls.length = 0;
    assert.equal((await handler(event(callback(`cb_rd:${id}`, 99)))).statusCode, 200);
    assert.deepEqual(calls, []);
  } finally {
    globalThis.fetch = previousFetch;
    for (const name of envNames) {
      if (oldEnv[name] === undefined) delete process.env[name]; else process.env[name] = oldEnv[name];
    }
  }
});
