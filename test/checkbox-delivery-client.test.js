import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCheckboxDeliveryProjectBody as build,
  createCheckboxDeliveryProject as send
} from '../netlify/lib/checkbox-delivery-client.js';

const TTN = '20450000000011';
const registerId = 'c3798eba-1e60-4570-9071-5a1a8956bb84';
const projectId = 'fe422c47-cfe7-431e-8465-42ecf950c901';
const token = 'synthetic.jwt.token-only-in-request';
const order = {
  source: 'instagram',
  status: 'awaiting_novapay',
  id: 'TEST-COD-22',
  ttn: TTN,
  totalAmount: 1750,
  codAmount: 1750,
  prepaymentAmount: 0,
  itemsSummary: 'Комплект постільної білизни двоспальний',
  customerName: 'Synthetic Customer',
  phone: '+380000000000',
  email: 'synthetic@example.test'
};
const config = {
  cashRegisterId: registerId, cashierPin: '456709', licenseKey: 'example-license-only'
};
const goods = [{ good: {
  code: 'MIVA-BED-200', name: 'Комплект постільної білизни — двоспальний', price: 175000, tax: [8]
}, quantity: 1000, is_return: false }];
const body = build({ order, taxCode: 8 });

function created(overrides) {
  return {
    id: projectId, ettnNumber: TTN, cashRegister: { id: registerId }, totalSum: 175000, status: 'created',
    provider: 'novapost', recipientPhone: 'unneeded', receiptId: 'not-returned', ...overrides
  };
}

function mock({ register = Response.json({ id: registerId, is_test: false }),
  auth = Response.json({ access_token: token }), project = Response.json(created()) } = {}) {
  const calls = [];
  return { calls, async fetch(url, opts) {
    calls.push({ url, opts });
    const path = new URL(url).pathname;
    if (path === '/api/v1/cash-registers/info') return register;
    if (path === '/api/v1/cashier/signinPinCode') return auth;
    if (path === '/api/v1/ettn') return typeof project === 'function' ? project() : project;
    assert.fail('Unexpected provider request');
  } };
}

test('builds the documented novapost project from exact full COD without attaching contact or a client UUID', () => {
  const before = structuredClone(order);
  assert.deepEqual(body, { provider: 'novapost', receipt_body: {
    payments: [{ value: 175000, ettn: TTN, type: 'ETTN', label: 'Експрес-накладна' }], goods
  } });
  assert.deepEqual(order, before);
  assert.doesNotMatch(JSON.stringify(body), /synthetic|TEST-COD|380000000000|order_id|receiptId|discount|relationId/u);
});

test('mixed, unverified or non-COD cases and unmatched/custom goods cannot become live projects', () => {
  for (const invalid of [
    { prepaymentAmount: 200, codAmount: 1550 },
    { prepaymentAmount: undefined },
    { totalAmount: '1749.999' },
    { totalAmount: 1700 },
    { codAmount: 0 },
    { status: 'ready_for_receipt' },
    { novaPayReceivedAt: '2026-12-14T20:11:00.000Z' },
    { receiptNumber: 'already-filed' },
    { checkboxDelivery: { kind: 'created' } },
    { ttn: '12345' },
    { itemsSummary: 'Невідомий товар' },
    { itemsSummary: 'Комплект постільної білизни індивідуальний розмір' },
    { itemsSummary: 'Комплект постільної білизни сімейний' }
  ]) {
    assert.equal(build({ order: { ...order, ...invalid }, taxCode: 8 }), null);
  }
  assert.equal(build({ order }), null);
  assert.equal(build({ order, taxCode: '8' }), null);
  assert.equal(build({ order, taxCode: -1 }), null);
});

