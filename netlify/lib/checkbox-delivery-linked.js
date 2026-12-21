import { createHash, randomUUID } from 'node:crypto';
import { buildNewCheckboxDeliveryPreview } from './checkbox-delivery-preview.js';
import { exactKopecks } from './exact-kopecks.js';
import { kyivClock, kyivDay } from './fiscal-shift.js';
import { claimLinkedShiftOpen } from './nova-poshta-claim.js';
import { ORDER_STATUSES, markPrepaymentReceived } from './order-core.js';
import { BASE_FISCAL_CATALOG, matchOrderSummaryToCatalog, quotedIndividualSet } from './product-catalog.js';
import {
  buildCheckboxLinkedDeliveryPlan, createCheckboxAdvanceReceipt, createCheckboxLinkedDeliveryProject,
  ETTN_AMOUNT_MISMATCH_MESSAGE, probeCheckboxAdvanceReceipt, probeCheckboxProjectRecovery, probeCheckboxRecovery,
  readCheckboxAdvanceReceipt, verifyLinkedCheckoutRegister
} from './checkbox-delivery-linked-client.js';
import { checkboxDeliveryAdvanceId, createCheckboxDeliveryLinkedAttemptStore } from './checkbox-delivery-linked-attempt.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const FISCAL_NUMBER = /^\d{10}$/u;
const RELATION = /^[A-Za-z0-9][A-Za-z0-9._:/+=-]{0,119}$/u;
const TTN = /^\d{14}$/u;
const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const safe = kind => ({ kind });
const operatorStatuses = new Set([ORDER_STATUSES.READY_TO_SHIP, ORDER_STATUSES.AWAITING_PREPAYMENT]);
const SHIFT_NAMESPACE = Buffer.from('4683e38a497852808a9b8cb6b5b07701', 'hex');
const RECOVERY_MAX_MS = 30 * 60 * 1000;
const PROJECT_RECOVERY_MIN_AGE_MS = 60 * 1000;
const PROJECT_RETRY_COOLDOWN_MS = 3 * 60 * 1000;
const PROJECT_RETRY_MAX_MS = 60 * 60 * 1000;

// Paused by default while automatic linking after an advance is investigated.
// Previously confirmed advances can still complete their project-only path.
export function linkedAdvancePaused(env = process.env) {
  return env.MIVA_CHECKBOX_LINKED_ADVANCE_MODE !== 'enabled';
}

export function linkedRegisterShiftKey(registerRef, now) {
  if ((!FISCAL_NUMBER.test(registerRef ?? '') && !UUID.test(registerRef ?? '')) || !Number.isFinite(now)) return null;
  const day = kyivDay(now);
  const claimKey = `${registerRef.toLowerCase()}-${day}`;
  const bytes = createHash('sha1').update(SHIFT_NAMESPACE).update(claimKey, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const value = bytes.toString('hex');
  return { claimKey, day, shiftId: `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}` };
}

// Let Checkbox own the daily 23:30 Kyiv close. Don't start a competing
// opening or advance in that window. Already fiscalized advances may still
// have their deferred project linked (not a new fiscal operation).
function closeWindow(now, fromMinute = 25) {
  const { hour, minute } = kyivClock(now);
  return (hour === 23 && minute >= fromMinute) || (hour === 0 && minute < 5);
}

function fiscalDayMatches(openedAt, current) {
  const parsed = typeof openedAt === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/u.test(openedAt) ? Date.parse(openedAt) : NaN;
  return Number.isFinite(parsed) && parsed <= current + 20_000 && kyivDay(parsed) === kyivDay(current);
}

function dateMs(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && new Date(parsed).toISOString() === value ? parsed : null;
}

// Production one-off only. The operator provides the exact TTN, both
// amounts in kopecks, and a short expiry; never scans/resubmits other cards.
export function selectedLinkedRecovery(env, now) {
  if (env.CONTEXT !== undefined && env.CONTEXT !== 'production') return null;
  const raw = env.MIVA_CHECKBOX_LINKED_RECOVERY;
  const project = /^project@([0-9]{14})@([1-9][0-9]{0,8})@([1-9][0-9]{0,8})@([^@]{1,120})@([^@]{24})$/u.exec(raw ?? '');
  const original = /^([0-9]{14})@([1-9][0-9]{0,8})@([1-9][0-9]{0,8})@([^@]{24})$/u.exec(raw ?? '');
  if ((!project && !original) || (project && !RELATION.test(project[4]))) return null;
  const [, ttn, advance, cod] = project ?? original;
  const expiry = project ? project[5] : original[4];
  const expiresAt = dateMs(expiry);
  if (expiresAt === null || expiresAt <= now || expiresAt - now > RECOVERY_MAX_MS || kyivDay(expiresAt) !== kyivDay(now)) return null;
  return { raw, ttn, prepaymentKopecks: Number(advance), codKopecks: Number(cod), day: kyivDay(now),
    ...(project ? { projectRelation: project[4] } : {}) };
}

function businessDayStart(now) {
  const day = kyivDay(now);
  let low = now - 36 * 3600000, high = now;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (kyivDay(mid) === day) high = mid; else low = mid + 1;
  }
  return new Date(low).toISOString();
}

