import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCheckboxLinkedDeliveryPlan as build,
  createCheckboxAdvanceReceipt as advance,
  readCheckboxAdvanceReceipt as read,
  probeCheckboxAdvanceReceipt as probe,
  probeCheckboxRecovery as probeRecovery,
  probeCheckboxProjectRecovery as probeProjectRecovery,
  createCheckboxLinkedDeliveryProject as link,
  verifyLinkedCheckoutRegister as checkRegister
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
const registerFiscalNumber = '1234567890';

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
  totalSum: 155000, receiptRelationId: relationId, provider: 'novapost'
};
const paths = {
  register: '/api/v1/cash-registers/info',
  detailedRegister: `/api/v1/cash-registers/${registerId}`,
  registerShifts: '/api/v1/cash-registers/shifts',
  cashierShiftsOrOpen: '/api/v1/shifts',
  exactShift: `/api/v1/shifts/${shiftId}`,
  login: '/api/v1/cashier/signinPinCode',
  shift: '/api/v1/cashier/shift',
  advance: '/api/v1/prepayment-receipts',
  receipt: `/api/v1/receipts/${receiptId}`,
  receiptList: '/api/v1/receipts/search',
  projectList: '/api/v1/ettn',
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
    const { pathname: path, search, origin } = new URL(url);
    assert.equal(origin, 'https://api.checkbox.ua');
    assert.equal(request.redirect, 'error');
    calls.push({ path, search, ...request, body: request.body && JSON.parse(request.body) });
    assert.equal(typeof replies[path], 'function', 'unknown API call');
    return replies[path](request);
  } };
}
const callPaths = fake => fake.calls.map(({ path }) => path);
const execute = (fn, fake, overrides) => fn({ plan, config, fetchImpl: fake.fetch, ...overrides });

test('project-only duplicate probe verifies the exact advance and rejects the same relation even on another TTN', async () => {
  const since = '2026-12-14T22:00:00.000Z';
  const now = Date.parse('2026-12-15T12:25:00.000Z');
  const opts = { since, now, excludeReceiptId: receiptId, advanceProof: ready };
  const clean = provider({ [paths.projectList]: () => Response.json([]) });
  assert.deepEqual(await execute(probeProjectRecovery, clean, opts), { kind: 'recovery_clear' });
  assert.deepEqual(callPaths(clean), [paths.register, paths.login, paths.receipt, paths.projectList]);
  assert.ok(clean.calls.slice(2).every(call => call.method === 'GET'));
  const elsewhere = { ...project, ettnNumber: '20450000000012', receiptRelationId: null,
    receiptBody: { relationId }, dateCreated: since };
  const conflict = provider({ [paths.projectList]: () => Response.json([elsewhere]) });
  assert.deepEqual(await execute(probeProjectRecovery, conflict, opts), { kind: 'possible_existing_project' });
  const noReceipt = provider({ [paths.receipt]: () => Response.json({ ...fiscalReceipt, pre_payment_relation_id: 'changed-id' }) });
  assert.deepEqual(await execute(probeProjectRecovery, noReceipt, opts), { kind: 'recovery_unverified' });
  assert.equal(callPaths(noReceipt).includes(paths.projectList), false);
});

const openingRegister = { ...register, has_shift: false, fiscal_number: registerFiscalNumber, offline_mode: false, stay_offline: false };
const openingDetails = { ...openingRegister, active: true };
const openProof = { ...shift, cash_register: { ...shift.cash_register, fiscal_number: registerFiscalNumber },
  opened_at: timestamp, closed_at: null };
const pendingOpen = { ...openProof, status: 'OPENING', opened_at: null };
const emptyShiftPage = { meta: { limit: 1, offset: 0 }, results: [] };
const proofConfig = { ...config, taxCode: 8 };
const autoOpen = { shiftId, beforeOpen: () => true, acceptOpenedAt: date => date === timestamp };
const openingWrites = fake => fake.calls.filter(call => call.path === paths.cashierShiftsOrOpen && call.method === 'POST');
const executeOpening = (fake, overrides) => execute(checkRegister, fake, { config: proofConfig, autoOpen, ...overrides });

