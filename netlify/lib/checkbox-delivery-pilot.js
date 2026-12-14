import { randomUUID } from 'node:crypto';
import { buildNewCheckboxDeliveryPreview } from './checkbox-delivery-preview.js';
import { buildCheckboxDeliveryProjectBody, createCheckboxDeliveryProject } from './checkbox-delivery-client.js';
import { createCheckboxDeliveryAttemptStore } from './checkbox-delivery-attempt.js';
import { holdsLinkedCheckboxReceipt } from './checkbox-delivery-linked.js';

const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
const TTN = /^\d{14}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const PILOT_WINDOW_MS = 60 * 60 * 1000;
const outcome = kind => Object.freeze({ kind });

function canonicalTime(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 && new Date(ms).toISOString() === value ? ms : null;
}

function pilotStart(id, env, now) {
  if (typeof id !== 'string' || !ORDER_ID.test(id)) return null;
  const [pilotId, opened, extra] = String(env.MIVA_CHECKBOX_DELIVERY_PILOT ?? '').split('@');
  const start = canonicalTime(opened);
  return pilotId === id && extra === undefined && start !== null && now >= start &&
    now - start < PILOT_WINDOW_MS ? opened : null;
}

function configuration(env) {
  const cashierPin = env.CHECKBOX_CASHIER_PIN?.trim();
  const licenseKey = env.CHECKBOX_LICENSE_KEY?.trim();
  const cashRegisterId = env.MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID?.trim();
  const tax = env.MIVA_CHECKBOX_DELIVERY_TAX_CODE?.trim();
  // The one-card pilot sends no customer contact. Actual SMS/email is a
  // separate opt-in after the fiscal flow is proven with that one project.
  if (!cashierPin || !licenseKey || !UUID.test(cashRegisterId ?? '') || !/^\d{1,2}$/u.test(tax ?? '')) return null;
  return { taxCode: Number(tax), config: { cashierPin, licenseKey, cashRegisterId } };
}

export function holdsManualCheckboxReceipt(order) {
  if (holdsLinkedCheckboxReceipt(order)) return true;
  const marker = order?.checkboxDeliveryIntent;
  return Boolean(marker?.version === 1 && marker.state === 'pilot_hold' &&
    marker.orderId === order.id && typeof marker.ttn === 'string' && TTN.test(marker.ttn) && marker.ttn === order.ttn &&
    canonicalTime(marker.preparedAt) !== null && marker.preparedAt === order.novaPoshtaCreatedAt &&
    canonicalTime(marker.pilotOpenedAt) !== null && marker.preparedAt >= marker.pilotOpenedAt);
}

/**
 * Prepare only for the selected, newly returned TTN before its first save.
 * The marker is persisted together with that TTN before any provider request,
 * so a later ambiguity can never prompt a second fiscalization via the bot.
 */
export function planCheckboxDeliveryPilot({ previousOrder, order, shipment, waybill, operatorAuthorized = false } = {},
  { env = process.env, now = Date.now() } = {}) {
  if (operatorAuthorized !== true) return outcome('not_selected');
  const pilotOpenedAt = pilotStart(order?.id, env, now);
  if (!pilotOpenedAt) return outcome('not_selected');
  const preview = buildNewCheckboxDeliveryPreview({ previousOrder, order, shipment, waybill });
  if (!preview || preview.preparedAt < pilotOpenedAt || canonicalTime(preview.preparedAt) > now) return outcome('not_eligible');
  if (preview.amounts.prepaymentKopecks !== 0) return outcome('mixed_payment_blocked');
  if (preview.blockers.some(code => code !== 'delivery_contact_missing')) return outcome('not_eligible');
  const selected = configuration(env);
  if (!selected) return outcome('not_configured');
  try {
    const body = buildCheckboxDeliveryProjectBody({ order, taxCode: selected.taxCode, deliveryChannel: 'none' });
    if (!body) return outcome('not_eligible');
    const intent = { version: 1, state: 'pilot_hold', orderId: order.id, ttn: order.ttn,
      pilotOpenedAt, preparedAt: preview.preparedAt };
    return { kind: 'prepared', intent, body };
  } catch {
    return outcome('not_eligible');
  }
}

/**
 * Caller has already saved the carrier waybill and the hold marker. No code
 * path retries, manually fiscalizes, or guesses an ETTN ID from a TTN.
 */
