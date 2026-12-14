import { exactKopecks } from './exact-kopecks.js';
import { ORDER_STATUSES } from './order-core.js';
import { parseUniqueJson } from './parse-unique-json.js';
import { getCatalogProduct, matchOrderSummaryToCatalog } from './product-catalog.js';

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
const MAX_REPLY_BYTES = 192 * 1024;
const DEFAULT_TIMEOUT_MS = 8500;
const PENDING_READ_PAUSES_MS = [300, 800];
const ACTIVE_SHIFT_QUERY = '?statuses=CREATED&statuses=OPENING&statuses=OPENED&statuses=CLOSING&limit=1';
const OPEN_SHIFT_PAUSES_MS = [300, 800];

const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const matches = (value, re) => typeof value === 'string' && re.test(value);
const uuid = value => matches(value, UUID) ? value.toLowerCase() : null;
const validEmail = value => matches(value, EMAIL) && value.length <= 160;
const cents = value => Number.isSafeInteger(value) && value > 0 && value < 100_000_000_000;
const validTax = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const safe = (kind, fields) => Object.freeze({ kind, ...fields });
const only = (object, keys) => record(object) && Object.keys(object).every(key => keys.includes(key));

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
    const known = typeof code === 'string' ? getCatalogProduct(code) : null;
    if (!known || known.size === 'custom' || name !== known.name || !cents(price) || price !== exactKopecks(known.price) ||
        !Array.isArray(tax) || tax.length !== 1 || tax[0] !== taxCode) return null;
    total += BigInt(price) * BigInt(item.quantity / 1000);
    copied.push({ good: { code, name, price, tax: [taxCode] }, quantity: item.quantity, is_return: false });
  }
  return total === BigInt(totalKopecks) ? copied : null;
}