function openingProvider(overrides = {}) {
  return provider({
    [paths.register]: () => Response.json(openingRegister),
    [paths.detailedRegister]: () => Response.json(openingDetails),
    [paths.registerShifts]: () => Response.json(emptyShiftPage),
    [paths.cashierShiftsOrOpen]: request => request.method === 'GET'
      ? Response.json(emptyShiftPage) : Response.json(pendingOpen, { status: 202 }),
    [paths.exactShift]: () => Response.json(openProof),
    [paths.shift]: () => Response.json(openProof),
    ...overrides
  });
}

test('new preflight opens only after online, active register and two authoritative empty counterparty shift lists', async () => {
  const fake = openingProvider();
  let claims = 0;
  const gate = { ...autoOpen, beforeOpen: async () => { claims++; assert.equal(openingWrites(fake).length, 0); return true; } };
  assert.deepEqual(await executeOpening(fake, { autoOpen: gate }), { kind: 'register_ready' });
  assert.equal(claims, 1);
  assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.detailedRegister,
    paths.registerShifts, paths.cashierShiftsOrOpen, paths.cashierShiftsOrOpen, paths.exactShift, paths.shift]);
  for (const index of [3, 4]) {
    const query = new URLSearchParams(fake.calls[index].search);
    assert.deepEqual(query.getAll('statuses'), ['CREATED', 'OPENING', 'OPENED', 'CLOSING']);
    assert.equal(query.get('limit'), '1');
  }
  assert.equal(fake.calls[3].headers.Authorization, undefined);
  assert.equal(fake.calls[4].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(openingWrites(fake).map(call => call.body), [{ id: shiftId }]);
  assert.equal(Object.keys(openingWrites(fake)[0].headers).some(name => name.toLowerCase() === 'x-device-id'), false);
});

test('no opening for legacy/already open, offline, unauthorized, malformed, in-flight, or unapproved preflight', async () => {
  const already = provider();
  assert.deepEqual(await executeOpening(already), { kind: 'register_ready' });
  assert.deepEqual(callPaths(already), [paths.register, paths.login, paths.shift]);

  let claims = 0;
  for (const [responses, kind] of [
    [{ [paths.register]: () => Response.json({ ...openingRegister, has_shift: null }) }, 'shift_unverified'],
    [{ [paths.register]: () => Response.json({ ...openingRegister, offline_mode: undefined }) }, 'shift_unverified'],
    [{ [paths.register]: () => Response.json({ ...openingRegister, stay_offline: true }) }, 'shift_unverified'],
    [{ [paths.register]: () => Response.json({ ...openingRegister, is_test: true }) }, 'register_unverified'],
    [{ [paths.login]: () => Response.json({}, { status: 401 }) }, 'auth_failed'],
    [{ [paths.detailedRegister]: () => Response.json({ ...openingDetails, active: false }) }, 'shift_unverified'],
    [{ [paths.detailedRegister]: () => Response.json({ ...openingDetails, is_test: true }) }, 'shift_unverified'],
    [{ [paths.detailedRegister]: () => Response.json({ ...openingDetails, fiscal_number: '1111111111' }) }, 'shift_unverified'],
    [{ [paths.registerShifts]: () => Response.json({ ...emptyShiftPage, results: [{ status: 'CLOSING' }] }) }, 'shift_unverified'],
    [{ [paths.registerShifts]: () => Response.json({ results: [] }) }, 'shift_unverified'],
    [{ [paths.registerShifts]: () => Response.json({}, { status: 429 }) }, 'shift_unverified'],
    [{ [paths.cashierShiftsOrOpen]: () => Response.json({ ...emptyShiftPage, results: [{ status: 'OPENING' }] }) }, 'shift_unverified']
  ]) {
    const fake = openingProvider(responses);
    const gate = { ...autoOpen, beforeOpen: () => { claims++; return true; } };
    assert.deepEqual(await executeOpening(fake, { autoOpen: gate }), { kind });
    assert.equal(openingWrites(fake).length, 0);
  }
  assert.equal(claims, 0);
  const denied = openingProvider();
  assert.deepEqual(await executeOpening(denied, { autoOpen: { ...autoOpen, beforeOpen: async () => false } }),
    { kind: 'shift_open_not_sent' });
  assert.equal(openingWrites(denied).length, 0);
  const unconfigured = openingProvider();
  assert.deepEqual(await executeOpening(unconfigured, { autoOpen: undefined }), { kind: 'shift_unverified' });
  assert.deepEqual(callPaths(unconfigured), [paths.register, paths.login, paths.shift]);
  const manualAdvance = openingProvider();
  assert.deepEqual(await execute(advance, manualAdvance, { autoOpen }), { kind: 'shift_unverified', receiptId });
  assert.deepEqual(callPaths(manualAdvance), [paths.register, paths.login, paths.shift]);
  const delivery = openingProvider();
  assert.deepEqual(await execute(link, delivery, { autoOpen, advanceProof: ready }),
    { kind: 'created', projectId, ttn, receiptId, relationId });
  assert.equal(openingWrites(delivery).length, 0);
});

