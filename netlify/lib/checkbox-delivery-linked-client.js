import { exactKopecks } from './exact-kopecks.js';
import { ORDER_STATUSES } from './order-core.js';
import { parseUniqueJson } from './parse-unique-json.js';
import { getCatalogProduct, matchOrderSummaryToCatalog, INDIVIDUAL_SET, quotedIndividualSet } from './product-catalog.js';

// https://api.checkbox.ua/api/openapi.json and Checkbox's Nova Post example:
// https://wiki.checkbox.ua/uk/api/np_eng#linking-a-waybill-ttn-to-a-cash-on-delivery-receipt
const ORIGIN = 'https://api.checkbox.ua';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const FISCAL_NUMBER = /^\d{10}$/u;
const TTN = /^\d{14}$/u;
const PHONE = /^\+?380\d{9}$/u;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/iu;
const OPAQUE = /^[a-z0-9][a-z0-9_.:-]{0,255}$/iu;
const IBAN_LABEL = 'З поточного рахунку';
const ETTN_LABEL = 'Експрес-накладна';
export const ETTN_AMOUNT_MISMATCH_MESSAGE = 'Сума накладної відрізняється від суми чека.';
const MAX_REPLY_BYTES = 192 * 1024;
const DEFAULT_TIMEOUT_MS = 8500;
const PENDING_READ_PAUSES_MS = [300, 800];
const ACTIVE_SHIFT_QUERY = '?statuses=CREATED&statuses=OPENING&statuses=OPENED&statuses=CLOSING&limit=1';
const OPEN_SHIFT_PAUSES_MS = [300, 800];
const RECOVERY_PAGE_SIZE = 100;
const RECOVERY_PROJECT_STATUSES = new Set(['CREATED', 'CANCELLED', 'RECEIPT_ERROR', 'DONE', 'DONE_WITHOUT_SMS', 'RETURNED']);
const RECOVERY_RECEIPT_STATUSES = new Set(['CREATED', 'DONE', 'ERROR', 'CANCELLATION', 'CANCELLED']);
const RECOVERY_RECEIPT_TYPES = new Set(['SELL', 'RETURN', 'SERVICE_IN', 'SERVICE_OUT', 'SERVICE_CURRENCY',
  'CURRENCY_EXCHANGE', 'PAWNSHOP', 'CASH_WITHDRAWAL']);
const KYIV_FISCAL_TIME = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const matches = (value, re) => typeof value === 'string' && re.test(value);
const uuid = value => matches(value, UUID) ? value.toLowerCase() : null;
const validEmail = value => matches(value, EMAIL) && value.length <= 160;
const cents = value => Number.isSafeInteger(value) && value > 0 && value < 100_000_000_000;
const validTax = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const safe = (kind, fields) => Object.freeze({ kind, ...fields });
const only = (object, keys) => record(object) && Object.keys(object).every(key => keys.includes(key));

// Match known provider wording, but never put arbitrary upstream text in a log.
function projectErrorMessages(data) {
  const errors = Array.isArray(data?.errors) ? data.errors.slice(0, 5) : [];
  return [data?.message, data?.detail, ...errors.flatMap(error => [error, error?.message, error?.detail, error?.msg])]
    .filter(value => typeof value === 'string' && value.length <= 512);
}

function reportedAmountMismatch(messages) {
  return messages.some(value => /сума\s+накладної\s+відрізняється\s+від\s+суми\s+чек[ау]/iu.test(value));
}

// The carrier's explicit throttle is retryable; generic or amount-related 400s are not.
function markedCarrierThrottle(messages) {
  return messages.some(value =>
    /(?:\bnov[ao][ -]?(?:post|poshta)\b|нов(?:а|ої|ою) пошт(?:а|и|ою))/iu.test(value) &&
    /(?:\btoo many requests\b|\brate limit(?: exceeded| reached)\b|перевищено ліміт (?:запитів|кількості запитів)|забагато запитів)/iu.test(value));
}

function retryAfterMs(value, now) {
  if (!value) return 0;
  if (/^\d{1,9}$/u.test(value)) return Number(value) * 1000;
  if (!/^[A-Z][a-z]{2}, /u.test(value)) return Infinity;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now()) : Infinity;
}

function copyDelivery(delivery) {
  if (!only(delivery, ['emails', 'phone']) || Object.keys(delivery).length !== 1) return null;
  if (Array.isArray(delivery.emails) && delivery.emails.length === 1 && validEmail(delivery.emails[0])) {
    return { emails: [delivery.emails[0]] };
  }
  return matches(delivery.phone, /^380\d{9}$/u) ? { phone: delivery.phone } : null;
}

function explicitDelivery(order, channel, verifiedContact) {
  if (channel === 'none') return verifiedContact === undefined ? undefined : null;
  if (channel === 'email' && validEmail(order.email) && verifiedContact === order.email) return { emails: [order.email] };
  if (channel === 'sms' && matches(order.phone, PHONE) && verifiedContact === order.phone) return { phone: order.phone.replace(/^\+/u, '') };
  return null;
}

