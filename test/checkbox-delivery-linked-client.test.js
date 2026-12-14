import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCheckboxLinkedDeliveryPlan as build,
  createCheckboxAdvanceReceipt as advance,
  readCheckboxAdvanceReceipt as read,
  createCheckboxLinkedDeliveryProject as link
} from '../netlify/lib/checkbox-delivery-linked-client.js';

const receiptId = 'c3798eba-1e60-4570-9071-5a1a8956bb84';
const projectId = 'fe422c47-cfe7-431e-8465-42ecf950c901';
const registerId = '71950d5b-892d-4c79-aff8-9d29478db7ce';
const shiftId = 'b1b8ddb2-c019-4f4a-9e03-496c1a06064e';
const ttn = '20450000000011';
const relationId = 'confirmed-provider-relation';
const fiscalCode = '1112367514';
const timestamp = '2026-12-14T20:11:00.000Z';
const token = 'synthetic.jwt.long-enough';
const config = { cashRegisterId: registerId, cashierPin: '456709', licenseKey: 'example-license-only' };

const order = {
  source: 'instagram', status: 'awaiting_novapay', prepaymentSource: 'monobank_iban', prepaymentReceivedAt: timestamp,
  id: 'TEST-COD-22', ttn, totalAmount: 1750, codAmount: 1550, prepaymentAmount: 200,
  itemsSummary: 'Комплект постільної білизни двоспальний',
  customerName: 'Synthetic Customer', phone: '+380000000000', email: 'synthetic@example.test'
};
const input = { order, receiptId, senderPhone: '+380001234567', taxCode: 8 };
const plan = build(input);
const ready = { kind: 'advance_confirmed', receiptId, relationId, fiscalCode };
const register = { id: registerId, is_test: false, has_shift: true };
const shift = { id: shiftId, status: 'OPENED', cash_register: { id: registerId, active: true }, taxes: [{ code: 8 }] };
const fiscalReceipt = {
  id: receiptId, shift_id: shiftId, cash_register_id: registerId, type: 'SELL', status: 'DONE',
  total_sum: 20000, total_payment: 20000, total_rest: 0,
  payments: [{ type: 'CASHLESS', value: 20000, label: 'З поточного рахунку' }],
  fiscal_code: fiscalCode, fiscal_date: timestamp, pre_payment_relation_id: relationId
};
const chain = {
  relation_id: relationId, pre_payment_status: 'PARTIAL_PAID', paid_sum: 20000, total_sum: 175000, left_to_pay: 155000,
  receipt_chain_count: 1, receipt_chain: { pre_payment_receipts: [receiptId], returned_receipts: [] }
};
const project = {
  id: projectId, ettnNumber: ttn, cashRegister: { id: registerId }, status: 'created',
  totalSum: 0, receiptRelationId: relationId, provider: 'novapost'
};
const paths = {
  register: '/api/v1/cash-registers/info',
  login: '/api/v1/cashier/signinPinCode',
  shift: '/api/v1/cashier/shift',
  advance: '/api/v1/prepayment-receipts',
  receipt: `/api/v1/receipts/${receiptId}`,
  chain: `/api/v1/prepayment-receipts/${relationId}`,
  project: '/api/v1/ettn/prepayment'
};

function provider(overrides = {}) {
  const calls = [];
  const replies = {
    [paths.register]: () => Response.json(register),
    [paths.login]: () => Response.json({ access_token: token }),
    [paths.shift]: () => Response.json(shift),
    [paths.advance]: () => Response.json(fiscalReceipt, { status: 201 }),
    [paths.receipt]: () => Response.json(fiscalReceipt),
    [paths.chain]: () => Response.json(chain),
    [paths.project]: () => Response.json(project),
    ...overrides
  };
  return { calls, async fetch(url, request) {
    const path = new URL(url).pathname;
    assert.equal(new URL(url).origin, 'https://api.checkbox.ua');
    assert.equal(request.redirect, 'error');
    calls.push({ path, ...request, body: request.body && JSON.parse(request.body) });
    assert.equal(typeof replies[path], 'function', 'unknown API call');
    return replies[path]();
  } };
}
const callPaths = fake => fake.calls.map(({ path }) => path);
const execute = (fn, fake, overrides) => fn({ plan, config, fetchImpl: fake.fetch, ...overrides });