test('no retry or ready proof for mismatched, closed, uncertain, stale, or tax-unverified new shifts', async () => {
  for (const [responses, kind] of [
    [{ [paths.exactShift]: () => Response.json({ ...openProof, id: projectId }) }, 'shift_open_unverified'],
    [{ [paths.exactShift]: () => Response.json({ ...openProof, status: 'CLOSED' }) }, 'shift_open_failed'],
    [{ [paths.exactShift]: () => Response.json({ ...openProof, taxes: [{ code: '8' }] }) }, 'tax_unverified'],
    [{ [paths.exactShift]: () => Response.json({ ...openProof, opened_at: '2026-02-31T12:30:01Z' }) }, 'shift_open_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, cash_register: { ...openProof.cash_register, id: projectId } }) }, 'shift_open_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, opened_at: '2026-12-13T23:59:59Z' }) }, 'shift_open_unverified'],
    [{ [paths.shift]: () => Response.json({}, { status: 401 }) }, 'shift_open_unverified'],
    [{ [paths.exactShift]: () => Response.json(pendingOpen) }, 'shift_open_pending'],
    [{ [paths.cashierShiftsOrOpen]: request => request.method === 'GET' ? Response.json(emptyShiftPage) :
      Response.json({ message: 'synthetic secret provider detail' }, { status: 503 }) }, 'shift_open_unverified']
  ]) {
    const fake = openingProvider(responses);
    assert.deepEqual(await executeOpening(fake), { kind });
    assert.equal(openingWrites(fake).length, 1);
    assert.equal(fake.calls.some(call => call.path === paths.advance), false);
  }
});

test('enabled preflight and advance reject a stale or unproven previously opened shift without writes', async () => {
  const gate = { ...autoOpen, acceptExistingOpenedAt: autoOpen.acceptOpenedAt };
  for (const opened_at of [undefined, '2026-12-13T23:59:59Z', '2026-02-31T12:30:01Z']) {
    const preflight = provider({ [paths.shift]: () => Response.json({ ...shift, opened_at }) });
    assert.deepEqual(await executeOpening(preflight, { autoOpen: gate }), { kind: 'shift_stale' });
    assert.deepEqual(callPaths(preflight), [paths.register, paths.login, paths.shift]);
    const createAdvance = provider({ [paths.shift]: () => Response.json({ ...shift, opened_at }) });
    assert.deepEqual(await execute(advance, createAdvance, { acceptShiftOpenedAt: autoOpen.acceptOpenedAt }),
      { kind: 'shift_stale', receiptId });
    assert.deepEqual(callPaths(createAdvance), [paths.register, paths.login, paths.shift]);
  }
  const preflight = provider({ [paths.shift]: () => Response.json(openProof) });
  assert.deepEqual(await executeOpening(preflight, { autoOpen: gate }), { kind: 'register_ready' });
  assert.equal(openingWrites(preflight).length, 0);
  const createAdvance = provider({ [paths.shift]: () => Response.json(openProof) });
  assert.deepEqual(await execute(advance, createAdvance, { acceptShiftOpenedAt: autoOpen.acceptOpenedAt }), ready);
});

