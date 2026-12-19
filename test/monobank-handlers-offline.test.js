import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { invoiceHandler } from '../netlify/functions/create-invoice.js';
import { registerSiteOrder } from '../netlify/lib/site-orders.js';
import { fakeStore, sampleOrder } from './fixtures/fake-ops-store.js';
import { handler as paymentWebhook } from '../netlify/functions/payment-webhook.js';

const fakeToken = 'offline-test-token';
const fakeSite = 'https://miva-test.invalid';
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' }
});

// Every network call is replaced, and tests allow only the specific fake
// response for each endpoint. No real invoice, webhook, receipt or payment is
// sent; all credentials and payloads are synthetic.
async function offlineEnvironment(mockFetch, run) {
  const savedFetch = globalThis.fetch;
  const names = ['MONOBANK_TOKEN', 'URL'];
  const savedEnv = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.MONOBANK_TOKEN = fakeToken;
  process.env.URL = fakeSite;
  globalThis.fetch = mockFetch;
  try {
    await run();
  } finally {
    globalThis.fetch = savedFetch;
    for (const name of names) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  }
}

const invoiceEvent = (overrides = {}) => ({
  httpMethod: 'POST',
  body: JSON.stringify({
    orderId:sampleOrder.orderId, amount:250, customerName:sampleOrder.fullName,
    customerEmail:sampleOrder.contact, items:sampleOrder.items,
    ...overrides
  })
});

async function createInvoice(event, store = fakeStore()) {
  await registerSiteOrder(store,sampleOrder);
  return invoiceHandler(event,store);
}

test('invoice handler sends the validated total and returns the mocked Monobank invoice', async () => {
  const calls = [];
  await offlineEnvironment(async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.monobank.ua');
    assert.equal(url.pathname, '/api/merchant/invoice/create');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['X-Token'], fakeToken);
    calls.push(JSON.parse(options.body));
    return json({ pageUrl: 'https://pay.monobank.ua/offline', invoiceId: 'offline-invoice-1' });
  }, async () => {
    const store = fakeStore();
    const response = await createInvoice(invoiceEvent(),store);
    assert.deepEqual(await createInvoice(invoiceEvent(),store),response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body), {
      success: true, invoiceUrl: 'https://pay.monobank.ua/offline', invoiceId: 'offline-invoice-1'
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].amount, 25000);
    assert.equal(calls[0].merchantPaymInfo.basketOrder[0].total, 25000);
    assert.equal(calls[0].webHookUrl, `${fakeSite}/.netlify/functions/payment-webhook`);
  });
});

test('invoice handler rejects a mismatched total before any network call', async () => {
  let calls = 0;
  await offlineEnvironment(async () => { calls += 1; throw new Error('Forbidden network call'); }, async () => {
    const response = await createInvoice(invoiceEvent({ amount: 249 }));
    assert.equal(response.statusCode, 400);
    assert.equal(calls, 0);
  });
});

test('invoice handler reports upstream failure without inventing an invoice', async () => {
  await offlineEnvironment(async (input) => {
    assert.equal(new URL(String(input)).pathname, '/api/merchant/invoice/create');
    return json({ error: 'synthetic failure' }, 503);
  }, async () => {
    const response = await createInvoice(invoiceEvent());
    assert.equal(response.statusCode, 502);
    assert.equal(JSON.parse(response.body).error, 'Unable to create payment invoice');
  });
});

test('webhook verifies a synthetic signature, accepts repeats, and rejects tampering', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const body = JSON.stringify({
    invoiceId: 'offline-invoice-1', status: 'success', reference: 'MIVA-OFFLINE-TEST-1',
    modifiedDate: '2026-01-01T00:00:00Z'
  });
  const signer = createSign('SHA256');
  signer.update(body, 'utf8');
  signer.end();
  const signature = signer.sign(privateKey).toString('base64');
  let publicKeyRequests = 0;
  await offlineEnvironment(async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.monobank.ua');
    assert.equal(url.pathname, '/api/merchant/pubkey');
    assert.equal(options.headers['X-Token'], fakeToken);
    publicKeyRequests += 1;
    return json({ key: Buffer.from(publicPem).toString('base64') });
  }, async () => {
    const event = { httpMethod: 'POST', headers: { 'x-sign': signature }, body };
    const first = await paymentWebhook(event);
    const repeated = await paymentWebhook(event);
    assert.equal(first.statusCode, 200);
    assert.equal(repeated.statusCode, 200);
    assert.deepEqual(JSON.parse(first.body), { received: true });
    // The current webhook acknowledges duplicate events; this does not assert
    // that a future side-effecting implementation is idempotent.
    const tampered = await paymentWebhook({ ...event, body: body.replace('success', 'failure') });
    assert.equal(tampered.statusCode, 401);
    assert.equal(publicKeyRequests, 1);
  });
});