function copyGoods(goods, taxCode, totalKopecks) {
  if (!Array.isArray(goods) || !goods.length || goods.length > 10) return null;
  const copied = [];
  let total = 0n;
  for (const item of goods) {
    if (!only(item, ['good', 'quantity', 'is_return']) || item.is_return !== false ||
        !Number.isInteger(item.quantity) || item.quantity < 1000 || item.quantity > 99000 || item.quantity % 1000 ||
        !only(item.good, ['code', 'name', 'price', 'tax'])) return null;
    const { code, name, price, tax } = item.good;
    const bundle = code === INDIVIDUAL_SET.sku;
    if (bundle && (goods.length !== 1 || item.quantity !== 1000 || price <= 100)) return null;
    const known = bundle ? INDIVIDUAL_SET : typeof code === 'string' ? getCatalogProduct(code) : null;
    if (!known || known.size === 'custom' || name !== known.name || !cents(price) ||
        price !== (bundle ? totalKopecks : exactKopecks(known.price)) ||
        !Array.isArray(tax) || tax.length !== 1 || tax[0] !== taxCode) return null;
    total += BigInt(price) * BigInt(item.quantity / 1000);
    copied.push({ good: { code, name, price, tax: [taxCode] }, quantity: item.quantity, is_return: false });
  }
  return total === BigInt(totalKopecks) ? copied : null;
}

/** Pure construction; caller must freshly verify the IBAN advance before a fiscal action. */
export function buildCheckboxLinkedDeliveryPlan({
  order, receiptId, senderPhone, taxCode, deliveryChannel = 'none', verifiedDeliveryContact, fiscalItems
} = {}) {
  const id = uuid(receiptId);
  if (!id || !matches(senderPhone, PHONE) || !validTax(taxCode) || !record(order) ||
      order.source !== 'instagram' || order.status !== ORDER_STATUSES.AWAITING_NOVAPAY ||
      order.prepaymentSource !== 'monobank_iban' || !timestamp(order.prepaymentReceivedAt) ||
      !matches(order.ttn, TTN) || order.cancelledAt || order.closedAt || order.receiptNumber ||
      order.receiptCreatedAt || order.fiscalReceipt || order.checkboxDelivery ||
      order.novaPayReceivedAt || order.novaPaySettledAt || order.novaPayTransactionId) return null;

  const [totalKopecks, prepaymentKopecks, codKopecks] = [order.totalAmount, order.prepaymentAmount, order.codAmount].map(exactKopecks);
  if (![totalKopecks, prepaymentKopecks, codKopecks].every(cents) || totalKopecks - prepaymentKopecks !== codKopecks) return null;
  const delivery = explicitDelivery(order, deliveryChannel, verifiedDeliveryContact);
  if (delivery === null) return null;

  const catalog = fiscalItems === undefined ? matchOrderSummaryToCatalog(order.itemsSummary, totalKopecks / 100)
    : { status: 'matched', items: fiscalItems };
  if (catalog.status !== 'matched' || !Array.isArray(catalog.items)) return null;
  if (catalog.items.some(item => !record(item))) return null;
  if (catalog.items.some(item => item.sku === INDIVIDUAL_SET.sku) &&
      (!fiscalItems || !quotedIndividualSet(order.itemsSummary, order.totalAmount))) return null;
  const goods = copyGoods(catalog.items.map(item => ({
    good: { code: item.sku, name: item.name, price: exactKopecks(item.unitPrice), tax: [taxCode] },
    quantity: item.quantity * 1000, is_return: false
  })), taxCode, totalKopecks);
  if (!goods) return null;

  return {
    receiptId: id, ttn: order.ttn, totalKopecks, prepaymentKopecks, codKopecks, taxCode,
    senderPhone: senderPhone.replace(/^\+/u, ''),
    advanceBody: {
      id, ettn: order.ttn, goods, payments: [{ type: 'CASHLESS', value: prepaymentKopecks, label: IBAN_LABEL }],
      ...(delivery ? { delivery } : {})
    },
    ...(delivery ? { delivery } : {})
  };
}

function copyPlan(plan) {
  if (!record(plan) || !uuid(plan.receiptId) || !matches(plan.ttn, TTN) || !matches(plan.senderPhone, /^380\d{9}$/u) ||
      !validTax(plan.taxCode) || ![plan.totalKopecks, plan.prepaymentKopecks, plan.codKopecks].every(cents) ||
      plan.totalKopecks - plan.prepaymentKopecks !== plan.codKopecks ||
      !only(plan.advanceBody, ['id', 'ettn', 'goods', 'payments', 'delivery']) ||
      uuid(plan.advanceBody.id) !== uuid(plan.receiptId) || plan.advanceBody.ettn !== plan.ttn ||
      !Array.isArray(plan.advanceBody.payments) || plan.advanceBody.payments.length !== 1) return null;
  const [payment] = plan.advanceBody.payments;
  if (!only(payment, ['type', 'value', 'label']) || payment.type !== 'CASHLESS' ||
      payment.value !== plan.prepaymentKopecks || payment.label !== IBAN_LABEL) return null;
  const goods = copyGoods(plan.advanceBody.goods, plan.taxCode, plan.totalKopecks);
  if (!goods) return null;
  const delivery = plan.delivery === undefined ? undefined : copyDelivery(plan.delivery);
  const advanceDelivery = plan.advanceBody.delivery === undefined ? undefined : copyDelivery(plan.advanceBody.delivery);
  if (delivery === null || advanceDelivery === null || JSON.stringify(delivery) !== JSON.stringify(advanceDelivery)) return null;
  const receiptId = uuid(plan.receiptId);
  return {
    receiptId, ttn: plan.ttn, totalKopecks: plan.totalKopecks, prepaymentKopecks: plan.prepaymentKopecks,
    codKopecks: plan.codKopecks, taxCode: plan.taxCode, senderPhone: plan.senderPhone, delivery,
    advanceBody: {
      id: receiptId, ettn: plan.ttn, goods,
      payments: [{ type: 'CASHLESS', value: plan.prepaymentKopecks, label: IBAN_LABEL }],
      ...(delivery ? { delivery } : {})
    }
  };
}