test('active pinned cashier shift overrides only a literal stale register hint with fresh fiscal day proof', async () => {
  const pinned = { ...proofConfig, cashRegisterFiscalNumber: registerFiscalNumber };
  const acceptShiftOpenedAt = date => date === timestamp;
  const diagnostics = [];
  const fake = openingProvider();
  const options = { config: pinned, acceptShiftOpenedAt, onDiagnostic: item => diagnostics.push(item) };
  assert.deepEqual(await execute(checkRegister, fake, options), { kind: 'register_ready' });
  assert.deepEqual(await execute(advance, fake, options), ready);
  assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.shift, paths.register, paths.login, paths.shift, paths.advance]);
  assert.deepEqual(diagnostics, [{ stage: 'preflight_shift', reason: 'stale_register_hint_overruled' },
    { stage: 'advance_shift', reason: 'stale_register_hint_overruled' }]);
  for (const [responses, kind] of [
    [{ [paths.register]: () => Response.json({ ...openingRegister, has_shift: undefined }) }, 'shift_unverified'],
    [{ [paths.register]: () => Response.json({ ...openingRegister, offline_mode: true }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, status: 'CLOSED' }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, closed_at: timestamp }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, cash_register: { ...openProof.cash_register, active: false } }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, cash_register: { ...openProof.cash_register, fiscal_number: '1111111111' } }) }, 'shift_unverified'],
    [{ [paths.shift]: () => Response.json({ ...openProof, opened_at: '2026-12-13T23:59:59Z' }) }, 'shift_stale'],
    [{ [paths.shift]: () => Response.json({ ...openProof, taxes: [] }) }, 'tax_unverified'],
    [{ [paths.shift]: () => Response.json({ message: 'do not expose provider data' }, { status: 429 }) }, 'shift_unverified'],
    [{ [paths.shift]: () => { throw new Error('do not expose transport data'); } }, 'shift_unverified']
  ]) {
    const failed = openingProvider(responses);
    assert.deepEqual(await execute(advance, failed, options), { kind, receiptId });
    assert.equal(failed.calls.some(call => call.path === paths.advance), false);
    assert.equal(openingWrites(failed).length, 0);
  }
  assert.ok(diagnostics.some(item => item.reason === 'cashier_shift_http' && item.httpStatus === 429));
  assert.ok(diagnostics.some(item => item.reason === 'cashier_shift_transport'));
  assert.doesNotMatch(JSON.stringify(diagnostics), /do not expose|synthetic.jwt|example-license/);
});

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

test('linked advance for a set and extra single pillowcase preserves both goods and the exact COD', () => {
  const withExtra = build({ ...input, order: { ...order, totalAmount: 2025, codAmount: 1825,
    itemsSummary: 'Комплект постільної білизни Євро двоспальний; наволочки (2 шт), 70/70; додаткова наволочка 50/70, 1 шт' } });
  assert.equal(withExtra.codKopecks, 182500);
  assert.equal(withExtra.advanceBody.ettn, ttn);
  assert.deepEqual(withExtra.advanceBody.goods.map(x => [x.good.code, x.good.price, x.quantity]),
    [['MIVA-BED-EURO-2', 185000, 1000], ['MIVA-PILLOWCASE-SINGLE-50X70', 17500, 1000]]);
  assert.deepEqual(withExtra.advanceBody.payments, [{ type: 'CASHLESS', value: 20000, label: 'З поточного рахунку' }]);
  assert.equal(withExtra.advanceBody.delivery, undefined);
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

test('exact receipt probe distinguishes authenticated coded 404 absence from arbitrary responses', async () => {
  for (const [response, result] of [
    [() => Response.json({ code: 'base.not_found', message: 'synthetic absence' }, { status: 404 }),
      { kind: 'advance_absent', receiptId }],
    [() => Response.json({ detail: 'Not Found' }, { status: 404 }), { kind: 'outcome_unknown', receiptId }],
    [() => Response.json({ code: 'receipt.other_code', message: 'synthetic' }, { status: 404 }), { kind: 'outcome_unknown', receiptId }],
    [() => Response.json({ code: 'base.not_found', message: 'synthetic' }, { status: 500 }), { kind: 'outcome_unknown', receiptId }],
    [() => new Response('<html>not found</html>', { status: 404 }), { kind: 'outcome_unknown', receiptId }],
    [() => Response.json({ code: 'base.not_found', message: 'synthetic' }, { status: 401 }), { kind: 'auth_failed', receiptId }],
    [() => Response.json({}, { status: 403 }), { kind: 'auth_failed', receiptId }],
    [() => Response.json({}, { status: 429 }), { kind: 'advance_pending', receiptId }],
    [() => Response.json(fiscalReceipt), ready],
    [() => Response.json({ ...fiscalReceipt, cash_register_id: projectId }), { kind: 'outcome_unknown', receiptId }],
    [() => new Promise(() => {}), { kind: 'outcome_unknown', receiptId }]
  ]) {
    const fake = provider({ [paths.receipt]: response });
    assert.deepEqual(await execute(probe, fake, { timeoutMs: 120 }), result);
    assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt]);
    assert.equal(fake.calls[2].headers.Authorization, `Bearer ${token}`);
    assert.equal(fake.calls[2].method, 'GET');
  }
});