/** Pure construction; caller must freshly verify the IBAN advance before a fiscal action. */
export function buildCheckboxLinkedDeliveryPlan({
  order, receiptId, senderPhone, taxCode, deliveryChannel = 'none', verifiedDeliveryContact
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

  const catalog = matchOrderSummaryToCatalog(order.itemsSummary, totalKopecks / 100);
  if (catalog.status !== 'matched' || !Array.isArray(catalog.items)) return null;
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

async function readJson(response) {
  if (!response?.body?.getReader || !/^application\/json(?:\s*;|$)/iu.test(response.headers?.get('content-type') || '') ||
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

function verifiedChain(value, plan, proof) {
  const chain = value?.receipt_chain;
  const before = chain?.pre_payment_receipts;
  const returns = chain?.returned_receipts;
  const mapping = chain?.returned_receipts_mapping;
  return value?.relation_id === proof.relationId && value.pre_payment_status === 'PARTIAL_PAID' &&
    value.paid_sum === plan.prepaymentKopecks && value.total_sum === plan.totalKopecks &&
    value.left_to_pay === plan.codKopecks && (value.paid_by_cash_sum == null || value.paid_by_cash_sum === 0) &&
    (value.receipt_chain_count == null || value.receipt_chain_count === 1) && value.is_debt_receipt !== true &&
    Array.isArray(before) && before.length === 1 && uuid(before[0]) === plan.receiptId &&
    chain.after_payment_receipt == null && (returns == null || (Array.isArray(returns) && returns.length === 0)) &&
    (mapping == null || (record(mapping) && Object.keys(mapping).length === 0));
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
  beforeCreate = () => true, advanceProof, waitForPending = false, autoOpen, acceptShiftOpenedAt
} = {}, step) {
  if (!validConfig(config) || typeof fetchImpl !== 'function' || typeof beforeCreate !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 12000) return safe('not_configured');
  let plan;
  if (step === 'preflight') {
    if (!validTax(config.taxCode)) return safe('tax_unverified');
    if (autoOpen != null && (!uuid(autoOpen.shiftId) || typeof autoOpen.beforeOpen !== 'function' ||
        typeof autoOpen.acceptOpenedAt !== 'function' || (autoOpen.acceptExistingOpenedAt !== undefined &&
          typeof autoOpen.acceptExistingOpenedAt !== 'function'))) return safe('shift_open_not_sent');
  } else {
    try { plan = copyPlan(input); } catch {}
    if (!plan) return safe('invalid_project');
  }
  if (step === 'project' && (advanceProof?.kind !== 'advance_confirmed' || uuid(advanceProof.receiptId) !== plan.receiptId ||
      !matches(advanceProof.relationId, OPAQUE) || !matches(advanceProof.fiscalCode, OPAQUE))) return safe('chain_unverified');
  const identity = plan ? { receiptId: plan.receiptId } : undefined;
  const controller = new AbortController();
  const headers = {
    accept: 'application/json', 'content-type': 'application/json',
    'X-Client-Name': 'MIVA Telegram Delivery', 'X-Client-Version': '1.0.0', 'X-License-Key': config.licenseKey
  };
  let phase = 'register_unverified', timer, pendingProof;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Checkbox deadline')); }, timeoutMs);
  });
  const request = (path, method, expected, { body, token, write = false, open } = {}) => {
    const pending = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return null;
      if (write) {
        phase = 'not_sent';
        if (await beforeCreate() !== true || controller.signal.aborted) return null;
        phase = 'outcome_unknown';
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
      if (controller.signal.aborted || response?.redirected || response?.status !== expected) {
        try { void response?.body?.cancel().catch(() => {}); } catch {}
        return { status: controller.signal.aborted || response?.redirected ? 0 : response?.status };
      }
      return { status: expected, data: await readJson(response) };
    });
    return Promise.race([pending, deadline]);
  };
  try {
    const register = (await request('/api/v1/cash-registers/info', 'GET', 200))?.data;
    const registerId = uuid(register?.id);
    if (!registerId || register.is_test !== false ||
        (config.cashRegisterId && registerId !== uuid(config.cashRegisterId)) ||
        (config.cashRegisterFiscalNumber && register.fiscal_number !== config.cashRegisterFiscalNumber)) return safe(phase, identity);
    phase = 'auth_failed';
    const signedIn = await request('/api/v1/cashier/signinPinCode', 'POST', 200, { body: { pin_code: config.cashierPin } });
    const token = signedIn?.data?.access_token;
    if (!matches(token, /^[A-Za-z0-9_.-]{16,8192}$/u)) return safe(phase, identity);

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
      const shift = (await request('/api/v1/cashier/shift', 'GET', 200, { token }))?.data;
      const shiftId = uuid(shift?.id);
      if (register.has_shift !== true || !shiftId || shift.status !== 'OPENED' || shift.closed_at != null ||
          uuid(shift.cash_register?.id) !== registerId || shift.cash_register.active !== true) return safe(phase, identity);
      const approveDay = step === 'advance' ? acceptShiftOpenedAt : autoOpen?.acceptExistingOpenedAt;
      if (approveDay !== undefined) {
        phase = 'shift_stale';
        if (typeof approveDay !== 'function' || !approvedShiftTime(shift.opened_at, approveDay)) return safe(phase, identity);
      }
      phase = 'tax_unverified';
      const taxCode = step === 'preflight' ? config.taxCode : plan.taxCode;
      if (!Array.isArray(shift.taxes) || shift.taxes.filter(tax => tax?.code === taxCode).length !== 1) return safe(phase, identity);
      if (step === 'preflight') return safe('register_ready');
      const response = await request('/api/v1/prepayment-receipts', 'POST', 201, { body: plan.advanceBody, token, write: true });
      return phase === 'outcome_unknown' ? receiptProof(response?.data, plan, registerId, shiftId) : safe(phase, identity);
    }

    phase = 'outcome_unknown';
    const checkReceipt = async () => {
      const seen = await request(`/api/v1/receipts/${plan.receiptId}`, 'GET', 200, { token });
      return seen?.status === 429 ? safe('advance_pending', identity) : receiptProof(seen?.data, plan, registerId);
    };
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
      return safe(phase, identity);
    }
    const chain = await request(`/api/v1/prepayment-receipts/${encodeURIComponent(proof.relationId)}`, 'GET', 200, { token });
    if (!verifiedChain(chain?.data, plan, proof)) return safe(phase, identity);
    // The verified relation (not "0 грн") carries the remaining sum into the
    // linked project. Both current request schema and the Wiki JSON place
    // relationId beside payments, never inside a payment object.
    const payload = {
      provider: 'novapost', receiptRelationId: proof.relationId, senderPhone: plan.senderPhone,
      receipt_body: {
        payments: [{ value: 0, type: 'ETTN', label: ETTN_LABEL, ettn: plan.ttn }],
        relationId: proof.relationId, ...(plan.delivery ? { delivery: plan.delivery } : {})
      }
    };
    const created = (await request('/api/v1/ettn/prepayment', 'POST', 200, { body: payload, token, write: true }))?.data;
    if (phase !== 'outcome_unknown') return safe(phase, identity);
    const projectId = uuid(created?.id);
    if (!projectId || created.ettnNumber !== plan.ttn || created.receiptRelationId !== proof.relationId ||
        uuid(created.cashRegister?.id) !== registerId || !matches(created.status, /^created$/iu) ||
        (created.totalSum !== 0 && created.totalSum !== plan.codKopecks) ||
        (created.provider != null && created.provider !== 'novapost') ||
        (created.rawError != null && created.rawError !== '') ||
        (created.receiptBody?.relationId != null && created.receiptBody.relationId !== proof.relationId)) return safe(phase, identity);
    return safe('created', { projectId, ttn: plan.ttn, receiptId: plan.receiptId, relationId: proof.relationId });
  } catch { return pendingProof && controller.signal.aborted ? pendingProof : safe(phase, identity); }
  finally { clearTimeout(timer); controller.abort(); }
}

/** Caller must already durably claim this deterministic receipt UUID. Never retry a write. */
export const createCheckboxAdvanceReceipt = options => run(options, 'advance');
/** Before reserving any money-related operation, confirm the approved register, shift and tax. */
export const verifyLinkedCheckoutRegister = options => run(options, 'preflight');
/** One read-only check by default; optional finite polling uses the same auth and deadline. */
export const readCheckboxAdvanceReceipt = options => run(options, 'read');
/** Caller must separately claim the linked project for this exact TTN. */
export const createCheckboxLinkedDeliveryProject = options => run(options, 'project');