async function readJson(response, { problem = false } = {}) {
  const contentType = response?.headers?.get('content-type') || '';
  if (!response?.body?.getReader || !(/^application\/json(?:\s*;|$)/iu.test(contentType) ||
      (problem && /^application\/problem\+json(?:\s*;|$)/iu.test(contentType))) ||
      Number(response.headers.get('content-length')) > MAX_REPLY_BYTES) {
    try { void response?.body?.cancel().catch(() => {}); } catch {}
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) return null;
      size += value.byteLength;
      if (size > MAX_REPLY_BYTES) return null;
      text += decoder.decode(value, { stream: true });
    }
    return parseUniqueJson(text + decoder.decode());
  } catch { return null; }
  finally {
    try { void reader.cancel().catch(() => {}); } catch {}
    reader.releaseLock();
  }
}

function validConfig(config) {
  return record(config) && (uuid(config.cashRegisterId) || matches(config.cashRegisterFiscalNumber, FISCAL_NUMBER)) &&
    (config.cashRegisterId == null || uuid(config.cashRegisterId)) &&
    (config.cashRegisterFiscalNumber == null || matches(config.cashRegisterFiscalNumber, FISCAL_NUMBER)) &&
    matches(config.cashierPin, /^\d{4,12}$/u) &&
    matches(config.licenseKey, /^[A-Za-z0-9_.=+:/-]{8,180}$/u);
}

function abortablePause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Checkbox deadline'));
      return;
    }
    const cleanup = () => signal.removeEventListener('abort', abort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); cleanup(); reject(new Error('Checkbox deadline')); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function receiptProof(value, plan, registerId, shiftId) {
  const identity = { receiptId: plan.receiptId };
  if (uuid(value?.id) !== plan.receiptId) return safe('outcome_unknown', identity);
  const top = value.cash_register_id, nested = value.shift?.cash_register?.id;
  if ((top != null && uuid(top) !== registerId) || (nested != null && uuid(nested) !== registerId) ||
      (top == null && nested == null) || (shiftId && uuid(value.shift_id ?? value.shift?.id) !== shiftId) ||
      value.is_test === true || value.type !== 'SELL' || value.total_sum !== plan.prepaymentKopecks ||
      value.total_payment !== plan.prepaymentKopecks || value.total_rest !== 0 ||
      !Array.isArray(value.payments) || value.payments.length !== 1 ||
      value.payments[0]?.type !== 'CASHLESS' || value.payments[0]?.value !== plan.prepaymentKopecks) {
    return safe('outcome_unknown', identity);
  }
  if (value.status === 'CREATED') return safe('advance_pending', identity);
  const relationId = value.pre_payment_relation_id, fiscalCode = value.fiscal_code;
  if (value.status !== 'DONE' || value.is_created_offline === true ||
      !matches(relationId, OPAQUE) || !matches(fiscalCode, OPAQUE) ||
      !timestamp(value.fiscal_date)) return safe('outcome_unknown', identity);
  return safe('advance_confirmed', { receiptId: plan.receiptId, relationId, fiscalCode });
}

function chainProblem(value, plan, proof) {
  if (!record(value) || !record(value.receipt_chain)) return 'chain_response_unverified';
  const chain = value?.receipt_chain;
  const before = chain?.pre_payment_receipts;
  const returns = chain?.returned_receipts;
  const mapping = chain?.returned_receipts_mapping;
  if (value.relation_id !== proof.relationId) return 'chain_relation_mismatch';
  if (value.pre_payment_status !== 'PARTIAL_PAID' || value.is_debt_receipt === true) return 'chain_status_unverified';
  if (value.paid_sum !== plan.prepaymentKopecks || value.total_sum !== plan.totalKopecks ||
      value.left_to_pay !== plan.codKopecks || (value.paid_by_cash_sum != null && value.paid_by_cash_sum !== 0)) {
    return 'chain_amount_mismatch';
  }
  if ((value.receipt_chain_count != null && value.receipt_chain_count !== 1) ||
      !Array.isArray(before) || before.length !== 1 || uuid(before[0]) !== plan.receiptId) return 'chain_advance_mismatch';
  if (chain.after_payment_receipt != null || (returns != null && (!Array.isArray(returns) || returns.length !== 0)) ||
      (mapping != null && (!record(mapping) || Object.keys(mapping).length !== 0))) return 'chain_not_open';
  return null;
}

function emptyActiveShifts(value) {
  return value?.meta?.limit === 1 && value.meta.offset === 0 &&
    Array.isArray(value.results) && value.results.length === 0;
}

function onlineRegister(value) {
  return value?.offline_mode === false && value.stay_offline !== true;
}

function openingContext(value, id, register) {
  return uuid(value?.id) === id && uuid(value.cash_register?.id) === uuid(register.id) &&
    value.cash_register.fiscal_number === register.fiscal_number && value.cash_register.active === true;
}