test('prepayment body uses the original goods at total, only the advance via exact CASHLESS IBAN label, and supplied UUID', () => {
  assert.deepEqual(plan.advanceBody, {
    id: receiptId, ettn: ttn, payments: [{ type: 'CASHLESS', value: 20000, label: 'З поточного рахунку' }],
    goods: [{ good: { code: 'MIVA-BED-200', name: 'Комплект постільної білизни — двоспальний',
      price: 175000, tax: [8] }, quantity: 1000, is_return: false }]
  });
  assert.equal(plan.senderPhone, '380001234567');
  assert.equal(plan.codKopecks, 155000);
  assert.doesNotMatch(JSON.stringify(plan), /synthetic|TEST-COD-22|380000000000|discount|custom_relation_id/u);
  for (const fields of [
    { prepaymentAmount: 0, codAmount: 1750 },
    { prepaymentAmount: 1750, codAmount: 0 },
    { prepaymentAmount: '200.001' }, { codAmount: 1600 }, { prepaymentReceivedAt: null },
    { prepaymentSource: 'cash' }, { itemsSummary: 'Невідомий товар' }, { ttn: null },
    { novaPayReceivedAt: timestamp }, { receiptNumber: 'test-already-registered' }
  ]) assert.equal(build({ ...input, order: { ...order, ...fields } }), null);
  assert.equal(build({ ...input, taxCode: '8' }), null);
  assert.equal(build({ ...input, senderPhone: 'invalid' }), null);
  assert.equal(build({ ...input, receiptId: 'invalid' }), null);
  assert.equal(build({ ...input, deliveryChannel: 'email' }), null);
  assert.deepEqual(build({ ...input, deliveryChannel: 'email', verifiedDeliveryContact: order.email }).advanceBody.delivery,
    { emails: [order.email] });
  assert.deepEqual(build({ ...input, deliveryChannel: 'sms', verifiedDeliveryContact: order.phone }).advanceBody.delivery,
    { phone: '380000000000' });
});

test('one advance write occurs only after verifying cashier, licensed active register and open shift tax', async () => {
  const fake = provider();
  assert.deepEqual(await execute(advance, fake), ready);
  assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.shift, paths.advance]);
  assert.equal(fake.calls[0].method, 'GET');
  assert.deepEqual(fake.calls[1].body, { pin_code: config.cashierPin });
  assert.equal(fake.calls[2].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(fake.calls[3].body, plan.advanceBody);
  assert.equal(fake.calls[3].method, 'POST');
  assert.doesNotMatch(JSON.stringify(fake.calls[3].body), /456709|example-license-only|synthetic.jwt/);
});

test('guard rejects bad config, plan, test register, closed shift, wrong tax and expired permission without writing', async () => {
  const unused = provider();
  assert.deepEqual(await execute(advance, unused, { config: {} }), { kind: 'not_configured' });
  assert.deepEqual(await execute(advance, unused, { plan: { ...plan, codKopecks: 155001 } }), { kind: 'invalid_project' });
  assert.equal(unused.calls.length, 0);
  for (const [responses, kind] of [
    [{ [paths.register]: () => Response.json({ ...register, is_test: true }) }, 'register_unverified'],
    [{ [paths.login]: () => Response.json({ detail: 'secret auth message' }, { status: 403 }) }, 'auth_failed'],
    [{ [paths.shift]: () => Response.json({ ...shift, status: 'CLOSED' }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...shift, cash_register: { ...shift.cash_register, id: projectId } }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...shift, taxes: [{ code: 9 }] }) }, 'tax_unverified']
  ]) {
    const fake = provider(responses);
    assert.deepEqual(await execute(advance, fake), { kind, receiptId });
    assert.ok(!callPaths(fake).includes(paths.advance));
  }
  const fake = provider();
  assert.deepEqual(await execute(advance, fake, { beforeCreate: () => false }), { kind: 'not_sent', receiptId });
  assert.ok(!callPaths(fake).includes(paths.advance));
});

test('advance CREATED, bad proof, and transport uncertainty never create a linked project or retry the advance', async () => {
  for (const [reply, kind] of [
    [() => Response.json({ ...fiscalReceipt, status: 'CREATED', fiscal_code: null, fiscal_date: null }, { status: 201 }), 'advance_pending'],
    [() => Response.json({ ...fiscalReceipt, pre_payment_relation_id: null }, { status: 201 }), 'outcome_unknown'],
    [() => Response.json({ ...fiscalReceipt, cash_register_id: projectId }, { status: 201 }), 'outcome_unknown'],
    [() => Response.json({ ...fiscalReceipt, total_payment: 20100 }, { status: 201 }), 'outcome_unknown'],
    [() => Response.json({ ...fiscalReceipt, is_created_offline: true }, { status: 201 }), 'outcome_unknown'],
    [() => Response.json(fiscalReceipt), 'outcome_unknown'],
    [() => { throw new Error('private upstream detail'); }, 'outcome_unknown'],
    [() => new Promise(() => {}), 'outcome_unknown']
  ]) {
    const fake = provider({ [paths.advance]: reply });
    assert.deepEqual(await execute(advance, fake, { timeoutMs: 120 }), { kind, receiptId });
    assert.equal(callPaths(fake).filter(x => x === paths.advance).length, 1);
    assert.ok(!callPaths(fake).includes(paths.project));
  }
});

test('pending advance can be read by deterministic ID, without writing or relying on a POST response relation', async () => {
  const pending = provider({ [paths.receipt]: () => Response.json({}, { status: 429 }) });
  assert.deepEqual(await execute(read, pending), { kind: 'advance_pending', receiptId });
  assert.deepEqual(callPaths(pending), [paths.register, paths.login, paths.receipt]);
  const success = provider();
  assert.deepEqual(await execute(read, success), ready);
  assert.equal(success.calls[2].method, 'GET');
  assert.deepEqual(callPaths(success), [paths.register, paths.login, paths.receipt]);
});