test('recovery duplicate probe is read-only and fails closed on incomplete pages, another receipt, or linked project', async () => {
  const since = '2026-12-14T22:00:00.000Z';
  const now = Date.parse('2026-12-15T12:25:00.000Z');
  const emptyReceipts = { meta: { limit: 100, offset: 0 }, results: [] };
  const recoveryProvider = overrides => provider({ [paths.receiptList]: () => Response.json(emptyReceipts),
    [paths.projectList]: () => Response.json([]), ...overrides });
  const scopedProject = { ...project, dateCreated: since };
  const matchingReceipt = { ...fiscalReceipt, id: projectId };
  const args = { since, now };
  const checked = recoveryProvider();
  assert.deepEqual(await execute(probeRecovery, checked, args), { kind: 'recovery_clear' });
  assert.deepEqual(callPaths(checked), [paths.register, paths.login, paths.projectList, paths.receiptList]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(checked.calls[2].search)),
    { provider: 'novapost', date_from: since, limit: '100', offset: '0' });
  assert.deepEqual(Object.fromEntries(new URLSearchParams(checked.calls[3].search)),
    { cash_register_id: registerId, from_date: since, self_receipts: 'false', limit: '100', offset: '0' });
  assert.ok(checked.calls.slice(2).every(call => call.method === 'GET'));
  for (const [responses, kind] of [
    [{ [paths.projectList]: () => Response.json([scopedProject]) }, 'possible_existing_project'],
    [{ [paths.projectList]: () => Response.json([{ ...scopedProject, cashRegister: { id: projectId } }]) }, 'possible_existing_project'],
    [{ [paths.projectList]: () => Response.json(new Array(100).fill(scopedProject)) }, 'recovery_unverified'],
    [{ [paths.projectList]: () => Response.json({ results: [] }) }, 'recovery_unverified'],
    [{ [paths.receiptList]: () => Response.json({ ...emptyReceipts, results: [matchingReceipt] }) }, 'possible_existing_receipt'],
    [{ [paths.receiptList]: () => Response.json({ ...emptyReceipts, results: [{ ...matchingReceipt, status: 'CREATED' }] }) }, 'possible_existing_receipt'],
    [{ [paths.receiptList]: () => Response.json({ ...emptyReceipts, results: [{ ...matchingReceipt,
      total_sum: 175000, total_payment: 175000 }] }) }, 'possible_existing_receipt'],
    [{ [paths.receiptList]: () => Response.json({ ...emptyReceipts, results: [{ ...matchingReceipt, cash_register_id: projectId }] }) }, 'recovery_unverified'],
    [{ [paths.receiptList]: () => Response.json({ ...emptyReceipts, meta: { ...emptyReceipts.meta, total_items: 1 } }) }, 'recovery_unverified'],
    [{ [paths.receiptList]: () => Response.json({}, { status: 403 }) }, 'recovery_unverified']
  ]) {
    const fake = recoveryProvider(responses);
    assert.deepEqual(await execute(probeRecovery, fake, args), { kind });
    assert.equal(fake.calls.some(call => call.path === paths.advance || call.path === paths.project), false);
  }
  for (const bad of [{ since: '2026-12-14T00:00:00.000Z' }, { since: '2026-12-14T22:00:00.001Z' },
    { excludeReceiptId: projectId }, { excludeReceiptId: null }]) {
    const fake = recoveryProvider();
    assert.deepEqual(await execute(probeRecovery, fake, { ...args, ...bad }), { kind: 'recovery_unverified' });
    assert.equal(fake.calls.length, 0);
  }
  const exclude = recoveryProvider({ [paths.receiptList]: () => Response.json({ ...emptyReceipts, results: [fiscalReceipt] }) });
  assert.deepEqual(await execute(probeRecovery, exclude, { ...args, excludeReceiptId: receiptId }), { kind: 'recovery_clear' });
  assert.deepEqual(callPaths(exclude), [paths.register, paths.login, paths.receipt, paths.projectList, paths.receiptList]);
  const unsafeExclusion = recoveryProvider({ [paths.receipt]: () => Response.json({ ...fiscalReceipt, status: 'CREATED' }) });
  assert.deepEqual(await execute(probeRecovery, unsafeExclusion, { ...args, excludeReceiptId: receiptId }), { kind: 'recovery_unverified' });
  assert.deepEqual(callPaths(unsafeExclusion), [paths.register, paths.login, paths.receipt]);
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

test('links only the confirmed advance and sends its exact verified balance, not zero or the full amount', async () => {
  const fake = provider();
  assert.deepEqual(await execute(link, fake, { advanceProof: ready }),
    { kind: 'created', projectId, ttn, receiptId, relationId });
  assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt, paths.chain, paths.project]);
  assert.equal(fake.calls.at(-1).method, 'POST');
  assert.deepEqual(fake.calls.at(-1).body, {
    provider: 'novapost', receiptRelationId: relationId, senderPhone: '380001234567',
    receipt_body: { relationId, payments: [{ value: 155000, type: 'ETTN', label: 'Експрес-накладна', ettn: ttn }] }
  });
  assert.ok(!fake.calls.some(x => x.path === paths.advance));
});