test('only an explicitly selected and matching verified contact is included', () => {
  assert.equal(build({ order, taxCode: 8, deliveryChannel: 'email' }), null);
  assert.equal(build({ order, taxCode: 8, deliveryChannel: 'sms', verifiedDeliveryContact: 'someone@example.test' }), null);
  assert.deepEqual(build({ order, taxCode: 8, deliveryChannel: 'email', verifiedDeliveryContact: order.email }).receipt_body.delivery,
    { emails: [order.email] });
  assert.deepEqual(build({ order, taxCode: 8, deliveryChannel: 'sms', verifiedDeliveryContact: order.phone }).receipt_body.delivery,
    { phone: '380000000000' });
});

test('read-validates licensed register and signs in before one submit; only project metadata is returned', async () => {
  const fake = mock();
  assert.deepEqual(await send({ body, config, fetchImpl: fake.fetch }), { kind: 'created', projectId, ttn: TTN });
  assert.deepEqual(fake.calls.map(({ url, opts }) => [url, opts.method, opts.redirect]), [
    ['https://api.checkbox.ua/api/v1/cash-registers/info', 'GET', 'error'],
    ['https://api.checkbox.ua/api/v1/cashier/signinPinCode', 'POST', 'error'],
    ['https://api.checkbox.ua/api/v1/ettn', 'POST', 'error']
  ]);
  assert.equal(fake.calls[0].opts.body, undefined);
  assert.equal(fake.calls[0].opts.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(fake.calls[1].opts.body), { pin_code: config.cashierPin });
  assert.equal(fake.calls[2].opts.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(fake.calls[2].opts.body), body);
  assert.doesNotMatch(fake.calls[2].opts.body, /456709|example-license|token-only/u);
});

test('a revoked pilot after authentication never submits the project', async () => {
  const fake = mock();
  const result = await send({ body, config, fetchImpl: fake.fetch, beforeCreate: () => false });
  assert.deepEqual(result, { kind: 'not_sent' });
  assert.equal(fake.calls.length, 2);
});

test('invalid input, wrong/test register or wrong credentials stop before the project endpoint', async () => {
  const unused = mock();
  assert.deepEqual(await send({ body, config: {}, fetchImpl: unused.fetch }), { kind: 'not_configured' });
  const unsupportedBody = { ...body, receipt_body: { ...body.receipt_body, order_id: order.id } };
  assert.deepEqual(await send({ body: unsupportedBody, config, fetchImpl: unused.fetch }), { kind: 'invalid_project' });
  assert.equal(unused.calls.length, 0);

  for (const register of [
    Response.json({ id: projectId, is_test: false }),
    Response.json({ id: registerId, is_test: true }),
    Response.json({ id: registerId }),
    Response.json({ id: registerId, is_test: false }, { status: 201 })
  ]) {
    const fake = mock({ register });
    assert.deepEqual(await send({ body, config, fetchImpl: fake.fetch }), { kind: 'register_unverified' });
    assert.equal(fake.calls.length, 1);
  }
  const fake = mock({ auth: Response.json({ detail: 'secret auth error' }, { status: 403 }) });
  assert.deepEqual(await send({ body, config, fetchImpl: fake.fetch }), { kind: 'auth_failed' });
  assert.equal(fake.calls.length, 2);
});

test('post timeout, transport failure, or disagreement always remain unknown without retry or private provider details', async () => {
  for (const project of [
    () => { throw new Error('secret transport detail'); },
    Response.json(created({ status: 'done' })),
    Response.json(created({ ettnNumber: '20450000000012' })),
    Response.json(created({ totalSum: 1 })),
    Response.json(created({ cashRegister: { id: projectId } })),
    Response.json(created({ rawError: 'raw secret detail' })),
    Response.json(created({ provider: 'ukrpost' })),
    new Response(`{"id":"${projectId}","id":"${registerId}"}`, { headers: { 'content-type': 'application/json' } }),
    Response.json({ secret: 'private upstream error' }, { status: 422 }),
    () => new Promise(() => {})
  ]) {
    const fake = mock({ project });
    assert.deepEqual(await send({ body, config, fetchImpl: fake.fetch, timeoutMs: 120 }), { kind: 'outcome_unknown' });
    assert.equal(fake.calls.length, 3);
    assert.equal(fake.calls[2].opts.signal.aborted, true);
  }
});