test('optional read-only polling reuses auth, checks only the exact receipt ID, and stops after two delays', async () => {
  const replies = [
    () => Response.json({ ...fiscalReceipt, status: 'CREATED', fiscal_code: null }),
    () => Response.json({}, { status: 429 }),
    () => Response.json(fiscalReceipt)
  ];
  const fake = provider({ [paths.receipt]: () => replies.shift()() });
  assert.deepEqual(await execute(read, fake, { waitForPending: true }), ready);
  assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt, paths.receipt, paths.receipt]);
  assert.equal(new Set(fake.calls.slice(2).map(call => call.headers.Authorization)).size, 1);
});

test('polling preserves known pending on deadline but never treats a malformed next response as confirmed', async () => {
  const expires = provider({ [paths.receipt]: () => Response.json({}, { status: 429 }) });
  assert.deepEqual(await execute(read, expires, { waitForPending: true, timeoutMs: 200 }),
    { kind: 'advance_pending', receiptId });
  assert.deepEqual(callPaths(expires), [paths.register, paths.login, paths.receipt]);
  let attempts = 0;
  const malformed = provider({ [paths.receipt]: () => ++attempts === 1
    ? Response.json({}, { status: 429 })
    : Response.json({ ...fiscalReceipt, id: projectId }) });
  assert.deepEqual(await execute(read, malformed, { waitForPending: true }), { kind: 'outcome_unknown', receiptId });
  assert.deepEqual(callPaths(malformed), [paths.register, paths.login, paths.receipt, paths.receipt]);
});

test('links only the confirmed advance, using the official 0 placeholder and relationId at the root and beside payments', async () => {
  const fake = provider();
  assert.deepEqual(await execute(link, fake, { advanceProof: ready }),
    { kind: 'created', projectId, ttn, receiptId, relationId });
  assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt, paths.chain, paths.project]);
  assert.equal(fake.calls.at(-1).method, 'POST');
  assert.deepEqual(fake.calls.at(-1).body, {
    provider: 'novapost', receiptRelationId: relationId, senderPhone: '380001234567',
    receipt_body: { relationId, payments: [{ value: 0, type: 'ETTN', label: 'Експрес-накладна', ettn: ttn }] }
  });
  assert.ok(!fake.calls.some(x => x.path === paths.advance));
});

test('a different, returned, pending, expired, fully paid or amount-mismatched relation is never linked', async () => {
  const unused = provider();
  assert.deepEqual(await execute(link, unused, { advanceProof: { kind: 'advance_pending', receiptId } }),
    { kind: 'chain_unverified' });
  assert.equal(unused.calls.length, 0);
  for (const [path, data] of [
    [paths.receipt, { ...fiscalReceipt, status: 'CREATED' }],
    [paths.receipt, { ...fiscalReceipt, pre_payment_relation_id: 'changed-relation' }],
    [paths.chain, { ...chain, receipt_chain: { ...chain.receipt_chain, after_payment_receipt: projectId } }],
    [paths.chain, { ...chain, receipt_chain: { ...chain.receipt_chain, returned_receipts: [projectId] } }],
    [paths.chain, { ...chain, receipt_chain: { pre_payment_receipts: [projectId] } }],
    [paths.chain, { ...chain, left_to_pay: 155001 }],
    [paths.chain, { ...chain, pre_payment_status: 'FULL_PAID', left_to_pay: 0 }]
  ]) {
    const fake = provider({ [path]: () => Response.json(data) });
    assert.deepEqual(await execute(link, fake, { advanceProof: ready }), { kind: 'chain_unverified', receiptId });
    assert.ok(!callPaths(fake).includes(paths.project));
  }
  const expired = provider();
  assert.deepEqual(await execute(link, expired, { advanceProof: ready, beforeCreate: () => false }), { kind: 'not_sent', receiptId });
  assert.ok(!callPaths(expired).includes(paths.project));
});

test('a project timeout or invalid receipt identity is unknown without retry, not receipt fiscalization or SMS proof', async () => {
  for (const response of [
    () => new Promise(() => {}),
    () => Response.json({ ...project, ettnNumber: '20450000000012' }),
    () => Response.json({ ...project, receiptRelationId: 'wrong-relation' }),
    () => Response.json({ ...project, status: 'done' }),
    () => Response.json({ ...project, totalSum: 175000 }),
    () => Response.json({ ...project, rawError: 'raw secret detail' })
  ]) {
    const fake = provider({ [paths.project]: response });
    assert.deepEqual(await execute(link, fake, { advanceProof: ready, timeoutMs: 120 }), { kind: 'outcome_unknown', receiptId });
    assert.equal(callPaths(fake).filter(path => path === paths.project).length, 1);
  }
});
