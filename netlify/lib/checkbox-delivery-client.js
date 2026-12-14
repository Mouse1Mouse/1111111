import { exactKopecks } from './exact-kopecks.js';
import { ORDER_STATUSES } from './order-core.js';
import { parseUniqueJson } from './parse-unique-json.js';
import { getCatalogProduct, matchOrderSummaryToCatalog } from './product-catalog.js';

// https://api.checkbox.ua/api/openapi.json — ETTNCreateReceiptSchema,
// BaseEttnResponse, CashRegisterDeviceModel. This is not a sell/receipt call.
const ORIGIN = 'https://api.checkbox.ua';
const TTN = /^\d{14}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const PHONE = /^\+?380\d{9}$/u;
const MAIL = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63}$/iu;
const LABEL = 'Експрес-накладна';
const MAX_REPLY_BYTES = 192 * 1024;
const DEFAULT_TIMEOUT_MS = 6500;

const result = kind => Object.freeze({ kind });
const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const matches = (value, regex) => typeof value === 'string' && regex.test(value);
const safeTaxCode = value => Number.isSafeInteger(value) && value >= 0;
const exactFields = (object, fields) => record(object) && Object.keys(object).every(key => fields.includes(key));
const safeEmail = value => typeof value === 'string' && value.length <= 160 && MAIL.test(value);
const knownItem = code => {
  const entry = typeof code === 'string' && getCatalogProduct(code);
  return entry && entry.size !== 'custom' ? entry : null;
};

function buildExplicitDelivery(order, channel, verifiedContact) {
  if (channel === 'none') return verifiedContact === undefined ? {} : null;
  if (channel === 'email') {
    if (!safeEmail(order.email) || order.email !== verifiedContact) return null;
    return { delivery: { emails: [order.email] } };
  }
  if (channel === 'sms') {
    if (!matches(order.phone, PHONE) || order.phone !== verifiedContact) return null;
    return { delivery: { phone: order.phone.replace(/^\+/u, '') } };
  }
  return null;
}

/**
 * Pure project preparation, for exact no-advance COD only. The caller must
 * enforce the new-waybill pilot, approval and durable one-attempt claim.
 * The explicitly verified contact is optional; there is no default recipient
 * sent by this adapter. This does not control the merchant's Checkbox settings.
 */
export function buildCheckboxDeliveryProjectBody({
  order, taxCode, deliveryChannel = 'none', verifiedDeliveryContact
} = {}) {
  if (!record(order) || order.source !== 'instagram' || order.status !== ORDER_STATUSES.AWAITING_NOVAPAY ||
      !matches(order.ttn, TTN) || !safeTaxCode(taxCode) || order.cancelledAt || order.closedAt ||
      order.receiptNumber || order.receiptCreatedAt || order.fiscalReceipt || order.checkboxDelivery ||
      order.novaPayReceivedAt || order.novaPaySettledAt || order.novaPayTransactionId) return null;
  const total = exactKopecks(order.totalAmount);
  const cod = exactKopecks(order.codAmount);
  if (total === null || total <= 0 || total !== cod || exactKopecks(order.prepaymentAmount) !== 0) return null;
  const delivery = buildExplicitDelivery(order, deliveryChannel, verifiedDeliveryContact);
  if (!delivery) return null;

  const catalog = matchOrderSummaryToCatalog(order.itemsSummary, total / 100);
  if (catalog.status !== 'matched' || !Array.isArray(catalog.items) || !catalog.items.length) return null;
  const goods = [];
  let composed = 0n;
  for (const item of catalog.items) {
    const entry = knownItem(item.sku);
    const price = exactKopecks(item.unitPrice);
    const qty = item.quantity;
    if (!entry || item.name !== entry.name || !Number.isInteger(qty) || qty < 1 || qty > 99 ||
        price === null || price <= 0 || price !== exactKopecks(entry.price)) return null;
    composed += BigInt(qty) * BigInt(price);
    goods.push({ good: { code: entry.sku, name: entry.name, price, tax: [taxCode] }, quantity: qty * 1000, is_return: false });
  }
  if (composed !== BigInt(total)) return null;

  return {
    provider: 'novapost',
    receipt_body: { goods, payments: [{ value: cod, ettn: order.ttn, type: 'ETTN', label: LABEL }], ...delivery }
  };
}