export async function registerPreparedCheckboxDelivery({ plan, readOrder, lambdaEvent },
  { env = process.env, now = Date.now, store, sendProject = createCheckboxDeliveryProject } = {}) {
  if (plan?.kind !== 'prepared' || typeof readOrder !== 'function') return outcome('not_selected');
  const { intent, body } = plan;
  const active = () => pilotStart(intent.orderId, env, now()) === intent.pilotOpenedAt;
  const selected = configuration(env);
  if (!active() || !selected) return outcome('not_configured');
  let order;
  try { order = await readOrder(intent.orderId); } catch { return outcome('order_unverified'); }
  if (!holdsManualCheckboxReceipt(order) || order.ttn !== intent.ttn ||
      order.checkboxDeliveryIntent.pilotOpenedAt !== intent.pilotOpenedAt || order.receiptNumber ||
      order.receiptCreatedAt || order.fiscalReceipt || order.checkboxDelivery || order.cancelledAt || order.closedAt ||
      order.novaPayReceivedAt || !active()) return outcome('order_unverified');
  try {
    const currentBody = buildCheckboxDeliveryProjectBody({ order, taxCode: selected.taxCode, deliveryChannel: 'none' });
    if (!currentBody || JSON.stringify(currentBody) !== JSON.stringify(body)) return outcome('order_unverified');
  } catch { return outcome('order_unverified'); }

  const journal = store ?? createCheckboxDeliveryAttemptStore({ lambdaEvent });
  const attempt = { ttn: intent.ttn, orderId: intent.orderId, attemptId: randomUUID(), startedAt: new Date(now()).toISOString() };
  let claim;
  try { claim = await journal.claim(attempt); } catch { return outcome('claim_unverified'); }
  if (claim?.kind === 'already_claimed') return outcome('already_claimed');
  if (claim?.kind !== 'claimed' || typeof claim.etag !== 'string' || !claim.etag || !active()) return outcome('claim_unverified');
  let receipt;
  try { receipt = await sendProject({ body, config: selected.config, beforeCreate: active }); }
  catch { return outcome('outcome_unknown'); }
  if (['not_configured', 'invalid_project', 'register_unverified', 'auth_failed', 'not_sent'].includes(receipt?.kind)) return outcome(receipt.kind);
  if (receipt?.kind !== 'created' || receipt.ttn !== attempt.ttn ||
      typeof receipt.projectId !== 'string' || !UUID.test(receipt.projectId)) return outcome('outcome_unknown');
  try {
    const result = await journal.confirmCreated({
      ttn: attempt.ttn, orderId: attempt.orderId, attemptId: attempt.attemptId, etag: claim.etag,
      projectId: receipt.projectId, createdAt: new Date(now()).toISOString()
    });
    return outcome(result?.kind === 'created' ? 'created' : 'outcome_unknown');
  } catch { return outcome('outcome_unknown'); }
}

const NOTES = new Map([
  ['not_eligible', 'Дані нової ТТН не пройшли перевірку: проєкт у Checkbox не запитували.'],
  ['mixed_payment_blocked', 'Є передоплата. Пілот без підтвердженої схеми зв’язку для передоплати + післяплати не запускається.'],
  ['not_configured', 'Пілот Checkbox не налаштовано або його час минув. Проєкт не запитували.'],
  ['order_unverified', 'Збережену картку не вдалося звірити. Проєкт не запитували.'],
  ['claim_unverified', 'Не підтверджено захист від дубля. Проєкт не запитували. Спочатку перевірте цю ТТН у Checkbox.'],
  ['already_claimed', 'Для цієї ТТН уже є спроба. Повторно нічого не надсилали. Перевірте цю ТТН у Checkbox.'],
  ['auth_failed', 'Checkbox не підтвердив вхід касира. Проєкт не запитували.'],
  ['not_sent', 'Дозвіл на цей пілот закінчився до відправки. Проєкт не запитували.'],
  ['register_unverified', 'Не вдалося підтвердити вибрану робочу касу Checkbox. Проєкт не запитували.'],
  ['invalid_project', 'Дані проєкту не пройшли перевірку. Проєкт не запитували.'],
  ['outcome_unknown', 'Невідомо, чи Checkbox створив проєкт. ТТН уже збережено. Не повторюйте запит і не пробивайте чек вручну до перевірки в «Доставка».'],
  ['created', 'Проєкт для цієї ТТН створено в Checkbox Delivery. Фінальний чек ще не підтверджено. SMS/email у цьому пілоті не запитували.']
]);

export function checkboxDeliveryPilotNotice(result) {
  const note = NOTES.get(result?.kind);
  return note ? `🧾 <b>Checkbox Delivery:</b> ${note}` : '';
}