const diagnosticSummary = ({stage, reason, httpStatus}) => ({ stage, reason,
  ...(httpStatus === undefined ? {} : { httpStatus }) });

test('optional outer relation may be absent only when the project response proves its exact nested relation', async () => {
  for (const [outer, nested, confirmed] of [
    [undefined, relationId, true],
    [null, relationId, true],
    [relationId, relationId, true],
    [undefined, undefined, false],
    [undefined, 'different-relation', false],
    ['', relationId, false],
    ['different-relation', relationId, false],
    [relationId, 'different-relation', false]
  ]) {
    const fake = provider({ [paths.project]: () => Response.json({
      ...project, receiptRelationId: outer, receiptBody: { relationId: nested }
    }) });
    const diagnostics = [];
    assert.deepEqual(await execute(link, fake, { advanceProof: ready, onDiagnostic: item => diagnostics.push(item) }),
      confirmed ? { kind: 'created', projectId, ttn, receiptId, relationId } : { kind: 'outcome_unknown', receiptId });
    assert.deepEqual(diagnostics.map(diagnosticSummary), confirmed ? [] :
      [{ stage: 'project_post', reason: 'project_relation_unverified', httpStatus: 200 }]);
    assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt, paths.chain, paths.project]);
  }
});

test('diagnoses linked project failures without exposing provider fields or changing authorization', async () => {
  const privateData = { message: 'synthetic private provider data', receiptId, relationId, token };
  const http = status => () => Response.json(privateData, { status });
  for (const [path, reply, options, kind, stage, reason, httpStatus] of [
    [null, null, { advanceProof: null }, 'chain_unverified', 'project_setup', 'advance_input_unverified'],
    [paths.register, http(503), {}, 'register_unverified', 'project_register', 'register_http', 503],
    [paths.register, () => Response.json({ ...register, id: projectId }), {}, 'register_unverified', 'project_register', 'register_identity_unverified', 200],
    [paths.login, http(401), {}, 'auth_failed', 'project_auth', 'sign_in_http', 401],
    [paths.login, () => Response.json(privateData), {}, 'auth_failed', 'project_auth', 'sign_in_unverified', 200],
    [paths.receipt, http(429), {}, 'chain_unverified', 'project_advance', 'advance_lookup_http', 429],
    [paths.receipt, () => Response.json({ ...fiscalReceipt, fiscal_code: '1122367514' }), {}, 'chain_unverified', 'project_advance', 'advance_proof_unverified'],
    [paths.chain, http(404), {}, 'chain_unverified', 'project_chain', 'chain_http', 404],
    [paths.chain, () => Response.json({ ...chain, left_to_pay: 155001 }), {}, 'chain_unverified', 'project_chain', 'chain_amount_mismatch', 200],
    [paths.chain, () => Response.json({ ...chain, receipt_chain: null }), {}, 'chain_unverified', 'project_chain', 'chain_response_unverified', 200],
    [null, null, { beforeCreate: () => false }, 'not_sent', 'project_post', 'write_not_authorized'],
    [paths.project, http(400), {}, 'outcome_unknown', 'project_post', 'project_create_http', 400],
    [paths.project, () => Response.json({ ...project, rawError: privateData.message }), {}, 'outcome_unknown', 'project_post', 'project_reported_error', 200],
    [paths.project, () => { throw new Error(privateData.message); }, {}, 'outcome_unknown', 'project_post', 'transport_unverified']
  ]) {
    const fake = provider(path == null ? {} : { [path]: reply });
    const diagnostics = [];
    const expected = options.advanceProof === null ? { kind } : { kind, receiptId };
    assert.deepEqual(await execute(link, fake, { advanceProof: ready, ...options, onDiagnostic: item => diagnostics.push(item) }), expected);
    assert.deepEqual(diagnostics.map(diagnosticSummary), [{ stage, reason, ...(httpStatus === undefined ? {} : { httpStatus }) }]);
    for (const diagnostic of diagnostics) {
      const logged = JSON.stringify(diagnostic);
      for (const privateValue of [privateData.message, receiptId, relationId, token, ttn, order.phone, config.licenseKey]) {
        assert.ok(!logged.includes(privateValue));
      }
    }
    assert.equal(callPaths(fake).filter(item => item === paths.project).length, kind === 'outcome_unknown' ? 1 : 0);
    assert.ok(!callPaths(fake).includes(paths.advance));
  }
  const fake = provider({ [paths.project]: http(400) });
  assert.deepEqual(await execute(link, fake, {
    advanceProof: ready, onDiagnostic: () => { throw new Error(privateData.message); }
  }), { kind: 'outcome_unknown', receiptId });
  assert.equal(callPaths(fake).filter(path => path === paths.project).length, 1);
});