function validatedBody(body) {
  if (!exactFields(body, ['provider', 'receipt_body']) || body.provider !== 'novapost' ||
      !exactFields(body.receipt_body, ['payments', 'goods', 'delivery'])) return null;
  const { payments, goods, delivery } = body.receipt_body;
  if (!Array.isArray(payments) || payments.length !== 1 || !Array.isArray(goods) || goods.length < 1 || goods.length > 10) return null;
  const [payment] = payments;
  if (!exactFields(payment, ['value', 'ettn', 'type', 'label']) || payment.type !== 'ETTN' || payment.label !== LABEL ||
      !Number.isSafeInteger(payment.value) || payment.value <= 0 || !matches(payment.ettn, TTN)) return null;

  let total = 0n, taxCode;
  const safeGoods = [];
  for (const item of goods) {
    if (!exactFields(item, ['good', 'quantity', 'is_return']) || item.is_return !== false ||
        !Number.isInteger(item.quantity) || item.quantity < 1000 || item.quantity > 99000 || item.quantity % 1000 ||
        !exactFields(item.good, ['code', 'name', 'price', 'tax'])) return null;
    const { code, name, price, tax } = item.good;
    const entry = knownItem(code);
    if (!entry || entry.name !== name || !Number.isSafeInteger(price) || price <= 0 || price !== exactKopecks(entry.price) ||
        !Array.isArray(tax) || tax.length !== 1 || !safeTaxCode(tax[0]) || (taxCode !== undefined && taxCode !== tax[0])) return null;
    taxCode = tax[0];
    total += BigInt(price) * BigInt(item.quantity / 1000);
    safeGoods.push({ good: { code, name, price, tax: [taxCode] }, quantity: item.quantity, is_return: false });
  }
  if (total !== BigInt(payment.value)) return null;

  let safeDelivery = {};
  if (delivery !== undefined) {
    if (!exactFields(delivery, ['emails', 'phone']) || Object.keys(delivery).length !== 1) return null;
    if (Array.isArray(delivery.emails) && delivery.emails.length === 1 && safeEmail(delivery.emails[0])) {
      safeDelivery = { delivery: { emails: [delivery.emails[0]] } };
    } else if (matches(delivery.phone, /^380\d{9}$/u)) {
      safeDelivery = { delivery: { phone: delivery.phone } };
    } else return null;
  }
  return {
    provider: 'novapost',
    receipt_body: {
      goods: safeGoods,
      payments: [{ value: payment.value, ettn: payment.ettn, type: 'ETTN', label: LABEL }],
      ...safeDelivery
    }
  };
}

async function boundedResponseJson(response) {
  if (!response || response.status !== 200 || response.redirected ||
      !response.headers?.get('content-type')?.toLowerCase().startsWith('application/json')) {
    try { await response?.body?.cancel(); } catch {}
    return null;
  }
  const limit = Number(response.headers.get('content-length'));
  if (!response.body?.getReader || limit > MAX_REPLY_BYTES) {
    try { await response.body?.cancel(); } catch {}
    return null;
  }
  const reader = response.body.getReader();
  const decode = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !Number.isSafeInteger(value.byteLength) || value.byteLength <= 0) throw new Error();
      size += value.byteLength;
      if (size > MAX_REPLY_BYTES) throw new Error();
      text += decode.decode(value, { stream: true });
    }
    return parseUniqueJson(text + decode.decode());
  } catch {
    try { void reader.cancel().catch(() => {}); } catch {}
    return null;
  } finally { reader.releaseLock(); }
}

/**
 * Performs an explicitly authorized attempt exactly once; caller owns a
 * durable TTN claim. Registers must be verified before sending, not merely
 * compared after the POST. Unknown outcomes are never retried here.
 */
export async function createCheckboxDeliveryProject({
  body, config, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, beforeCreate = () => true
} = {}) {
  if (!record(config) || !matches(config.cashierPin, /^\d{4,12}$/u) ||
      !matches(config.licenseKey, /^[A-Za-z0-9_.=+:/-]{8,180}$/u) ||
      !matches(config.cashRegisterId, UUID) ||
      typeof fetchImpl !== 'function' || typeof beforeCreate !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 12000) {
    return result('not_configured');
  }
  let payload;
  try { payload = validatedBody(body); } catch {}
  if (!payload) return result('invalid_project');
  const registerId = config.cashRegisterId.toLowerCase();
  const [{ ettn, value }] = payload.receipt_body.payments;
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'X-Client-Name': 'MIVA Telegram Delivery',
    'X-Client-Version': '1.0.0',
    'X-License-Key': config.licenseKey
  };
  const controller = new AbortController();
  let timerId, phase = 'register_unverified';
  const elapsed = new Promise((_, reject) => {
    timerId = setTimeout(() => { controller.abort(); reject(new Error('Checkbox deadline')); }, timeoutMs);
  });
  const request = async (path, method, data, token) => {
    if (controller.signal.aborted) return null;
    const pending = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return null;
      const response = await fetchImpl(`${ORIGIN}${path}`, {
        method, headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        redirect: 'error', signal: controller.signal,
        ...(data === undefined ? {} : { body: JSON.stringify(data) })
      });
      if (controller.signal.aborted) {
        try { void response?.body?.cancel().catch(() => {}); } catch {}
        return null;
      }
      return boundedResponseJson(response);
    });
    return Promise.race([pending, elapsed]);
  };
  try {
    const register = await request('/api/v1/cash-registers/info', 'GET');
    if (!record(register) || !matches(register.id, UUID) || register.id.toLowerCase() !== registerId ||
        register.is_test !== false) return result(phase);

    phase = 'auth_failed';
    const signedIn = await request('/api/v1/cashier/signinPinCode', 'POST', { pin_code: config.cashierPin });
    const token = signedIn?.access_token;
    if (!matches(token, /^[A-Za-z0-9_.-]{16,8192}$/u)) return result(phase);

    phase = 'not_sent';
    if (beforeCreate() !== true || controller.signal.aborted) return result(phase);
    phase = 'outcome_unknown';
    const created = await request('/api/v1/ettn', 'POST', payload, token);
    if (!record(created) || !matches(created.id, UUID) || created.ettnNumber !== ettn || created.totalSum !== value ||
        !matches(created.cashRegister?.id, UUID) || created.cashRegister.id.toLowerCase() !== registerId ||
        !matches(created.status, /^created$/iu) || (created.provider != null && created.provider !== 'novapost') ||
        (created.rawError != null && created.rawError !== '')) return result(phase);
    return Object.freeze({ kind: 'created', projectId: created.id.toLowerCase(), ttn: ettn });
  } catch {
    return result(phase);
  } finally {
    clearTimeout(timerId);
    controller.abort();
  }
}
