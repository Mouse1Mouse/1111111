import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkboxDeliveryPilotNotice, holdsManualCheckboxReceipt, planCheckboxDeliveryPilot, registerPreparedCheckboxDelivery
} from '../netlify/lib/checkbox-delivery-pilot.js';

const ID = 'MIVA-NEW-COD-01';
const TTN = '20450000000011';
const START = '2026-12-14T12:00:00.000Z';
const ISSUED = '2026-12-14T12:01:00.000Z';
const NOW = Date.parse('2026-12-14T12:02:00.000Z');
const PROJECT = 'fe422c47-cfe7-431e-8465-42ecf950c901';
const env = { MIVA_CHECKBOX_DELIVERY_PILOT: `${ID}@${START}`, MIVA_CHECKBOX_DELIVERY_TAX_CODE: '8',
  MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID: 'c3798eba-1e60-4570-9071-5a1a8956bb84',
  CHECKBOX_LICENSE_KEY: 'synthetic-license-key', CHECKBOX_CASHIER_PIN: '123456' };

function fixture() {
  const previousOrder = { id: ID, source: 'instagram', ttn: '', itemsSummary: 'Комплект постільної білизни двоспальний',
    phone: '+380671111111', email: 'synthetic@example.test', totalAmount: 1750, prepaymentAmount: 0, codAmount: 1750 };
  const waybill = { ttn: TTN, ref: 'carrier-ref' };
  const order = { ...previousOrder, ttn: waybill.ttn, novaPoshtaRef: waybill.ref, novaPoshtaCreatedAt: ISSUED,
    status: 'awaiting_novapay' };
  return { previousOrder, order, waybill, shipment: { codAmount: 1750 }, operatorAuthorized: true };
}
const prepare = (data = fixture(), settings = env, now = NOW) => planCheckboxDeliveryPilot(data, { env: settings, now });

test('default off, one exact private new card within the live window; no mixed or existing order', () => {
  const good = fixture();
  assert.equal(prepare(good, {}).kind, 'not_selected');
  assert.equal(prepare({ ...good, operatorAuthorized: false }).kind, 'not_selected');
  assert.equal(prepare(good, env, Date.parse(START) + 60 * 60 * 1000).kind, 'not_selected');
  assert.equal(prepare(good, env, Date.parse(START) - 1).kind, 'not_selected');
  assert.equal(prepare(good, { ...env, MIVA_CHECKBOX_DELIVERY_PILOT: `OTHER@${START}` }).kind, 'not_selected');
  assert.equal(prepare({ ...good, previousOrder: { ...good.previousOrder, ttn: TTN } }).kind, 'not_eligible');
  assert.equal(prepare({ ...good, order: { ...good.order, novaPoshtaCreatedAt: START },
    waybill: { ...good.waybill, ref: 'different' } }).kind, 'not_eligible');
  assert.equal(prepare({ ...good, order: { ...good.order, itemsSummary: 'Невідомий товар' } }).kind, 'not_eligible');
  assert.equal(prepare({ ...good, order: { ...good.order, prepaymentAmount: 200, codAmount: 1550 },
    shipment: { codAmount: 1550 } }).kind, 'mixed_payment_blocked');
  assert.equal(prepare(good, { ...env, MIVA_CHECKBOX_DELIVERY_TAX_CODE: undefined }).kind, 'not_configured');
  const plan = prepare();
  assert.equal(plan.kind, 'prepared');
  assert.equal(holdsManualCheckboxReceipt({ ...good.order, checkboxDeliveryIntent: plan.intent }), true);
  assert.equal(holdsManualCheckboxReceipt({ ...good.order, ttn: '20450000000012', checkboxDeliveryIntent: plan.intent }), false);
  assert.equal(holdsManualCheckboxReceipt({ ...good.order, checkboxDeliveryPreview: plan.intent }), false);
  assert.ok(!JSON.stringify(plan).includes(good.order.email));
  assert.ok(!JSON.stringify(plan).includes(env.CHECKBOX_LICENSE_KEY));
});

test('checks durable order, locks TTN before one POST, and confirms only matching project identity', async () => {
  const data = fixture();
  const plan = prepare(data);
  const calls = [];
  const saved = { ...data.order, checkboxDeliveryIntent: plan.intent };
  const result = await registerPreparedCheckboxDelivery({ plan, readOrder: async id => {
    calls.push('strong-order-read'); assert.equal(id, ID); return saved;
  } }, { env, now: () => NOW, store: {
    async claim(input) {
      calls.push('claim'); assert.equal(input.ttn, TTN); assert.equal(input.orderId, ID);
      assert.match(input.attemptId, /^[0-9a-f-]{36}$/u);
      return { kind: 'claimed', etag: 'synthetic-revision' };
    },
    async confirmCreated(input) {
      calls.push('persist-created'); assert.equal(input.projectId, PROJECT);
      assert.equal(input.etag, 'synthetic-revision');
      return { kind: 'created' };
    }
  }, sendProject: async ({ body, beforeCreate }) => {
    calls.push('project-post');
    assert.equal(beforeCreate(), true);
    assert.equal(body.receipt_body.payments[0].ettn, TTN);
    assert.equal(body.receipt_body.delivery, undefined);
    return { kind: 'created', projectId: PROJECT, ttn: TTN };
  } });
  assert.deepEqual(calls, ['strong-order-read', 'claim', 'project-post', 'persist-created']);
  assert.deepEqual(result, { kind: 'created' });
  assert.match(checkboxDeliveryPilotNotice(result), /Фінальний чек ще не підтверджено/u);
});

test('no post for missing proof, changed card, ambiguous claim or expired scope; no second post after timeout', async () => {
  const data = fixture();
  const plan = prepare(data);
  const saved = { ...data.order, checkboxDeliveryIntent: plan.intent };
  let claims = 0, posts = 0;
  const store = { async claim() { claims++; return { kind: 'claim_unverified' }; } };
  const sendProject = async () => { posts++; throw Error('private upstream text'); };
  const run = (order, extra = {}) => registerPreparedCheckboxDelivery({ plan, readOrder: async () => order },
    { env, now: () => NOW, store, sendProject, ...extra });
  assert.equal((await run(data.order)).kind, 'order_unverified');
  assert.equal((await run({ ...saved, totalAmount: 1900, codAmount: 1900 })).kind, 'order_unverified');
  assert.equal((await run(saved, { now: () => NOW + 60 * 60 * 1000 })).kind, 'not_configured');
  assert.equal(claims, 0);
  assert.equal((await run(saved)).kind, 'claim_unverified');
  assert.equal(claims, 1);
  assert.equal(posts, 0);
  let reserved = false;
  const journal = { async claim() {
    if (reserved) return { kind: 'already_claimed' };
    reserved = true; return { kind: 'claimed', etag: 'synthetic-revision' };
  } };
  assert.deepEqual(await run(saved, { store: journal }), { kind: 'outcome_unknown' });
  assert.deepEqual(await run(saved, { store: journal }), { kind: 'already_claimed' });
  assert.equal(posts, 1);
});
