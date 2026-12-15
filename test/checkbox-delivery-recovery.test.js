import assert from 'node:assert/strict';
import test from 'node:test';
import { checkboxDeliveryAdvanceId } from '../netlify/lib/checkbox-delivery-linked-attempt.js';
import { planLinkedCheckout, recoverLinkedCheckout, selectedLinkedRecovery } from '../netlify/lib/checkbox-delivery-linked.js';
import { attachTtn, createOrder, markPrepaymentReceived } from '../netlify/lib/order-core.js';

const ttn = '20450000000024';
const id = 'MIVA-SYNTHETIC-RECOVERY';
const attemptId = '516a981c-52e1-4ad0-92e7-9e45e9c81be1';
const projectId = '1aec0ff7-bffc-4dca-8032-4286ee9e67f7';
const now = () => Date.parse('2026-12-15T11:53:00.000Z');
const advanceId = checkboxDeliveryAdvanceId(ttn);
const envFixture = () => ({ CONTEXT: 'production', MIVA_CHECKBOX_LINKED_START_AT: '2026-12-14T19:51:54.758Z',
  MIVA_CHECKBOX_LINKED_FISCAL_REGISTER: '4000000009', MIVA_CHECKBOX_DELIVERY_TAX_CODE: '8',
  MIVA_CHECKBOX_LINKED_AUTO_OPEN: 'enabled', CHECKBOX_CASHIER_PIN: '654321', CHECKBOX_LICENSE_KEY: 'synthetic-only-license',
  MIVA_CHECKBOX_LINKED_RECOVERY: `${ttn}@20000@165000@2026-12-15T12:15:00.000Z` });

function fixture({ mode = 'absent', history = 'recovery_clear', state = 'advance_reserved', reserved = false } = {}) {
  const env = envFixture(), carrierDate = '2026-12-15T10:45:20.000Z';
  const original = createOrder({ id, customerName: 'Synthetic customer', phone: '+380671111111',
    itemsSummary: 'Комплект постільної білизни євро двоспальний', totalAmount: 1850, prepaymentAmount: 200 },
  { now: '2026-12-15T10:41:00.000Z' });
  const paid = markPrepaymentReceived(original, 200, '2026-12-15T10:44:00.000Z');
  const waybill = { ttn, ref: 'synthetic-np-ref' };
  const order = { ...attachTtn(paid, ttn), novaPoshtaRef: waybill.ref, novaPoshtaCreatedAt: carrierDate };
  const prepared = planLinkedCheckout({ accepted: { order: paid, preview: {
    start: env.MIVA_CHECKBOX_LINKED_START_AT, senderPhone: '380671234567'
  } }, order, shipment: { codAmount: 1650 }, waybill }, { env, now: now() });
  assert.equal(prepared.kind, 'prepared');
  order.checkboxDeliveryIntent = prepared.intent;

  const events = [];
  const proof = { kind: 'advance_confirmed', receiptId: advanceId, relationId: 'relation-1337', fiscalCode: '1234567890' };
  let record = { state, orderId: id, advanceId, attemptId, ttn,
    ...(reserved ? { advanceRecoveryReservedAt: '2026-12-15T11:51:00.000Z' } : {}),
    ...(state === 'advance_done' ? { relationId: proof.relationId } : {}) };
  const store = {
    read: async t => { assert.equal(t, ttn); return { kind: 'record', record, etag: record.state }; },
    claimAdvance: async () => assert.fail('recovery cannot start an unrelated new attempt'),
    reserveAdvanceRecovery: async input => {
      assert.equal(input.etag, 'advance_reserved'); assert.equal(input.attemptId, attemptId);
      events.push('reserve'); record = { ...record, advanceRecoveryReservedAt: input.reservedAt };
      return { kind: 'recovery_reserved', record, etag: 'one-off' };
    },
    confirmAdvance: async input => {
      assert.equal(input.receiptId, advanceId); assert.equal(input.attemptId, attemptId);
      events.push('record-advance'); record = { ...record, state: 'advance_done', relationId: input.relationId };
      return { kind: 'advance_done', etag: 'advance_done' };
    },
    claimProject: async input => {
      assert.equal(input.etag, 'advance_done'); events.push('claim-project');
      record = { ...record, state: 'project_reserved' };
      return { kind: 'project_claimed', etag: 'project_reserved' };
    },
    confirmProject: async input => {
      assert.equal(input.projectId, projectId); events.push('record-project');
      record = { ...record, state: 'created' };
      return { kind: 'created', etag: 'created' };
    }
  };
  const readOrder = async requested => { assert.equal(requested, id); return order; };
  const options = { env, now, store,
    probeAdvance: async ({ plan }) => {
      assert.equal(plan.receiptId, advanceId); events.push('probe-id');
      return mode === 'confirmed' ? proof : { kind: `advance_${mode}`, receiptId: advanceId };
    },
    checkDuplicates: async ({ plan, since, excludeReceiptId }) => {
      assert.equal(plan.ttn, ttn); assert.equal(plan.prepaymentKopecks, 20000); assert.equal(plan.codKopecks, 165000);
      assert.equal(excludeReceiptId, mode === 'confirmed' ? advanceId : undefined);
      assert.equal(since, '2026-12-14T22:00:00.000Z'); events.push('check-history'); return { kind: history };
    },
    verifyRegister: async () => { events.push('verify-shift'); return { kind: 'register_ready' }; },
    sendAdvance: async ({ beforeCreate, plan }) => {
      assert.equal(await beforeCreate(), true); assert.ok(record.advanceRecoveryReservedAt);
      assert.equal(plan.advanceBody.id, advanceId); events.push('post-advance'); return proof;
    },
    sendProject: async ({ beforeCreate, plan, advanceProof }) => {
      assert.equal(await beforeCreate(), true); assert.equal(record.state, 'project_reserved');
      assert.equal(plan.ttn, ttn); events.push('post-project');
      return { kind: 'created', ttn, projectId, receiptId: advanceId, relationId: advanceProof.relationId };
    }
  };
  return { run: () => recoverLinkedCheckout({ readOrder }, options), events, env };
}