test('only an explicit project rate limit is classified as retryable; never resends in the client', async () => {
  for (const [status, message, header, expected] of [
    [429, 'not logged', '240', 240_000],
    [429, 'not logged', null, 0],
    [400, 'Nova Poshta: Too many requests', null, 0],
    [400, 'Перевищено ліміт запитів до API Нової Пошти', null, 0],
    [400, 'Nova Poshta: invalid waybill', null, null],
    [400, 'rate limit exceeded', null, null],
    [503, 'Nova Poshta: Too many requests', null, null]
  ]) {
    const diagnostics = [];
    const fake = provider({ [paths.project]: () => Response.json({ message }, {
      status, headers: header ? { 'Retry-After': header } : {}
    }) });
    assert.deepEqual(await execute(link, fake, { advanceProof: ready, onDiagnostic: x => diagnostics.push(x) }),
      expected === null ? { kind: 'outcome_unknown', receiptId } :
        { kind: 'project_rate_limited', receiptId, retryAfterMs: expected });
    assert.deepEqual(diagnostics.map(diagnosticSummary), [{ stage: 'project_post',
      reason: expected === null ? 'project_create_http' : 'project_rate_limited', httpStatus: status }]);
    assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt, paths.chain, paths.project]);
  }
});

test('Checkbox amount rejection is logged with checked and submitted sums, but never retried or logged verbatim', async () => {
  const providerMessage = 'Сума накладної відрізняється від суми чека.';
  for (const contentType of ['application/json', 'application/problem+json; charset=UTF-8']) {
    const diagnostics = [];
    const fake = provider({ [paths.project]: () => Response.json({
      detail: `#400: ${providerMessage} Private: ${ttn} ${order.email} ${token}`,
      errors: ['Nova Poshta: Too many requests']
    }, { status: 400, headers: { 'Content-Type': contentType, 'Retry-After': '60' } }) });
    assert.deepEqual(await execute(link, fake, { advanceProof: ready, onDiagnostic: x => diagnostics.push(x) }),
      { kind: 'project_amount_rejected', receiptId });
    assert.deepEqual(diagnostics, [{ stage: 'project_post', reason: 'provider_waybill_amount_mismatch', httpStatus: 400,
      ttnLast4: '0011', orderKopecks: 175000, advanceKopecks: 20000, expectedCodKopecks: 155000,
      chainLeftKopecks: 155000, projectSentKopecks: 155000, providerMessage }]);
    assert.deepEqual(callPaths(fake), [paths.register, paths.login, paths.receipt, paths.chain, paths.project]);
  }
});

test('zero or a different amount returned by Checkbox is not proof of a correctly saved project', async () => {
  for (const totalSum of [0, 175000, 154999]) {
    const fake = provider({ [paths.project]: () => Response.json({ ...project, totalSum }) });
    const diagnostics = [];
    assert.deepEqual(await execute(link, fake, { advanceProof: ready, onDiagnostic: x => diagnostics.push(x) }),
      { kind: 'outcome_unknown', receiptId });
    assert.equal(diagnostics[0].reason, 'project_amount_mismatch');
    assert.equal(diagnostics[0].projectSentKopecks, 155000);
    assert.equal(diagnostics[0].returnedProjectKopecks, totalSum);
    assert.equal(callPaths(fake).filter(x => x === paths.project).length, 1);
  }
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
