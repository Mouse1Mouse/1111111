import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { submitOrder } from '../src/submitOrder.ts';
import { notifyHandler } from '../netlify/functions/telegram-notify.js';
import { invoiceHandler } from '../netlify/functions/create-invoice.js';
import { sampleOrder, fakeStore } from './fixtures/fake-ops-store.js';
import { checkoutPhone } from '../src/checkoutPhone.ts';
import { normalizeUkrainianPhone } from '../netlify/lib/order-core.js';
import { watchSubmission, checkSiteSubmissions, recordSiteDelivery } from '../netlify/lib/site-order-watch.js';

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
    assert.deepEqual(await submitOrder(fields, 'details'), {
      registered: mode === 'ok' || mode === 'partial', notified: mode === 'ok'
    });
    assert.deepEqual(calls.map(c => c[0]), ['/', '/.netlify/functions/telegram-notify']);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0][1])), { ...fields, 'form-name': 'offline-order' });
    assert.equal(JSON.parse(calls[1][1]).orderId, fields.orderId);
  });
}

test('checkout rejects truncated phones and normalizes local and international numbers', () => {
  for (const phone of ['05000000', '+3805000000']) {
    assert.equal(checkoutPhone(phone).number, '');
    assert.match(checkoutPhone(phone).error, /2 цифри/);
  }
  for (const phone of ['', ' ', '05012345678', '0501234567abc', '1234567890', '+3805012345678']) {
    assert.equal(checkoutPhone(phone).number, '');
  }
  for (const phone of ['0501234567', '050 123-45-67', '+38 (050) 123 45 67', '380501234567']) {
    assert.equal(checkoutPhone(phone).number, '+380501234567');
    assert.equal(normalizeUkrainianPhone(checkoutPhone(phone).number).valid, true);
  }
});

test('only a registered order may proceed to payment even if Telegram fails', async t => {
  let registered = false;
  t.mock.method(globalThis, 'fetch', async url => url === '/' ? new Response('OK') :
    Response.json({ registered }, { status: registered ? 502 : 400 }));
  assert.deepEqual(await submitOrder(fields, 'details'), { registered: false, notified: false });
  registered = true;
  assert.deepEqual(await submitOrder(fields, 'details'), { registered: true, notified: false });
});

test('verified submission without card: one private warning per recipient, no replay or customer details', async () => {
  const store = fakeStore(), sent = [];
  const data = { ...sampleOrder, phone:'05000000' };
  const payload = { form_name: 'offline-order', data };
  const options = { store, env: { TELEGRAM_CHAT_IDS: '1,2' }, bot: { sendMessage: async (...args) => sent.push(args) } };
  assert.equal(await watchSubmission(store, { ...payload, form_name:'other' }, 0), false);
  assert.equal(await watchSubmission(store, { data: { orderId:'invalid' } }, 0), false);
  assert.equal(await watchSubmission(store, payload, 0), true);
  await checkSiteSubmissions({ ...options, now: 30000 });
  assert.equal(sent.length, 0);
  await checkSiteSubmissions({ ...options, now: 65000 });
  await watchSubmission(store, payload, 70000);
  await checkSiteSubmissions({ ...options, now: 140000 });
  assert.deepEqual(sent.map(([chat])=>chat).sort(), ['1','2']);
  assert.match(sent[0][1], /номер телефону/);
  assert.ok(sent[0][1].includes(data.orderId));
  assert.ok(!JSON.stringify(sent).includes(data.phone) && !JSON.stringify(sent).includes(data.contact));
  assert.equal(await store.get('ops/site/' + data.orderId), null);
});

test('watch tolerates late form events and only alerts the recipient missing a card', async () => {
  for (const late of [false, true]) {
    const store = fakeStore(), sent = [];
    const queue = () => watchSubmission(store, {data:sampleOrder}, 0);
    if (!late) await queue();
    await recordSiteDelivery(store, sampleOrder.orderId, late ? ['1','2'] : ['1']);
    if (late) await queue();
    await checkSiteSubmissions({store,now:65000,env:{TELEGRAM_CHAT_IDS:'1,2'},bot:{sendMessage:async id=>sent.push(id)}});
    assert.deepEqual(sent, late ? [] : ['2']);
  }
});

test('fitted emerald set: only a complete phone unlocks the card and the 1900 UAH invoice', async t => {
  const env = { TELEGRAM_BOT_TOKEN: 'offline', TELEGRAM_CHAT_IDS: '1', MONOBANK_TOKEN: 'offline' };
  for (const [key, val] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = val;
  }
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push(new URL(url).hostname);
    if (url.includes('/sendMessage')) return Response.json({ ok: true });
    assert.equal(JSON.parse(opts.body).amount, 190000);
    return Response.json({ invoiceId: 'offline', pageUrl: 'https://pay.monobank.ua/offline' });
  });
  const items = [{ id:'22', title:'Смарагдовий комплект', price:1900, quantity:1,
    chosenPillow:'Наволочки 50×70 (2 шт.)',
    chosenSet:'Півтораспальний (підковдра 145×220 — 1 шт., простирадло на резинці 140×200×20 — 1 шт.)' }];
  const post = data => ({ httpMethod:'POST', body:JSON.stringify(data) });
  const store = fakeStore();
  const invoice = () => invoiceHandler(post({ items, amount:1900, orderId:sampleOrder.orderId,
    customerEmail:sampleOrder.contact, customerName:sampleOrder.fullName }), store);
  const notify = phone => notifyHandler(post({ ...sampleOrder, phone, items, totalSum:'1900' }), store);
  assert.equal((await notify('05000000')).statusCode, 400);
  assert.equal((await invoice()).statusCode, 409);
  assert.equal(calls.length, 0);
  assert.equal((await notify(checkoutPhone('050 000 00 00').number)).statusCode, 200);
  assert.equal((await invoice()).statusCode, 200);
  assert.deepEqual(calls, ['api.telegram.org', 'api.monobank.ua']);
});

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
