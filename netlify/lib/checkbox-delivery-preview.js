import { exactKopecks } from './exact-kopecks.js';
import { isValidEmail, isValidPhone, ORDER_STATUSES } from './order-core.js';
import { matchOrderSummaryToCatalog } from './product-catalog.js';

const TTN = /^\d{14}$/u;
const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u;
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/u;

const BLOCKER_TEXT = new Map([
  ['prepayment_unverified', 'Отримання передоплати не позначено в картці.'],
  ['prepayment_link_required', 'Для передоплати + післяплати потрібна підтверджена схема зв’язку в Checkbox. Позначка Monobank не є чеком передоплати.'],
  ['catalog_review', 'Номенклатуру й суми товарів потрібно звірити з каталогом.'],
  ['delivery_contact_missing', 'Немає коректного контакту для надсилання чека.']
]);

function canonicalTime(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && new Date(parsed).toISOString() === value;
}

/**
 * Pure local preparation for the positive, in-process Nova Poshta save only.
 * The caller must pass the order *before* attaching the exact returned TTN.
 * Never call for imported/manual TTNs, retries, or any reconciliation pass.
 * This is not a provider project; it cannot lead to a fiscal receipt or SMS.
 */
export function buildNewCheckboxDeliveryPreview({ previousOrder, order, shipment, waybill, fiscalItems } = {}) {
  if (!previousOrder || !order || previousOrder.source !== 'instagram' || order.source !== 'instagram' ||
      typeof order.id !== 'string' || !ORDER_ID.test(order.id) || previousOrder.id !== order.id ||
      previousOrder.ttn || previousOrder.checkboxDelivery || previousOrder.checkboxDeliveryPreview ||
      order.status !== ORDER_STATUSES.AWAITING_NOVAPAY || order.cancelledAt || order.closedAt ||
      order.receiptNumber || order.receiptCreatedAt || order.fiscalReceipt || order.checkboxDelivery ||
      order.novaPayReceivedAt || order.novaPaySettledAt || order.novaPayTransactionId ||
      typeof waybill?.ttn !== 'string' || !TTN.test(waybill.ttn) || waybill.ttn !== order.ttn ||
      typeof waybill.ref !== 'string' || !REF.test(waybill.ref) || waybill.ref !== order.novaPoshtaRef ||
      !canonicalTime(order.novaPoshtaCreatedAt)) return null;

  const totalKopecks = exactKopecks(order.totalAmount);
  const prepaymentKopecks = exactKopecks(order.prepaymentAmount);
  const codKopecks = exactKopecks(order.codAmount);
  if (totalKopecks === null || prepaymentKopecks === null || codKopecks === null || codKopecks <= 0 ||
      totalKopecks - prepaymentKopecks !== codKopecks || exactKopecks(shipment?.codAmount) !== codKopecks) return null;

  const blockers = [];
  if (prepaymentKopecks > 0) {
    if (!order.prepaymentReceivedAt) blockers.push('prepayment_unverified');
    // Bank evidence alone cannot supply an official Checkbox receipt relation.
    // Do not infer this from any undocumented order field or payment memo.
    blockers.push('prepayment_link_required');
  }
  const catalog = fiscalItems === undefined ? matchOrderSummaryToCatalog(order.itemsSummary, totalKopecks / 100)
    : { status: 'matched', items: fiscalItems };
  if (catalog.status !== 'matched' || !Array.isArray(catalog.items) || !catalog.items.length ||
      catalog.items.some(item => /^MIVA-(?:BED|SHEET-FITTED)-CUSTOM$/u.test(item.sku))) {
    blockers.push('catalog_review');
  }
  if (!(order.email && isValidEmail(order.email)) && !(order.phone && isValidPhone(order.phone))) {
    blockers.push('delivery_contact_missing');
  }
  return {
    version: 1,
    state: 'local_preview',
    ttn: order.ttn,
    preparedAt: order.novaPoshtaCreatedAt,
    amounts: { totalKopecks, prepaymentKopecks, codKopecks },
    blockers
  };
}

export function formatNewCheckboxDeliveryPreview(preview) {
  if (preview?.version !== 1 || preview.state !== 'local_preview' || !Array.isArray(preview.blockers)) return '';
  return [
    '🧾 <b>Checkbox Delivery: локальна підготовка для нової ТТН</b>',
    'У Checkbox нічого не надсилали: проєкт, чек і SMS не створювали.',
    ...preview.blockers.map(code => BLOCKER_TEXT.get(code)).filter(Boolean).map(line => `⚠️ ${line}`),
    ...(preview.blockers.length ? [] : ['Локальні дані пройшли перевірку. Касу, налаштування Checkbox і надсилання окремо не підтверджено.'])
  ].join('\n');
}
