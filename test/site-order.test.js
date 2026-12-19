import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { submitOrder } from '../src/submitOrder.ts';
import { notifyHandler } from '../netlify/functions/telegram-notify.js';
import { sampleOrder, fakeStore } from './fixtures/fake-ops-store.js';

const fields = { orderId: 'MIVA-test-1234', city: 'Київ', totalSum: '1650', orderSummary: 'Ковдра & наволочка' };

test('form failure prevents a notification and does not report success', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 502 }));
  await assert.rejects(submitOrder(fields, 'details'), /order_not_confirmed/);
  assert.equal(request.mock.callCount(), 1);
});

for (const mode of ['ok', 'timeout', 'partial', 'http']) {
  test('saved order only submits once, Telegram: ' + mode, async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push([url, init.body]);
      if (url === '/') return new Response('OK');
      if (mode === 'timeout') throw new TypeError('timeout');
      if (mode === 'http') return new Response(null, { status: 500 });
      return Response.json({ success: true, sent: 1, failed: mode === 'partial' ? 1 : 0 });
    });
    assert.equal(await submitOrder(fields, 'details'), mode === 'ok');
    assert.deepEqual(calls.map(c => c[0]), ['/', '/.netlify/functions/telegram-notify']);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0][1])), { ...fields, 'form-name': 'offline-order' });
    assert.equal(JSON.parse(calls[1][1]).orderId, fields.orderId);
  });
}

test('two operators: delivery to one is counted even if the other times out', async t => {
  const old = { ...process.env };
  try {
    process.env.TELEGRAM_BOT_TOKEN = 'fake';
    process.env.TELEGRAM_CHAT_IDS = '1,2,1';
    const request = t.mock.method(globalThis, 'fetch', async (_, init) => {
      if (JSON.parse(init.body).chat_id === '2') throw new TypeError('offline');
      return Response.json({ ok: true });
    });
    const res = await notifyHandler({ httpMethod: 'POST', body: JSON.stringify(sampleOrder) },fakeStore());
    assert.deepEqual(JSON.parse(res.body), { success: true, sent: 1, failed: 1 });
    assert.equal(request.mock.callCount(), 2);
  } finally {
    for (const key of ['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_IDS']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  }
});

test('return page rejects stale cart and restores button on failed invoice', async () => {
  const html = readFileSync(new URL('../public/success.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /Оплата успішна!/);
  const script = html.split('<script>').find(s => s.includes('async function payMonobank')).split('</script>')[0];
  const button = { disabled: false, innerHTML: 'pay' };
  let requests = 0;
  let order = { ...fields, orderId: 'other' };
  const page = { URLSearchParams, window: { location: { search: '?total=1650&orderId=' + fields.orderId } },
    localStorage: { getItem: () => JSON.stringify(order) },
    document: { getElementById: () => ({ classList: { add() {}, remove() {} } }) },
    fetch: async () => { requests++; throw new TypeError('offline'); }, alert() {} };
  runInNewContext(script, page);
  await page.payMonobank(button);
  assert.equal(requests, 0);
  order = fields;
  await page.payMonobank(button);
  assert.equal(requests, 1);
  assert.deepEqual(button, { disabled: false, innerHTML: 'pay' });
});