function rollout(env, now) {
  const start = env.MIVA_CHECKBOX_LINKED_START_AT;
  const ms = dateMs(start);
  if (ms === null || ms > now) return null;
  const cashRegisterId = env.MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID?.trim().toLowerCase();
  const cashRegisterFiscalNumber = env.MIVA_CHECKBOX_LINKED_FISCAL_REGISTER?.trim();
  const cashierPin = env.CHECKBOX_CASHIER_PIN?.trim();
  const licenseKey = env.CHECKBOX_LICENSE_KEY?.trim();
  const tax = env.MIVA_CHECKBOX_DELIVERY_TAX_CODE?.trim();
  if ((!cashRegisterId && !cashRegisterFiscalNumber) || (cashRegisterId && !UUID.test(cashRegisterId)) ||
      (cashRegisterFiscalNumber && !FISCAL_NUMBER.test(cashRegisterFiscalNumber)) || !/^\d{4,12}$/u.test(cashierPin ?? '') ||
      !/^[A-Za-z0-9_.=+:/-]{8,180}$/u.test(licenseKey ?? '') || !/^\d{1,2}$/u.test(tax ?? '')) return null;
  return { start, ms, registerRef: cashRegisterFiscalNumber ?? cashRegisterId, config: {
    cashRegisterId: cashRegisterId || undefined, cashRegisterFiscalNumber: cashRegisterFiscalNumber || undefined,
    cashierPin, licenseKey, taxCode: Number(tax)
  }, taxCode: Number(tax) };
}

export function linkedOpeningMode(env = process.env, now = Date.now()) {
  if (linkedAdvancePaused(env)) return 'paused';
  if (!rollout(env, now)) return 'unavailable';
  if (env.MIVA_CHECKBOX_LINKED_AUTO_OPEN !== 'enabled') return 'manual';
  return closeWindow(now) ? 'night' : 'automatic';
}