test('one-off same-TTN recovery checks all duplicates, then reserves and sends the original UUID once', async () => {
  const { run, events } = fixture();
  assert.deepEqual(await run(), { kind: 'created' });
  assert.deepEqual(events, ['probe-id', 'check-history', 'verify-shift', 'reserve', 'post-advance',
    'record-advance', 'claim-project', 'post-project', 'record-project']);
  assert.deepEqual(await run(), { kind: 'created' });
  assert.equal(events.filter(e => e === 'post-advance').length, 1);
  assert.equal(events.filter(e => e === 'post-project').length, 1);
});

test('exactly confirmed existing advance permits one link and never resends the fiscal write', async () => {
  for (const state of ['advance_reserved', 'advance_processing', 'advance_done']) {
    const { run, events } = fixture({ state, mode: 'confirmed' });
    assert.deepEqual(await run(), { kind: 'created' });
    assert.equal(events.includes('post-advance'), false);
    assert.equal(events.includes('reserve'), false);
    assert.equal(events.includes('post-project'), true);
  }
});

test('possible manual advance, possible project, missing authority or lost prior send never writes', async () => {
  for (const args of [{ history: 'possible_existing_receipt' }, { history: 'possible_existing_project' },
    { mode: 'pending' }, { mode: 'unknown' }, { reserved: true }, { state: 'project_reserved' }]) {
    const { run, events } = fixture(args);
    assert.notEqual((await run()).kind, 'created');
    assert.equal(events.some(e => e === 'reserve' || e.startsWith('post')), false);
  }
});

test('production selector and time limit, both screenshot amounts must match the canonical order', async () => {
  const { run, events, env } = fixture();
  assert.equal(selectedLinkedRecovery({ ...env, CONTEXT: 'deploy-preview' }, now()), null);
  assert.equal(selectedLinkedRecovery(env, now() + 3600000), null);
  env.MIVA_CHECKBOX_LINKED_RECOVERY = env.MIVA_CHECKBOX_LINKED_RECOVERY.replace('@165000@', '@160000@');
  assert.equal((await run()).kind, 'order_unverified');
  assert.deepEqual(events, []);
});