function approvedShiftTime(value, acceptOpenedAt) {
  // Require date, seconds and an explicit timezone. Never interpret local time.
  if (!matches(value, /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/u)) return false;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10) &&
    timestamp(value) && acceptOpenedAt(value) === true;
}

function currentFiscalDayStart(since, now) {
  if (!approvedShiftTime(since, () => true)) return null;
  let observed;
  try { observed = typeof now === 'function' ? now() : now; } catch { return null; }
  const start = Date.parse(since);
  if (!Number.isFinite(observed) || observed < start || observed - start > 25 * 60 * 60 * 1000 || start % 1000 !== 0) return null;
  const parts = time => Object.fromEntries(KYIV_FISCAL_TIME.formatToParts(time).map(({ type, value }) => [type, value]));
  const a = parts(start), b = parts(observed);
  if (a.hour !== '00' || a.minute !== '00' || a.second !== '00' ||
      ['year', 'month', 'day'].some(key => a[key] !== b[key])) return null;
  return new Date(start).toISOString();
}

function checkRecoveryProjects(values, plan, relationId) {
  if (!Array.isArray(values) || values.length >= RECOVERY_PAGE_SIZE) return 'project_list_unverified';
  const ids = new Set();
  for (const value of values) {
    const id = uuid(value?.id);
    if (!id || ids.has(id) || !matches(value.ettnNumber, TTN) || !uuid(value.cashRegister?.id) ||
        (value.provider !== undefined && value.provider !== 'novapost') || !timestamp(value.dateCreated) ||
        typeof value.status !== 'string' || !RECOVERY_PROJECT_STATUSES.has(value.status.toUpperCase())) {
      return 'project_list_unverified';
    }
    ids.add(id);
    // Even a project for this TTN on another register is a conflict.
    if (value.ettnNumber === plan.ttn || (relationId &&
      (value.receiptRelationId === relationId || value.receiptBody?.relationId === relationId))) {
      return 'possible_existing_project';
    }
  }
  return null;
}

function checkRecoveryReceipts(value, plan, registerId, excludeId) {
  const results = value?.results;
  if (value?.meta?.limit !== RECOVERY_PAGE_SIZE || value.meta.offset !== 0 || !Array.isArray(results) ||
      results.length >= RECOVERY_PAGE_SIZE || (value.meta.total_items !== undefined && value.meta.total_items !== results.length)) {
    return 'receipt_list_unverified';
  }
  const ids = new Set();
  for (const row of results) {
    const id = uuid(row?.id);
    const registerSignals = [row?.cash_register_id, row?.cash_register?.id, row?.shift?.cash_register?.id].filter(signal => signal != null);
    if (!id || ids.has(id) || !registerSignals.length || registerSignals.some(signal => uuid(signal) !== registerId) ||
        row.is_test === true || !RECOVERY_RECEIPT_TYPES.has(row.type) || !RECOVERY_RECEIPT_STATUSES.has(row.status) ||
        !Number.isSafeInteger(row.total_sum) || !Number.isSafeInteger(row.total_payment) || !Array.isArray(row.payments) ||
        row.payments.some(payment => typeof payment?.type !== 'string' || !payment.type || !Number.isSafeInteger(payment.value))) {
      return 'receipt_list_unverified';
    }
    ids.add(id);
    if (id === excludeId) continue;
    if (id === plan.receiptId || (row.type === 'SELL' && (row.total_sum === plan.prepaymentKopecks ||
        row.total_payment === plan.prepaymentKopecks || row.payments.some(payment => payment.value === plan.prepaymentKopecks)))) {
      return 'possible_existing_receipt';
    }
  }
  return null;
}

function openingProof(value, id, register, taxCode, acceptOpenedAt) {
  if (!openingContext(value, id, register)) return 'shift_open_unverified';
  if (value.status === 'CLOSED') return 'shift_open_failed';
  if ((value.status === 'CREATED' || value.status === 'OPENING') && value.closed_at == null && value.opened_at == null) {
    return 'shift_open_pending';
  }
  if (value.status !== 'OPENED' || value.closed_at != null || !approvedShiftTime(value.opened_at, acceptOpenedAt)) {
    return 'shift_open_unverified';
  }
  return Array.isArray(value.taxes) && value.taxes.filter(tax => tax?.code === taxCode).length === 1
    ? 'register_ready' : 'tax_unverified';
}

