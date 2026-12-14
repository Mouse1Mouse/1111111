import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNewCheckboxDeliveryPreview } from '../netlify/lib/checkbox-delivery-preview.js';

const ID = 'MIVA-IG-261214-SYNTH1';
const TTN = '20450000000000';
const REF = 'a004d580-f9e2-4c8f-b559-0af2a2747ce4';
const CREATED_TTN = '2026-12-14T08:03:00.000Z';

function freshDelivery({ prepaymentAmount = 200, totalAmount = 1750 } = {}) {
  const codAmount = totalAmount - prepaymentAmount;
  const previousOrder = {
    id: ID, source: 'instagram', status: 'ready_to_ship', ttn: '',
    createdAt: '2026-12-14T08:00:00.000Z',
    customerName: 'Synthetic TTN recipient', phone: '+380671111111', email: 'preview@example.test',
    itemsSummary: 'Комплект постільної білизни — двоспальний',
    totalAmount, prepaymentAmount, codAmount,
    prepaymentSource: prepaymentAmount ? 'monobank_iban' : '',
    prepaymentReceivedAt: prepaymentAmount ? '2026-12-14T08:01:00.000Z' : null
  };
  return {
    previousOrder,
    order: { ...previousOrder, status: 'awaiting_novapay', ttn: TTN,
      novaPoshtaRef: REF, novaPoshtaCreatedAt: CREATED_TTN },
    shipment: { orderId: ID, totalAmount, codAmount, recipientPhone: '+380671111111' },
    waybill: { ttn: TTN, ref: REF }
  };
}

test('fresh payment-controlled TTN gets a local-only preview with exact kopecks, never a project', () => {
  const input = freshDelivery();
  const before = structuredClone(input);
  const result = buildNewCheckboxDeliveryPreview(input);
  assert.equal(result.version, 1);
  assert.equal(result.state, 'local_preview');
  assert.equal(result.ttn, TTN);
  assert.equal(result.preparedAt, CREATED_TTN);
  assert.deepEqual(result.amounts, { totalKopecks: 175000, prepaymentKopecks: 20000, codKopecks: 155000 });
  assert.ok(result.blockers.includes('prepayment_link_required'),
    'a manually marked bank advance is not a linked Checkbox receipt');
  const text = JSON.stringify(result);
  for (const hidden of [input.order.phone, input.order.email, input.order.customerName]) {
    assert.ok(!text.includes(hidden), 'the preview carries no buyer contact or name');
  }
  assert.deepEqual(input, before);
});

test('a fresh full COD order does not require advance linkage; unclear catalog and missing contact still block', () => {
  const input = freshDelivery({ prepaymentAmount: 0 });
  const result = buildNewCheckboxDeliveryPreview(input);
  assert.equal(result.state, 'local_preview');
  assert.deepEqual(result.amounts, { totalKopecks: 175000, prepaymentKopecks: 0, codKopecks: 175000 });
  assert.ok(!result.blockers.includes('prepayment_link_required'));

  const unreviewed = buildNewCheckboxDeliveryPreview({
    ...input, order: { ...input.order, itemsSummary: 'Невпізнана позиція', phone: '', email: '' }
  });
  assert.ok(unreviewed.blockers.includes('catalog_review'));
  assert.ok(unreviewed.blockers.includes('delivery_contact_missing'));
});

test('does not open a preview for an old or hand-entered TTN or a mismatched new-waybill response', () => {
  const input = freshDelivery();
  for (const ignored of [
    { ...input, previousOrder: { ...input.previousOrder, ttn: TTN } },
    { ...input, previousOrder: null },
    { ...input, order: { ...input.order, novaPoshtaCreatedAt: undefined, novaPoshtaRef: undefined } },
    { ...input, order: { ...input.order, novaPoshtaCreatedAt: 'not-a-timestamp' } },
    { ...input, waybill: { ...input.waybill, ttn: '20450000000001' } },
    { ...input, waybill: { ...input.waybill, ref: 'a004d580-f9e2-4c8f-b559-0af2a2747ce5' } },
    { ...input, previousOrder: { ...input.previousOrder, id: 'MIVA-IG-261214-SYNTH2' } }
  ]) {
    assert.equal(buildNewCheckboxDeliveryPreview(ignored), null);
  }
});

test('requires a positive control-of-payment total and exact agreement between the card and the shipment', () => {
  const input = freshDelivery();
  for (const ignored of [
    freshDelivery({ prepaymentAmount: 1750 }),
    { ...input, shipment: { ...input.shipment, codAmount: 1549.99 } },
    { ...input, order: { ...input.order, prepaymentAmount: 199.99 } },
    { ...input, order: { ...input.order, codAmount: 1550.001 } },
    { ...input, order: { ...input.order, status: 'ready_for_receipt' } }
  ]) {
    assert.equal(buildNewCheckboxDeliveryPreview(ignored), null);
  }
});
