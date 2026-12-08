import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrder, ORDER_STATUSES } from '../netlify/lib/order-core.js';
import { handler } from '../netlify/functions/telegram-webhook.js';

test('NovaPay callbacks describe a manual record without calling payment or fiscal providers', async () => {
  const names = ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OPERATOR_CHAT_IDS'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret',
    TELEGRAM_BOT_TOKEN: 'synthetic-bot', TELEGRAM_OPERATOR_CHAT_IDS: '42' });
  const id = 'MIVA-MANUAL-TEST';
  let order = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Synthetic item', totalAmount: 1750, prepaymentAmount: 0,
    ttn: '20450000000000' }, { now: '2026-01-02T03:04:05.000Z' });
  assert.equal(order.status, ORDER_STATUSES.AWAITING_NOVAPAY);
  const messages = []; let writes = 0;
  const json = body => new Response(JSON.stringify(body), { status: 200,
    headers: { 'content-type': 'application/json', etag: 'synthetic-etag' } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || 'get').toLowerCase();
    if (url.hostname === 'fake-blobs.invalid') {
      const path = decodeURIComponent(url.pathname);
      if (method === 'put' && /\/updates\/\d+$/.test(path)) return new Response(null, { status: 200, headers: { etag: 'synthetic-etag' } });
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
    throw new Error('All NovaPay, Checkbox, and other real network calls are forbidden');
  };
  let update = 100;
  const event = data => ({ httpMethod: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'synthetic-secret',
    'x-nf-site-id': 'synthetic-site', 'x-nf-deploy-id': 'synthetic-deploy' },
  blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: 'synthetic-token' })).toString('base64'),
  body: JSON.stringify({ update_id: ++update, callback_query: { id: 'synthetic', data,
    message: { chat: { id: 42 }, message_id: 7 } } }) });
  try {
    assert.equal((await handler(event(`novapay_check:${id}`))).statusCode, 200);
    let display = messages.findLast(x => x.methodName === 'editMessageText' || x.methodName === 'sendMessage').payload;
    assert.match(display.text, /не перевіряє зарахування в NovaPay/);
    assert.match(display.text, /розрахункові суми/);
    assert.match(display.text, /лише після ручної перевірки/);
    assert.ok(display.reply_markup.inline_keyboard.flat().some(x => x.callback_data === `novapay_confirm:${id}`));
    assert.equal(writes, 0);

    messages.length = 0;
    assert.equal((await handler(event(`novapay_confirm:${id}`))).statusCode, 200);
    assert.equal(writes, 1);
    assert.equal(order.status, ORDER_STATUSES.READY_FOR_RECEIPT);
    assert.ok(order.novaPayReceivedAt);
    const texts = messages.map(x => x.payload.text).filter(Boolean).join('\n');
    assert.match(texts, /позначено в боті вручну/);
    assert.match(texts, /Бот не перевіряв його в NovaPay/);
    assert.match(texts, /Це не фіскальний чек/);
    assert.match(texts, /позначено в картці/);
    assert.match(texts, /Сума NovaPay за записом картки/);

    messages.length = 0;
    assert.equal((await handler(event(`novapay_confirm:${id}`))).statusCode, 200);
    assert.equal(writes, 1);
    assert.match(messages.map(x => x.payload.text).filter(Boolean).join('\n'), /вже позначено в боті вручну/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) { if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
  }
});