async function run({
  plan: input, config, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
  beforeCreate = () => true, advanceProof, waitForPending = false, autoOpen, acceptShiftOpenedAt, onDiagnostic,
  since, excludeReceiptId, now = Date.now
} = {}, step) {
  let plan, projectSentKopecks, chainLeftKopecks, returnedProjectKopecks;
  const diagnostic = (stage, reason, status) => {
    if (typeof onDiagnostic !== 'function') return;
    const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
    try { void Promise.resolve(onDiagnostic(Object.freeze({ stage, reason,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(step === 'project' && plan && /^(?:project_chain|project_post)$/u.test(stage) ? {
        ttnLast4: plan.ttn.slice(-4), orderKopecks: plan.totalKopecks, advanceKopecks: plan.prepaymentKopecks,
        expectedCodKopecks: plan.codKopecks,
        ...(chainLeftKopecks === undefined ? {} : { chainLeftKopecks }),
        ...(projectSentKopecks === undefined ? {} : { projectSentKopecks }),
        ...(returnedProjectKopecks === undefined ? {} : { returnedProjectKopecks })
      } : {}),
      ...(reason === 'provider_waybill_amount_mismatch' ? { providerMessage: ETTN_AMOUNT_MISMATCH_MESSAGE } : {})
    }))).catch(() => {}); }
    catch { /* Diagnostics cannot affect the fiscal request. */ }
  };
  if (!validConfig(config) || typeof fetchImpl !== 'function' || typeof beforeCreate !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 12000) {
    if (step === 'project') diagnostic('project_setup', 'configuration_unverified');
    return safe('not_configured');
  }
  if (step === 'preflight') {
    if (!validTax(config.taxCode)) return safe('tax_unverified');
    if (autoOpen != null && (!uuid(autoOpen.shiftId) || typeof autoOpen.beforeOpen !== 'function' ||
        typeof autoOpen.acceptOpenedAt !== 'function' || (autoOpen.acceptExistingOpenedAt !== undefined &&
          typeof autoOpen.acceptExistingOpenedAt !== 'function'))) return safe('shift_open_not_sent');
  } else {
    try { plan = copyPlan(input); } catch {}
    if (!plan) {
      if (step === 'project') diagnostic('project_setup', 'plan_unverified');
      return safe('invalid_project');
    }
  }
  let recoverySince, excludedReceipt;
  const projectRecovery = step === 'project_recovery_probe';
  if (step === 'recovery_probe' || projectRecovery) {
    recoverySince = currentFiscalDayStart(since, now);
    excludedReceipt = excludeReceiptId === undefined ? null : uuid(excludeReceiptId);
    if (!recoverySince || (excludeReceiptId !== undefined && excludedReceipt !== plan.receiptId)) return safe('recovery_unverified');
  }
  if (projectRecovery && excludedReceipt !== plan.receiptId) return safe('recovery_unverified');
  if (step === 'project' && (advanceProof?.kind !== 'advance_confirmed' || uuid(advanceProof.receiptId) !== plan.receiptId ||
      !matches(advanceProof.relationId, OPAQUE) || !matches(advanceProof.fiscalCode, OPAQUE))) {
    diagnostic('project_setup', 'advance_input_unverified');
    return safe('chain_unverified');
  }
  const identity = plan ? { receiptId: plan.receiptId } : undefined;
  const controller = new AbortController();
  const headers = {
    accept: 'application/json', 'content-type': 'application/json',
    'X-Client-Name': 'MIVA Telegram Delivery', 'X-Client-Version': '1.0.0', 'X-License-Key': config.licenseKey
  };
  let phase = 'register_unverified', timer, pendingProof;
  let projectStage = step === 'project' ? 'project_register' : null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Checkbox deadline')); }, timeoutMs);
  });
  const request = (path, method, expected, { body, token, write = false, open, readAbsence = false, projectErrors = false } = {}) => {
    const pending = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return null;
      if (write) {
        phase = 'not_sent';
        if (await beforeCreate() !== true || controller.signal.aborted) return null;
        phase = 'outcome_unknown';
        if (projectErrors) projectSentKopecks = body.receipt_body.payments[0].value;
      }
      if (open) {
        phase = 'shift_open_not_sent';
        if (await open.beforeOpen() !== true || controller.signal.aborted) return null;
        phase = 'shift_open_unverified';
      }
      const response = await fetchImpl(`${ORIGIN}${path}`, {
        method, headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal: controller.signal, redirect: 'error',
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const readProjectError = projectErrors && [400, 404, 409, 422].includes(response?.status);
      const readBody = response?.status === expected || (readAbsence && response?.status === 404) || readProjectError;
      if (controller.signal.aborted || response?.redirected || !readBody) {
        try { void response?.body?.cancel().catch(() => {}); } catch {}
        const status = controller.signal.aborted || response?.redirected ? 0 : response?.status;
        return { status, ...(projectErrors && status === 429
          ? { retryAfter: response.headers?.get('retry-after') } : {}) };
      }
      return { status: response.status, data: await readJson(response, { problem: readProjectError }),
        ...(projectErrors && response.status === 400 ? { retryAfter: response.headers?.get('retry-after') } : {}) };
    });
    return Promise.race([pending, deadline]);
  };
  try {
    const registerResponse = await request('/api/v1/cash-registers/info', 'GET', 200);
    const register = registerResponse?.data;
    const registerId = uuid(register?.id);
    if (!registerId || register.is_test !== false ||
        (config.cashRegisterId && registerId !== uuid(config.cashRegisterId)) ||
        (config.cashRegisterFiscalNumber && register.fiscal_number !== config.cashRegisterFiscalNumber)) {
      if (projectStage) diagnostic(projectStage, registerResponse?.status === 200
        ? 'register_identity_unverified' : 'register_http', registerResponse?.status);
      return safe(phase, identity);
    }
    phase = 'auth_failed';
    if (projectStage) projectStage = 'project_auth';
    const signedIn = await request('/api/v1/cashier/signinPinCode', 'POST', 200, { body: { pin_code: config.cashierPin } });
    const token = signedIn?.data?.access_token;
    if (!matches(token, /^[A-Za-z0-9_.-]{16,8192}$/u)) {
      if (projectStage) diagnostic(projectStage, signedIn?.status === 200 ? 'sign_in_unverified' : 'sign_in_http', signedIn?.status);
      return safe(phase, identity);
    }

    if (step === 'advance' || step === 'preflight') {
      phase = 'shift_unverified';
      if (step === 'preflight' && autoOpen && register.has_shift === false) {
        if (!onlineRegister(register) || !matches(register.fiscal_number, FISCAL_NUMBER)) return safe(phase);
        const detailed = (await request(`/api/v1/cash-registers/${registerId}`, 'GET', 200, { token }))?.data;
        if (uuid(detailed?.id) !== registerId || detailed.fiscal_number !== register.fiscal_number ||
            detailed.active !== true || detailed.is_test !== false || !onlineRegister(detailed)) return safe(phase);

        // The current-shift GET has no documented no-shift error. Require
        // authoritative empty, filtered pages for both license and cashier.
        const [registerShifts, cashierShifts] = await Promise.all([
          request(`/api/v1/cash-registers/shifts${ACTIVE_SHIFT_QUERY}`, 'GET', 200),
          request(`/api/v1/shifts${ACTIVE_SHIFT_QUERY}`, 'GET', 200, { token })
        ]);
        if (!emptyActiveShifts(registerShifts?.data) || !emptyActiveShifts(cashierShifts?.data)) return safe(phase);

        const id = uuid(autoOpen.shiftId);
        const opened = await request('/api/v1/shifts', 'POST', 202, { body: { id }, token, open: autoOpen });
        if (phase === 'shift_open_not_sent') return safe(phase);
        const proveOpening = value => openingProof(value, id, register, config.taxCode, autoOpen.acceptOpenedAt);
        let last = proveOpening(opened?.data);
        if (last !== 'register_ready' && last !== 'shift_open_pending') return safe(last);

        // Exactly one POST. Subsequent requests read only this UUID (and the
        // cashier's currently active shift) within the shared deadline.
        for (const delay of [0, ...OPEN_SHIFT_PAUSES_MS]) {
          phase = last === 'shift_open_pending' ? last : 'shift_open_unverified';
          if (delay) await Promise.race([abortablePause(delay, controller.signal), deadline]);
          const exact = (await request(`/api/v1/shifts/${id}`, 'GET', 200, { token }))?.data;
          if (controller.signal.aborted) return safe(phase);
          last = proveOpening(exact);
          if (last === 'shift_open_pending') continue;
          if (last !== 'register_ready') return safe(last);
          phase = 'shift_open_unverified';
          const current = (await request('/api/v1/cashier/shift', 'GET', 200, { token }))?.data;
          const currentProof = proveOpening(current);
          if (currentProof !== 'register_ready') return safe(currentProof === 'tax_unverified' ? currentProof : phase);
          if (Date.parse(exact.opened_at) !== Date.parse(current.opened_at)) return safe(phase);
          return safe('register_ready');
        }
        return safe(last);
      }
      const stage = step === 'advance' ? 'advance_shift' : 'preflight_shift';
      let seen;
      try { seen = await request('/api/v1/cashier/shift', 'GET', 200, { token }); }
      catch {
        diagnostic(stage, 'cashier_shift_transport');
        return safe(phase, identity);
      }
      if (seen?.status !== 200 || !record(seen.data)) {
        diagnostic(stage, seen?.status === 200 ? 'cashier_shift_response_invalid' : 'cashier_shift_http', seen?.status);
        return safe(phase, identity);
      }
      const shift = seen.data;
      const shiftId = uuid(shift?.id);
      const approveDay = step === 'advance' ? acceptShiftOpenedAt : autoOpen?.acceptExistingOpenedAt ?? acceptShiftOpenedAt;
      // The CashRegisterDeviceModel has_shift is an ancillary flag for the
      // register agent. The authenticated /cashier/shift describes the actual
      // active shift. After carrier creation, let this authoritative response
      // corroborate a literal stale false, but never a missing/malformed flag,
      // an offline register, or a shift without a fresh day check.
      const staleRegisterHint = (step === 'advance' || (step === 'preflight' && !autoOpen)) &&
        register.has_shift === false && onlineRegister(register) &&
        typeof approveDay === 'function';
      if (register.has_shift !== true && !staleRegisterHint) {
        diagnostic(stage, 'register_shift_hint_unverified');
        return safe(phase, identity);
      }
      if (!shiftId || shift.status !== 'OPENED' || shift.closed_at != null) {
        diagnostic(stage, 'cashier_shift_not_open');
        return safe(phase, identity);
      }
      if (uuid(shift.cash_register?.id) !== registerId || shift.cash_register.active !== true ||
          (staleRegisterHint && (config.cashRegisterFiscalNumber || register.fiscal_number) &&
            shift.cash_register.fiscal_number !== (config.cashRegisterFiscalNumber || register.fiscal_number))) {
        diagnostic(stage, 'cashier_shift_register_mismatch');
        return safe(phase, identity);
      }
      if (approveDay !== undefined) {
        phase = 'shift_stale';
        if (typeof approveDay !== 'function' || !approvedShiftTime(shift.opened_at, approveDay)) {
          diagnostic(stage, 'cashier_shift_day_unverified');
          return safe(phase, identity);
        }
      }
      phase = 'tax_unverified';
      const taxCode = step === 'preflight' ? config.taxCode : plan.taxCode;
      if (!Array.isArray(shift.taxes) || shift.taxes.filter(tax => tax?.code === taxCode).length !== 1) {
        diagnostic(stage, 'cashier_shift_tax_unverified');
        return safe(phase, identity);
      }
      if (staleRegisterHint) diagnostic(stage, 'stale_register_hint_overruled');
      if (step === 'preflight') return safe('register_ready');
      const response = await request('/api/v1/prepayment-receipts', 'POST', 201, { body: plan.advanceBody, token, write: true });
      return phase === 'outcome_unknown' ? receiptProof(response?.data, plan, registerId, shiftId) : safe(phase, identity);
    }

    phase = 'outcome_unknown';
    if (step === 'recovery_probe' || projectRecovery) {
      phase = 'recovery_unverified';
      if (currentFiscalDayStart(since, now) !== recoverySince) return safe(phase);
      let existingRelation;
      if (excludedReceipt) {
        const existing = (await request(`/api/v1/receipts/${excludedReceipt}`, 'GET', 200, { token }))?.data;
        const verified = receiptProof(existing, plan, registerId);
        if (verified.kind !== 'advance_confirmed' || (projectRecovery && verified.relationId !== advanceProof?.relationId)) {
          diagnostic('recovery_probe', 'excluded_receipt_unverified');
          return safe(phase);
        }
        if (projectRecovery) existingRelation = verified.relationId;
      }
      const params = { offset: '0', limit: String(RECOVERY_PAGE_SIZE) };
      const projectQuery = new URLSearchParams({ ...params, provider: 'novapost', date_from: recoverySince });
      const receiptQuery = new URLSearchParams({ ...params, cash_register_id: registerId,
        from_date: recoverySince, self_receipts: 'false' });
      const [projects, receipts] = await Promise.all([
        request(`/api/v1/ettn?${projectQuery}`, 'GET', 200, { token }),
        projectRecovery ? null : request(`/api/v1/receipts/search?${receiptQuery}`, 'GET', 200, { token })
      ]);
      if (currentFiscalDayStart(since, now) !== recoverySince) return safe(phase);
      const blocker = checkRecoveryProjects(projects?.data, plan, existingRelation) ??
        (projectRecovery ? null : checkRecoveryReceipts(receipts?.data, plan, registerId, excludedReceipt));
      if (blocker) {
        diagnostic('recovery_probe', blocker);
        return safe(blocker.startsWith('possible_existing_') ? blocker : phase);
      }
      return safe('recovery_clear');
    }
    if (step === 'probe') {
      let seen;
      try { seen = await request(`/api/v1/receipts/${plan.receiptId}`, 'GET', 200, { token, readAbsence: true }); }
      catch {
        diagnostic('advance_probe', 'receipt_lookup_transport');
        return safe(phase, identity);
      }
      if (seen?.status === 404 && only(seen.data, ['code', 'message']) && seen.data.code === 'base.not_found' &&
          typeof seen.data.message === 'string' && seen.data.message.trim()) {
        // The published Checkbox GET-by-UUID protocol defines 404 as
        // absence. Require the authenticated exact endpoint and its coded JSON
        // error, not a proxy/route page, and never infer absence for other IDs.
        return safe('advance_absent', identity);
      }
      if (seen?.status === 429) return safe('advance_pending', identity);
      if (seen?.status === 401 || seen?.status === 403) {
        diagnostic('advance_probe', 'receipt_lookup_auth', seen.status);
        return safe('auth_failed', identity);
      }
      if (seen?.status !== 200) {
        diagnostic('advance_probe', 'receipt_lookup_unverified', seen?.status);
        return safe(phase, identity);
      }
      const proof = receiptProof(seen.data, plan, registerId);
      if (proof.kind === 'outcome_unknown') diagnostic('advance_probe', 'receipt_lookup_proof_unverified', 200);
      return proof;
    }
    let advanceLookupFailed = false;
    const checkReceipt = async () => {
      const seen = await request(`/api/v1/receipts/${plan.receiptId}`, 'GET', 200, { token });
      if (projectStage && seen?.status !== 200) {
        advanceLookupFailed = true;
        diagnostic(projectStage, 'advance_lookup_http', seen?.status);
      }
      return seen?.status === 429 ? safe('advance_pending', identity) : receiptProof(seen?.data, plan, registerId);
    };
    if (projectStage) projectStage = 'project_advance';
    // Keep the existing failure classification on a transport failure. On an
    // HTTP failure the lookup can still produce `advance_pending` (429).
    const proof = await checkReceipt();
    if (step === 'read') {
      if (waitForPending !== true || proof.kind !== 'advance_pending') return proof;
      pendingProof = proof;
      for (const ms of PENDING_READ_PAUSES_MS) {
        await Promise.race([abortablePause(ms, controller.signal), deadline]);
        const next = await checkReceipt();
        if (next.kind !== 'advance_pending') {
          // A timeout can race the abort-aware fetch result. Keep the last
          // genuine pending proof only for this known deadline.
          return controller.signal.aborted ? pendingProof : next;
        }
        pendingProof = next;
      }
      return pendingProof;
    }
    phase = 'chain_unverified';
    if (proof.kind !== 'advance_confirmed' || proof.relationId !== advanceProof.relationId || proof.fiscalCode !== advanceProof.fiscalCode) {
      if (!advanceLookupFailed) diagnostic('project_advance', proof.kind === 'advance_pending'
        ? 'advance_lookup_pending' : 'advance_proof_unverified');
      return safe(phase, identity);
    }
    projectStage = 'project_chain';
    const chain = await request(`/api/v1/prepayment-receipts/${encodeURIComponent(proof.relationId)}`, 'GET', 200, { token });
    if (chain?.status === 200 && (chain.data?.left_to_pay === 0 || cents(chain.data?.left_to_pay))) {
      chainLeftKopecks = chain.data.left_to_pay;
    }
    const chainFailure = chain?.status === 200 ? chainProblem(chain.data, plan, proof) : 'chain_http';
    if (chainFailure) {
      diagnostic(projectStage, chainFailure, chain?.status);
      return safe(phase, identity);
    }
    // The linked-check example uses a zero placeholder, but production can
    // compare the submitted amount with the carrier's collection amount.
    // Send the verified balance in kopecks, never the gross total or advance.
    const payload = {
      provider: 'novapost', receiptRelationId: proof.relationId, senderPhone: plan.senderPhone,
      receipt_body: {
        payments: [{ value: chainLeftKopecks, type: 'ETTN', label: ETTN_LABEL, ettn: plan.ttn }],
        relationId: proof.relationId, ...(plan.delivery ? { delivery: plan.delivery } : {})
      }
    };
    projectStage = 'project_post';
    const response = await request('/api/v1/ettn/prepayment', 'POST', 200,
      { body: payload, token, write: true, projectErrors: true });
    if (phase !== 'outcome_unknown') {
      diagnostic(projectStage, 'write_not_authorized');
      return safe(phase, identity);
    }
    if (response?.status !== 200) {
      const messages = projectErrorMessages(response?.data);
      if (reportedAmountMismatch(messages)) {
        diagnostic(projectStage, 'provider_waybill_amount_mismatch', response.status);
        return safe('project_amount_rejected', identity);
      }
      if (response?.status === 429 || (response?.status === 400 && markedCarrierThrottle(messages))) {
        diagnostic(projectStage, 'project_rate_limited', response.status);
        return safe('project_rate_limited', { ...identity, retryAfterMs: retryAfterMs(response.retryAfter, now) });
      }
      diagnostic(projectStage, 'project_create_http', response?.status);
      return safe(phase, identity);
    }
    const created = response.data;
    if (created?.totalSum === 0 || cents(created?.totalSum)) returnedProjectKopecks = created.totalSum;
    const projectId = uuid(created?.id);
    // BaseEttnResponse does not require the outer receiptRelationId. In its
    // absence require independent exact proof in receiptBody; neither an
    // absent proof nor a disagreement between the two can confirm creation.
    const outerRelation = created?.receiptRelationId;
    const bodyRelation = created?.receiptBody?.relationId;
    const relationMatches = (outerRelation ?? bodyRelation) === proof.relationId &&
      (bodyRelation == null || bodyRelation === proof.relationId);
    const responseProblem = !record(created) || !projectId ? 'project_response_unverified'
      : created.ettnNumber !== plan.ttn ? 'project_waybill_mismatch'
        : !relationMatches ? 'project_relation_unverified'
          : uuid(created.cashRegister?.id) !== registerId ? 'project_register_mismatch'
            : (created.rawError != null && created.rawError !== '') ? 'project_reported_error'
              : !matches(created.status, /^created$/iu) ? 'project_status_unverified'
                : created.totalSum !== plan.codKopecks ? 'project_amount_mismatch'
                  : (created.provider != null && created.provider !== 'novapost') ? 'project_provider_mismatch' : null;
    if (responseProblem) {
      diagnostic(projectStage, responseProblem, 200);
      return safe(phase, identity);
    }
    return safe('created', { projectId, ttn: plan.ttn, receiptId: plan.receiptId, relationId: proof.relationId });
  } catch {
    if (projectStage) diagnostic(projectStage, phase === 'not_sent' ? 'write_guard_unverified'
      : controller.signal.aborted ? 'deadline_exceeded' : 'transport_unverified');
    return pendingProof && controller.signal.aborted ? pendingProof : safe(phase, identity);
  }
  finally { clearTimeout(timer); controller.abort(); }
}

/** Caller must already durably claim this deterministic receipt UUID. Never retry a write. */
export const createCheckboxAdvanceReceipt = options => run(options, 'advance');
/** Before reserving any money-related operation, confirm the approved register, shift and tax. */
export const verifyLinkedCheckoutRegister = options => run(options, 'preflight');
/** One read-only check by default; optional finite polling uses the same auth and deadline. */
export const readCheckboxAdvanceReceipt = options => run(options, 'read');
/** Probe only the same receipt UUID. `advance_absent` is not a retry permit. */
export const probeCheckboxAdvanceReceipt = options => run(options, 'probe');
/** Additional duplicate screen limited to the exact register/current Kyiv day, with no writes. */
export const probeCheckboxRecovery = options => run(options, 'recovery_probe');
/** Read-only duplicate screen for a confirmed advance: only the project can be retried. */
export const probeCheckboxProjectRecovery = options => run(options, 'project_recovery_probe');
/** Caller must separately claim the linked project for this exact TTN. */
export const createCheckboxLinkedDeliveryProject = options => run(options, 'project');