function hasReceiptOrSettlement(order) {
  return !order || order.closedAt || order.cancelledAt || order.fiscalReceipt || order.receiptNumber ||
    order.receiptCreatedAt || order.checkboxDelivery || order.prepaymentReceipt || order.prepaymentReceiptId ||
    order.prePaymentRelationId || order.pre_payment_relation_id || order.novaPayReceivedAt ||
    order.novaPaySettledAt || order.novaPayTransactionId;
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function amounts(order) {
  const totalKopecks = exactKopecks(order?.totalAmount);
  const prepaymentKopecks = exactKopecks(order?.prepaymentAmount);
  const codKopecks = exactKopecks(order?.codAmount);
  return prepaymentKopecks > 0 && codKopecks > 0 && totalKopecks === prepaymentKopecks + codKopecks
    ? { totalKopecks, prepaymentKopecks, codKopecks } : null;
}

// Enabled only for cards CREATED after the rollout. A fresh waybill alone is
// not enough to bring an existing card into the new fiscal workflow.
export function eligibleLinkedCheckout(order, { env = process.env, now = Date.now() } = {}) {
  const selected = rollout(env, now);
  if (!selected || !order || order.ttn || order.checkboxDeliveryIntent || order.checkboxDeliveryPreview ||
      order.source !== 'instagram' || order.prepaymentSource !== 'monobank_iban' ||
      !ORDER_ID.test(order.id ?? '') || !operatorStatuses.has(order.status) || hasReceiptOrSettlement(order)) return false;
  const created = dateMs(order.createdAt);
  return created !== null && created >= selected.ms && created <= now && amounts(order) !== null;
}

// This exact stamp travels in the saved Telegram preview, never in the callback
// data or in inferred text from a stale/edited Telegram message.
export function linkedCheckoutPreview(order, shipment, options = {}) {
  if (!eligibleLinkedCheckout(order, options)) return null;
  const sums = amounts(order);
  const senderPhone = String(shipment?.sender?.phone ?? '').replace(/^\+/u, '');
  if (shipment?.orderId !== order.id || exactKopecks(shipment.totalAmount) !== sums.totalKopecks ||
      exactKopecks(shipment.codAmount) !== sums.codKopecks || !/^380\d{9}$/u.test(senderPhone)) return null;
  const start = (options.env ?? process.env).MIVA_CHECKBOX_LINKED_START_AT;
  const bundle = quotedIndividualSet(order.itemsSummary, order.totalAmount);
  const catalog = bundle ? { items: [bundle], issue: null }
    : matchOrderSummaryToCatalog(order.itemsSummary, sums.totalKopecks / 100, { mode: BASE_FISCAL_CATALOG });
  const fiscalItems = catalog.items.map(({ sku, name, quantity, unitPrice }) => ({ sku, name, quantity, unitPrice }));
  const email = typeof order.email === 'string' && order.email.length <= 160 &&
    /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/iu.test(order.email) ? order.email : null;
  const sendEmail = !!email && shipment.linkedCheckout?.sendEmail === true;
  return { ...sums, senderPhone, start, orderHash: hash([order.id, order.createdAt, order.phone, order.email,
    order.itemsSummary, sums, senderPhone, start,...(sendEmail ? ['email'] : [])]),
    ...(email ? { email, sendEmail } : {}), fiscalItems, fiscalIssue: catalog.issue };
}

export function acceptLinkedCheckoutAdvance(order, shipment, { operatorAuthorized, ...options } = {}) {
  if (operatorAuthorized !== true || !shipment?.linkedCheckout) return null;
  const expected = linkedCheckoutPreview(order, shipment, options);
  const shown = shipment.linkedCheckout;
  if (!expected || expected.orderHash !== shown.orderHash || expected.start !== shown.start ||
      (shown.sendEmail === true && (!expected.sendEmail || shown.email !== expected.email)) ||
      expected.prepaymentKopecks !== shown.prepaymentKopecks || expected.codKopecks !== shown.codKopecks ||
      expected.totalKopecks !== shown.totalKopecks || expected.senderPhone !== shown.senderPhone ||
      expected.fiscalIssue !== shown.fiscalIssue || hash(expected.fiscalItems) !== hash(shown.fiscalItems ?? null) ||
      (order.prepaymentReceivedAmount != null && exactKopecks(order.prepaymentReceivedAmount) !== expected.prepaymentKopecks)) return null;
  // The operator sees and confirms the amount on this same TTN button.
  // This is a manual attestation, not a bank verification or a transaction ID.
  const acceptedOrder = order.prepaymentReceivedAt ? order
    : markPrepaymentReceived(order, expected.prepaymentKopecks / 100, new Date(options.now ?? Date.now()).toISOString());
  return { order: acceptedOrder, preview: expected };
}

export async function checkLinkedCheckoutBeforeWaybill(accepted, {
  env = process.env, now = Date.now, claim = claimLinkedShiftOpen, verify = verifyLinkedCheckoutRegister,
  onDiagnostic = logLinkedShiftDiagnostic
} = {}) {
  const selected = rollout(env, now());
  if (!selected || accepted?.preview?.start !== selected.start) return safe('not_configured');
  if (linkedAdvancePaused(env)) return safe('advance_paused');
  if (env.MIVA_CHECKBOX_LINKED_AUTO_OPEN !== 'enabled') return verify({ config: selected.config, timeoutMs: 4400, onDiagnostic });
  const start = now();
  if (closeWindow(start)) return safe('shift_closing_window');
  const shift = linkedRegisterShiftKey(selected.registerRef, start);
  if (!shift) return safe('not_configured');
  const gate = () => {
    const time = now();
    const current = rollout(env, time);
    return env.MIVA_CHECKBOX_LINKED_AUTO_OPEN === 'enabled' && !closeWindow(time) && kyivDay(time) === shift.day &&
      current?.start === selected.start && current.registerRef === selected.registerRef && current.taxCode === selected.taxCode &&
      current.config.licenseKey === selected.config.licenseKey && current.config.cashierPin === selected.config.cashierPin &&
      current.config.cashRegisterId === selected.config.cashRegisterId;
  };
  const result = await verify({ config: selected.config, timeoutMs: 8000, onDiagnostic, autoOpen: {
    shiftId: shift.shiftId,
    acceptExistingOpenedAt: openedAt => fiscalDayMatches(openedAt, now()),
    acceptOpenedAt: openedAt => {
      const observed = typeof openedAt === 'string' ? Date.parse(openedAt) : NaN;
      const at = now();
      return fiscalDayMatches(openedAt, at) && observed >= start - 60_000 && kyivDay(observed) === shift.day;
    },
    beforeOpen: async () => {
      if (!gate()) return false;
      try { return (await claim(shift.claimKey))?.kind === 'claimed' && gate(); }
      catch { return false; }
    }
  } });
  if (result?.kind === 'register_ready' && !gate()) return safe(closeWindow(now()) ? 'shift_closing_window' : 'not_configured');
  return result;
}

function logLinkedShiftDiagnostic({ stage, reason, httpStatus, ttnLast4, ...diagnostic } = {}) {
  // Only fixed codes, masked TTN and bounded amount fields. Never log the full
  // payload, upstream error body, credentials, contacts, or receipt identifiers.
  if (!/^(?:advance_shift|preflight_shift|advance_probe|project_(?:setup|register|auth|advance|chain|post))$/u.test(stage ?? '') ||
      !/^[a-z][a-z0-9_]{0,60}$/u.test(reason ?? '')) return;
  const amounts = Object.fromEntries(['orderKopecks', 'advanceKopecks', 'expectedCodKopecks',
    'chainLeftKopecks', 'projectSentKopecks', 'returnedProjectKopecks'].filter(key =>
    Number.isSafeInteger(diagnostic[key]) && diagnostic[key] >= 0 && diagnostic[key] < 100_000_000_000
  ).map(key => [key, diagnostic[key]]));
  console.info('checkbox_linked_verification', JSON.stringify({ stage, reason,
    ...((Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) ? { httpStatus } : {}),
    ...(/^\d{4}$/u.test(ttnLast4 ?? '') ? { ttn: `…${ttnLast4}` } : {}), ...amounts,
    ...(reason === 'provider_waybill_amount_mismatch' ? { providerMessage: ETTN_AMOUNT_MISMATCH_MESSAGE } : {}) }));
}

export function holdsLinkedCheckboxReceipt(order) {
  const m = order?.checkboxDeliveryIntent;
  const start = dateMs(m?.start), time = dateMs(m?.preparedAt), created = dateMs(order?.createdAt);
  return Boolean(m?.version === 2 && m.state === 'linked_hold' && order.id === m.orderId && order.ttn === m.ttn &&
    TTN.test(m.ttn ?? '') && (UUID.test(m.registerRef ?? '') || FISCAL_NUMBER.test(m.registerRef ?? '')) &&
    SHA256.test(m.payloadHash ?? '') &&
    m.preparedAt === order.novaPoshtaCreatedAt && start !== null && time !== null && created !== null &&
    start <= created && created <= time && /^380\d{9}$/u.test(m.senderPhone ?? ''));
}

function checkoutPlan(order, senderPhone, taxCode, fiscalItems, sendEmail = false) {
  if (hasReceiptOrSettlement(order) || order.status !== ORDER_STATUSES.AWAITING_NOVAPAY || !order.prepaymentReceivedAt) return null;
  return buildCheckboxLinkedDeliveryPlan({ order, taxCode, senderPhone,
    receiptId: checkboxDeliveryAdvanceId(order.ttn), deliveryChannel: sendEmail ? 'email' : 'none',
    verifiedDeliveryContact: sendEmail ? order.email : undefined, fiscalItems });
}

export function planLinkedCheckout({ accepted, order, shipment, waybill }, { env = process.env, now = Date.now() } = {}) {
  const selected = rollout(env, now);
  if (!accepted || !selected || accepted.preview.start !== selected.start) return safe('not_selected');
  if (accepted.preview.fiscalIssue) return safe('not_eligible');
  const { fiscalItems } = accepted.preview;
  const preview = buildNewCheckboxDeliveryPreview({ previousOrder: accepted.order, order, shipment, waybill, fiscalItems });
  if (!preview || preview.blockers.some(blocker => !['prepayment_link_required', 'delivery_contact_missing'].includes(blocker))) {
    return safe('not_eligible');
  }
  const senderPhone = accepted.preview.senderPhone;
  const sendEmail = accepted.preview.sendEmail === true;
  if (sendEmail && (!order.email || order.email !== accepted.preview.email)) return safe('not_eligible');
  const plan = checkoutPlan(order, senderPhone, selected.taxCode, fiscalItems, sendEmail);
  if (!plan) return safe('not_eligible');
  return { kind: 'prepared', intent: { version: 2, state: 'linked_hold', orderId: order.id, ttn: order.ttn,
    preparedAt: preview.preparedAt, start: selected.start, registerRef: selected.registerRef,
    senderPhone, payloadHash: hash(plan), ...(sendEmail ? { sendEmail:true } : {}),
    ...(fiscalItems ? { fiscalItems, fiscalSourceHash: hash(order.itemsSummary) } : {}) } };
}

// The carrier and hold must already be saved. All uncertain fiscal operations
// remain reserved. Even an expired rollout never clears a hold or retries a POST.
export async function registerLinkedCheckout({ prepared, readOrder, lambdaEvent, recovery }, {
  env = process.env, now = Date.now, store,
  sendAdvance = createCheckboxAdvanceReceipt, readAdvance = readCheckboxAdvanceReceipt,
  sendProject = createCheckboxLinkedDeliveryProject, probeAdvance = probeCheckboxAdvanceReceipt,
  checkDuplicates = probeCheckboxRecovery, checkProjectDuplicates = probeCheckboxProjectRecovery,
  verifyRegister = verifyLinkedCheckoutRegister,
  onDiagnostic = logLinkedShiftDiagnostic
} = {}) {
  if (prepared?.kind !== 'prepared' || typeof readOrder !== 'function') return safe('not_selected');
  const { intent } = prepared;
  const selected = rollout(env, now());
  if (!selected || intent.start !== selected.start || intent.registerRef !== selected.registerRef) return safe('not_configured');
  if (!recovery && linkedAdvancePaused(env)) return safe('advance_paused');
  const recoveryActive = () => {
    if (!recovery) return true;
    if (recovery.automatic === true) return (env.CONTEXT === undefined || env.CONTEXT === 'production') &&
      kyivDay(now()) === recovery.day && now() >= recovery.due && now() < recovery.due + PROJECT_RETRY_MAX_MS &&
      !closeWindow(now());
    const current = selectedLinkedRecovery(env, now());
    return current?.ttn === intent.ttn && current.raw === recovery.raw &&
      current.projectRelation === recovery.projectRelation && !closeWindow(now());
  };
  const matchesGate = () => {
    const active = rollout(env, now());
    return recoveryActive() && active?.start === selected.start && active.taxCode === selected.taxCode &&
      active.config.cashRegisterId === selected.config.cashRegisterId &&
      active.config.cashRegisterFiscalNumber === selected.config.cashRegisterFiscalNumber &&
      active.config.licenseKey === selected.config.licenseKey && active.config.cashierPin === selected.config.cashierPin;
  };
  const loadPlan = async () => {
    if (!matchesGate()) return null;
    const order = await readOrder(intent.orderId);
    if (!holdsLinkedCheckboxReceipt(order) || hash(order.checkboxDeliveryIntent) !== hash(intent)) return null;
    if (intent.fiscalItems !== undefined && intent.fiscalSourceHash !== hash(order.itemsSummary ?? '')) return null;
    const plan = checkoutPlan(order, intent.senderPhone, selected.taxCode, intent.fiscalItems, intent.sendEmail === true);
    if (recovery) {
      if (!plan || plan.prepaymentKopecks !== recovery.prepaymentKopecks || plan.codKopecks !== recovery.codKopecks ||
          (!recovery.automatic && ![order.createdAt, order.prepaymentReceivedAt, intent.preparedAt].every(value =>
            dateMs(value) !== null && dateMs(value) <= now() && kyivDay(dateMs(value)) === recovery.day))) return null;
    }
    return plan && hash(plan) === intent.payloadHash ? plan : null;
  };
  let plan;
  try { plan = await loadPlan(); } catch { return safe('order_unverified'); }
  if (!plan) return safe('order_unverified');

  const journal = store ?? createCheckboxDeliveryLinkedAttemptStore({ lambdaEvent });
  const iso = () => new Date(now()).toISOString();
  const owner = { ttn: intent.ttn, orderId: intent.orderId, attemptId: recovery?.originalAttemptId ?? randomUUID() };
  let step;
  const beforeCreate = async () => {
    try { return Boolean(await loadPlan()) && matchesGate(); } catch { return false; }
  };
  const base = { plan, config: selected.config, beforeCreate, timeoutMs: 5500, onDiagnostic, now };

  let advance, advanceAlreadyRecorded = false, projectAlreadyReserved = false;
  if (recovery) {
    let previous;
    try { previous = await journal.read(intent.ttn); } catch { return safe('claim_unverified'); }
    const record = previous?.record;
    if (previous?.kind !== 'record' || !previous.etag || record?.orderId !== owner.orderId || record.attemptId !== owner.attemptId ||
        record.advanceId !== plan.receiptId) return safe('claim_unverified');
    if (record.state === 'created') return safe(!recovery.projectRelation || record.relationId === recovery.projectRelation
      ? 'created' : 'order_unverified');
    if (recovery.projectRelation) {
      const started = dateMs(record.projectStartedAt);
      if (record.state !== 'project_reserved' || record.projectRecoveryReservedAt || record.receiptId !== plan.receiptId ||
          record.relationId !== recovery.projectRelation || started === null || kyivDay(started) !== recovery.day ||
          (recovery.automatic && dateMs(record.projectRetryAfter) !== recovery.due) ||
          now() - started < PROJECT_RECOVERY_MIN_AGE_MS) return safe('project_recovery_unverified');
      try { advance = await probeAdvance(base); } catch { return safe('recovery_receipt_unverified'); }
      if (advance?.kind !== 'advance_confirmed' || advance.receiptId !== record.receiptId ||
          advance.relationId !== record.relationId) return safe('recovery_receipt_unverified');
      let checked;
      try { checked = await checkProjectDuplicates({ ...base, since: businessDayStart(now()), now,
        excludeReceiptId: advance.receiptId, advanceProof: advance }); }
      catch { return safe('recovery_history_unverified'); }
      if (checked?.kind === 'possible_existing_project') return safe(checked.kind);
      if (checked?.kind !== 'recovery_clear') return safe('recovery_history_unverified');
      if (!await beforeCreate()) return safe('order_unverified');
      try { step = await journal.reserveProjectRecovery({ ...owner, etag: previous.etag,
        reservedAt: iso(), relationId: advance.relationId }); }
      catch { return safe('claim_unverified'); }
      if (step?.kind !== 'project_recovery_reserved' || !step.etag) return safe('claim_unverified');
      advanceAlreadyRecorded = projectAlreadyReserved = true;
    } else {
      if (!['advance_reserved', 'advance_processing', 'advance_done'].includes(record.state)) return safe('project_unknown');
      try { advance = await probeAdvance(base); } catch { return safe('recovery_receipt_unverified'); }
      if (advance?.kind === 'advance_pending') return safe('advance_pending');
      if (!['advance_absent', 'advance_confirmed'].includes(advance?.kind) || advance.receiptId !== plan.receiptId) return safe('recovery_receipt_unverified');
      if (advance.kind === 'advance_absent' && (record.state !== 'advance_reserved' || record.advanceRecoveryReservedAt)) return safe('advance_unknown');
      if (record.state === 'advance_done' && record.relationId !== advance.relationId) return safe('recovery_receipt_unverified');
      let checked;
      try { checked = await checkDuplicates({ ...base, since: businessDayStart(now()), now,
        excludeReceiptId: advance.kind === 'advance_confirmed' ? advance.receiptId : undefined }); }
      catch { return safe('recovery_history_unverified'); }
      if (['possible_existing_project', 'possible_existing_receipt'].includes(checked?.kind)) return safe(checked.kind);
      if (checked?.kind !== 'recovery_clear') return safe('recovery_history_unverified');
      if (advance.kind === 'advance_absent') {
        if (linkedAdvancePaused(env)) return safe('advance_paused');
        const readiness = await verifyRegister({ config: selected.config, timeoutMs: base.timeoutMs, onDiagnostic,
          acceptShiftOpenedAt: openedAt => fiscalDayMatches(openedAt, now()) });
        if (readiness?.kind !== 'register_ready') return safe(readiness?.kind ?? 'shift_unverified');
        if (!await beforeCreate()) return safe('order_unverified');
        try { step = await journal.reserveAdvanceRecovery({ ...owner, etag: previous.etag, reservedAt: iso() }); }
        catch { return safe('claim_unverified'); }
        if (step?.kind !== 'recovery_reserved' || !step.etag) return safe('claim_unverified');
        advance = null;
      } else {
        step = previous;
        advanceAlreadyRecorded = record.state === 'advance_done';
      }
    }
  } else {
    try { step = await journal.claimAdvance({ ...owner, startedAt: iso() }); }
    catch { return safe('claim_unverified'); }
    if (step?.kind !== 'claimed' || !step.etag) return safe(step?.kind === 'already_claimed' ? 'already_claimed' : 'claim_unverified');
  }
  if (!advance) {
    if (linkedAdvancePaused(env)) return safe('advance_paused');
    try { advance = await sendAdvance({ ...base,
      acceptShiftOpenedAt: (recovery || env.MIVA_CHECKBOX_LINKED_AUTO_OPEN === 'enabled')
        ? openedAt => fiscalDayMatches(openedAt, now()) : undefined,
      // Complete a checkout started before 23:25, but do not begin an advance
      // as the 23:30 auto-close approaches. The deferred link can still finish.
      beforeCreate: async () => !linkedAdvancePaused(env) && await beforeCreate() && !linkedAdvancePaused(env) &&
        (env.MIVA_CHECKBOX_LINKED_AUTO_OPEN !== 'enabled' || !closeWindow(now(), 29))
    }); } catch { return safe('advance_unknown'); }
  }
  if (['not_configured', 'invalid_project', 'invalid_plan', 'register_unverified', 'auth_failed', 'shift_unverified', 'shift_stale', 'tax_unverified', 'not_sent'].includes(advance?.kind)) {
    return safe(advance.kind);
  }
  if (advance?.kind === 'advance_pending' && advance.receiptId === plan.receiptId) {
    try { step = await journal.markAdvanceProcessing({ ...owner, etag: step.etag, receiptId: advance.receiptId, observedAt: iso() }); }
    catch { return safe('advance_unknown'); }
    if (step?.kind !== 'advance_processing' || !step.etag) return safe('advance_unknown');
    // Bounded follow-up reads in the interactive handler. Never re-send an
    // advance, even if the status still has not arrived.
    try { advance = await readAdvance({ ...base, waitForPending: true }); } catch { return safe('advance_pending'); }
    if (advance?.kind !== 'advance_confirmed') return safe('advance_pending');
  }
  if (advance?.kind !== 'advance_confirmed' || advance.receiptId !== plan.receiptId || !RELATION.test(advance.relationId ?? '')) return safe('advance_unknown');
  if (!advanceAlreadyRecorded) {
    try { step = await journal.confirmAdvance({ ...owner, etag: step.etag,
      receiptId: advance.receiptId, relationId: advance.relationId, confirmedAt: iso() }); }
    catch { return safe('advance_confirmed_project_not_sent'); }
    if (step?.kind !== 'advance_done' || !step.etag) return safe('advance_confirmed_project_not_sent');
  }

  try { if (!await loadPlan()) return safe('advance_confirmed_project_not_sent'); }
  catch { return safe('advance_confirmed_project_not_sent'); }
  if (!projectAlreadyReserved) {
    try { step = await journal.claimProject({ ...owner, etag: step.etag, startedAt: iso() }); }
    catch { return safe('advance_confirmed_project_not_sent'); }
    if (step?.kind !== 'project_claimed' || !step.etag) return safe('advance_confirmed_project_not_sent');
  }
  let project;
  try { project = await sendProject({ ...base, advanceProof: advance }); }
  catch { return safe('project_unknown'); }
  if (project?.kind === 'project_amount_rejected') return safe('project_amount_rejected');
  if (!recovery && project?.kind === 'project_rate_limited' && project.receiptId === advance.receiptId &&
      Number.isFinite(project.retryAfterMs) && project.retryAfterMs >= 0 && project.retryAfterMs <= PROJECT_RETRY_MAX_MS) {
    const time = now();
    const due = time + Math.max(PROJECT_RETRY_COOLDOWN_MS, project.retryAfterMs);
    if (kyivDay(time) === kyivDay(due) && !closeWindow(due)) {
      try {
        const queued = await journal.queueProjectRetry({ ...owner, etag: step.etag, day: kyivDay(time),
          retryAfter: new Date(due).toISOString() });
        if (queued?.kind === 'project_retry_queued') return safe('project_retry_queued');
      } catch { /* Leave the reserved case for review; do not resend. */ }
    }
  }
  if (['not_configured', 'invalid_project', 'invalid_plan', 'register_unverified', 'auth_failed', 'chain_unverified', 'shift_unverified', 'not_sent'].includes(project?.kind)) {
    return { kind: 'advance_confirmed_project_not_sent', reason: project.kind };
  }
  if (project?.kind !== 'created' || project.ttn !== owner.ttn || project.receiptId !== advance.receiptId ||
      project.relationId !== advance.relationId || !UUID.test(project.projectId ?? '')) return safe('project_unknown');
  try {
    const completed = await journal.confirmProject({ ...owner, etag: step.etag, projectId: project.projectId, createdAt: iso() });
    return safe(completed?.kind === 'created' ? 'created' : 'project_unknown');
  } catch { return safe('project_unknown'); }
}

export async function recoverLinkedCheckout({ readOrder, lambdaEvent }, options = {}) {
  const { env = process.env, now = Date.now } = options;
  const recovery = selectedLinkedRecovery(env, now());
  if (!recovery) return safe('not_selected');
  if (typeof readOrder !== 'function') return safe('order_unverified');
  const store = options.store ?? createCheckboxDeliveryLinkedAttemptStore({ lambdaEvent });
  const previous = await store.read(recovery.ttn);
  if (previous?.kind !== 'record' || !previous.record || !ORDER_ID.test(previous.record.orderId)) return safe('claim_unverified');
  const order = await readOrder(previous.record.orderId);
  if (!holdsLinkedCheckboxReceipt(order) || order.ttn !== recovery.ttn) return safe('order_unverified');
  return registerLinkedCheckout({ prepared: { kind: 'prepared', intent: order.checkboxDeliveryIntent }, readOrder, lambdaEvent,
    recovery: { ...recovery, originalAttemptId: previous.record.attemptId } }, { ...options, store });
}

// Consider one due project per scheduled run. The index cannot authorize a
// write. A saved throttle, current active order, existing fiscal advance,
// project absence and a fresh conditional reservation are all required.
export async function retryRateLimitedLinkedProject({ readOrder, lambdaEvent }, options = {}) {
  const { env = process.env, now = Date.now } = options;
  const time = now();
  if ((env.CONTEXT !== undefined && env.CONTEXT !== 'production') || !rollout(env, time) ||
      closeWindow(time) || typeof readOrder !== 'function') return safe('not_selected');
  const store = options.store ?? createCheckboxDeliveryLinkedAttemptStore({ lambdaEvent });
  const day = kyivDay(time);
  const candidates = await store.listProjectRetries(day);
  // Rotate through the small daily index so an unverified case doesn't keep
  // later candidates from getting the next scheduled slot.
  const start = Math.floor(time / 300_000) % (candidates.length || 1);
  const offset = performance.now() + 4500;
  for (let i = 0; i < candidates.length && i < 16 && performance.now() < offset; i++) {
    const ttn = candidates[(start + i) % candidates.length];
    if (!TTN.test(ttn)) continue;
    const current = await store.read(ttn);
    const record = current?.record;
    const due = dateMs(record?.projectRetryAfter);
    if (current?.kind !== 'record' || record?.state !== 'project_reserved' || record.projectRecoveryReservedAt ||
        due === null || due > time || time >= due + PROJECT_RETRY_MAX_MS || !ORDER_ID.test(record.orderId) ||
        !RELATION.test(record.relationId)) continue;
    const order = await readOrder(record.orderId);
    if (!holdsLinkedCheckboxReceipt(order) || order.ttn !== ttn) continue;
    const sum = amounts(order);
    if (!sum) continue;
    return registerLinkedCheckout({ prepared: { kind: 'prepared', intent: order.checkboxDeliveryIntent },
      readOrder, lambdaEvent, recovery: { ...sum, automatic: true, day, due,
        projectRelation: record.relationId, originalAttemptId: record.attemptId } }, { ...options, store });
  }
  return safe('not_selected');
}

const MESSAGES = {
  advance_paused: 'Автофіскалізація авансу на паузі. Для цієї ТТН бот не створив авансовий чек і проєкт на залишок; опрацюйте їх у Checkbox вручну.',
  not_eligible: 'Дані картки не підійшли для пов’язаних чеків. Чек авансу й проєкт не створювали.',
  not_configured: 'Касу або запуск не налаштовано. Чек авансу й проєкт не створювали.',
  order_unverified: 'Збережена картка не збігається з підтвердженою. Чек не запитували.',
  claim_unverified: 'Не підтверджено захист від дубля. Ця спроба чек не надсилала.',
  already_claimed: 'Для цієї ТТН уже є спроба. Повторно чек не надсилали.',
  invalid_project: 'Дані чека некоректні. Чек не запитували.',
  invalid_plan: 'Дані чека некоректні. Чек не запитували.',
  register_unverified: 'Checkbox не підтвердив потрібну робочу касу. Чек не запитували.',
  shift_unverified: 'Checkbox не підтвердив відкриту зміну на потрібній касі. Чек не запитували.',
  shift_closing_window: 'Checkbox закриває денну зміну. Спробуйте після 00:05 за Києвом.',
  shift_stale: 'Checkbox не підтвердив зміну поточного дня. Перевірте, чи закрилася попередня зміна; чек не запитували.',
  shift_open_not_sent: 'Відкриття зміни вже запитували або не підтверджено захист від повтору. Перевірте стан каси в Checkbox.',
  shift_open_pending: 'Checkbox ще не підтвердив відкриття зміни. Повторний запит на відкриття не надсилали.',
  shift_open_unverified: 'Не вдалося підтвердити відкриття зміни. Перевірте касу в Checkbox; запит не повторювали.',
  shift_open_failed: 'Checkbox не відкрив зміну. Перевірте підпис касира та стан робочої каси. Запит не повторювали.',
  tax_unverified: 'На відкритій зміні не підтверджено налаштовану податкову ставку. Чек не запитували.',
  auth_failed: 'Checkbox не підтвердив вхід касира. Чек не запитували.',
  not_sent: 'Налаштування змінилися до запиту. Чек не запитували.',
  advance_unknown: 'Статус чека авансу невідомий. Проєкт на залишок не запитували. Не повторюйте чек до перевірки в Checkbox.',
  advance_pending: 'Checkbox ще не підтвердив фіскалізацію авансу. Проєкту на залишок поки немає. Не пробивайте аванс повторно.',
  advance_confirmed_project_not_sent: 'Аванс фіскалізовано, але проєкт на залишок не надіслано. Не пробивайте аванс повторно.',
  project_retry_queued: 'Аванс фіскалізовано. Доставка тимчасово обмежила запити; бот спробує прив’язати залишок після паузи. Не дублюйте аванс.',
  project_amount_rejected: 'Аванс фіскалізовано. Checkbox відхилив проєкт: сума контролю оплати в ТТН не збігається із сумою чека. Звірте залишок у Новій пошті та «Доставці». Автоматичного повтору не буде; аванс не дублюйте.',
  project_unknown: 'Аванс фіскалізовано, статус проєкту на залишок невідомий. Не дублюйте; звірте цю ТТН у Checkbox → Доставка.',
  created: 'Аванс фіскалізовано. Проєкт на залишок прив’язано до ТТН. Фінальний чек — після вручення; зараз його ще не підтверджено.'
};

export function linkedCheckoutNotice(result) {
  return MESSAGES[result?.kind] ? `🧾 <b>Checkbox Delivery:</b> ${MESSAGES[result.kind]}` : '';
}
