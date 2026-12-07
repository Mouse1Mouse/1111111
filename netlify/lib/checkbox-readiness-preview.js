import { exactKopecks } from './exact-kopecks.js';

// Diagnostic only. It neither contacts Checkbox/Nova Poshta nor confirms
// payment, identity, an existing project, a fiscal receipt, or delivery.
export function checkboxReadinessPreviewEnabled(env = process.env) {
  return env?.MIVA_CHECKBOX_READINESS_PREVIEW === 'enabled';
}

// Telegram callback_data is limited to 64 bytes and the webhook splits on ':'.
export function checkboxReadinessCallback(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,48}$/.test(id)) return null;
  const callback = `cb_rd:${id}`;
  return Buffer.byteLength(callback, 'utf8') <= 64 ? callback : null;
}

export function formatCheckboxReadinessPreview(order) {
  const disclaimer = '⚠️ Це лише перевірка записів картки. Нова пошта, Checkbox та банк не перевірялися. Ця перевірка не створює чек; наявність і статус чека не перевірено. Оплату й фіскалізацію ця перевірка не підтверджує.';
  try {
    const snapshot = structuredClone(order);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('invalid_order');
    const waybill = typeof snapshot.ttn === 'string' && /^\d{14}$/.test(snapshot.ttn)
      ? '✅ У картці записано 14-значний номер ТТН (його стан не перевірено).'
      : '⚠️ У картці немає коректного 14-значного номера ТТН.';
    const total = exactKopecks(snapshot.totalAmount);
    const prepayment = exactKopecks(snapshot.prepaymentAmount);
    const cod = exactKopecks(snapshot.codAmount);
    let amounts = '⚠️ Суми картки неповні або некоректні; потрібна перевірка.';
    if (total !== null && total > 0 && prepayment !== null && cod !== null &&
        BigInt(prepayment) + BigInt(cod) === BigInt(total)) {
      amounts = '✅ Суми в картці арифметично узгоджені; факт оплати не перевірено.';
    } else if (total !== null && total > 0 && prepayment !== null && cod !== null) {
      amounts = '⚠️ Суми картки не узгоджені; потрібна перевірка.';
    }
    const prepaymentLine = prepayment === null
      ? '⚠️ Передоплата в картці не визначена.'
      : prepayment > 0
        ? '⚠️ Зазначено передоплату: перевірте її в банку й узгоджену схему чека.'
        : 'ℹ️ У картці зазначено нульову передоплату; це не доказ оплати.';
    const duplicateLine = snapshot.checkboxDelivery || snapshot.receiptNumber
      ? '⚠️ У картці є запис про Checkbox або номер чека. Перевірте наявний чек до будь-яких дій.'
      : '⚠️ Наявність проєкту чи чека в Checkbox не перевірено.';
    return ['🧾 <b>Локальна перевірка Checkbox</b>', '', waybill, amounts,
      prepaymentLine, duplicateLine,
      '⚠️ Касу, склад товарів, податки та актуальний стан ТТН окремо не підтверджено.',
      'ℹ️ Дані прочитані зі сховища; картку варто оновити перед діями.', '', disclaimer].join('\n');
  } catch {
    return ['🧾 <b>Локальна перевірка Checkbox</b>',
      '⚠️ Дані картки прочитати не вдалося. Потрібна ручна перевірка.', '', disclaimer].join('\n');
  }
}
