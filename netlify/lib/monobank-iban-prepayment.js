import { createHash } from 'node:crypto';
import { exactKopecks } from './exact-kopecks.js';
import { ORDER_STATUSES } from './order-core.js';
import { parseUniqueJson } from './parse-unique-json.js';

const CLIENT_INFO_URL = 'https://api.monobank.ua/personal/client-info';
const STATEMENT_URL = 'https://api.monobank.ua/personal/statement/';
const MAX_ORDER_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_STATEMENT_ROWS = 500;
const MAX_MONOBANK_BYTES = 1024 * 1024;
const MAX_CLIENT_INFO_ACCOUNTS = 500;
const REQUEST_TIMEOUT_MS = 8_000;
const OPAQUE_ID = /^[A-Za-z0-9_+/-][A-Za-z0-9_.:/+=-]{0,119}$/u;
const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const ACTOR_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,119}$/u;
const TOKEN = /^[A-Za-z0-9_.~+/=-]{16,512}$/u;
const ELIGIBLE_ORDER_STATUSES = new Set([
  ORDER_STATUSES.AWAITING_PREPAYMENT,
  ORDER_STATUSES.READY_TO_SHIP,
  ORDER_STATUSES.AWAITING_NOVAPAY
]);

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

export class MonobankIbanPrepaymentError extends Error {
  constructor(code) {
    super(code);
    this.name = 'MonobankIbanPrepaymentError';
    this.code = code;
  }
}

function fail(suffix) {
  throw new MonobankIbanPrepaymentError(`monobank_statement_${suffix}`);
}

function failAccount(suffix) {
  throw new MonobankIbanPrepaymentError(`monobank_account_${suffix}`);
}

function parseTime(value) {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u)) return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  const canonical = value.length === 20 ? `${value.slice(0, -1)}.000Z` : value;
  return new Date(parsed).toISOString() === canonical ? parsed : NaN;
}

function abandon(body) {
  try { Promise.resolve(body?.cancel()).catch(() => {}); } catch { /* Do not surface remote errors. */ }
}

async function readMonobankJson(response) {
  const contentType = response.headers.get('content-type');
  const contentLength = response.headers.get('content-length');
  if (!/^application\/json(?:\s*;|$)/iu.test(contentType || '') ||
      (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) > MAX_MONOBANK_BYTES)) ||
      typeof response.body?.getReader !== 'function') {
    abandon(response.body);
    throw new Error('monobank_invalid_response');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error('monobank_invalid_response');
      bytes += value.byteLength;
      if (bytes > MAX_MONOBANK_BYTES) throw new Error('monobank_invalid_response');
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
    complete = true;
    return parseUniqueJson(json);
  } finally {
    if (!complete) abandon(reader);
    reader.releaseLock();
  }
}

function monobankGetOptions(statementToken) {
  return {
    method: 'GET',
    headers: { 'X-Token': statementToken, Accept: 'application/json' },
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  };
}

function ukrainianIban(value) {
  if (typeof value !== 'string' || value.length > 80) return null;
  const iban = value.replace(/[ \t\r\n\u00a0\u202f]/gu, '').toUpperCase();
  if (!/^UA\d{27}$/u.test(iban)) return null;
  const checkDigits = Number(iban.slice(2, 4));
  if (checkDigits < 2 || checkDigits > 98) return null;
  // ISO 13616: move UA and check digits to the end; U=30 and A=10.
  return BigInt(`${iban.slice(4)}3010${iban.slice(2, 4)}`) % 97n === 1n ? iban : null;
}

function ibanFingerprint(iban) {
  return createHash('sha256').update(iban, 'ascii').digest('hex');
}

function configuredIbanFingerprint(value) {
  if (typeof value !== 'string' || value.length > 80) return null;
  const [, digest] = value.match(/^sha256:([a-f0-9]{64})$/u) ?? [];
  if (digest && value.length === 71) return digest;
  const iban = ukrainianIban(value);
  return iban ? ibanFingerprint(iban) : null;
}

/** Use the explicitly configured FOP IBAN or its SHA-256 fingerprint to obtain a statement account ID.
 * This is one authenticated, read-only client-info request, not a balance
 * lookup or account listing exposed to operators. Ignore jars and never use
 * a default account, a partial IBAN, or the only FOP row as a fallback.
 */
export async function resolveMonobankFopAccountId(input = {}, { fetchImpl = globalThis.fetch } = {}) {
  const { statementToken, fopIban } = record(input) ? input : {};
  const fingerprint = configuredIbanFingerprint(fopIban);
  if (!matches(statementToken, TOKEN) || !fingerprint || typeof fetchImpl !== 'function') {
    failAccount('not_configured');
  }

  let response;
  try { response = await fetchImpl(CLIENT_INFO_URL, monobankGetOptions(statementToken)); }
  catch { failAccount('unavailable'); }
  if (response?.status !== 200 || response.redirected) {
    abandon(response?.body);
    failAccount(response?.status === 429 ? 'rate_limited' : 'unavailable');
  }

  let payload;
  try { payload = await readMonobankJson(response); } catch { failAccount('unavailable'); }
  if (!record(payload) || (!('accounts' in payload) && !('managedClients' in payload)) ||
      (payload.accounts !== undefined && !Array.isArray(payload.accounts)) ||
      (payload.managedClients !== undefined && !Array.isArray(payload.managedClients))) {
    failAccount('unavailable');
  }

  const managed = payload.managedClients ?? [];
  if (managed.length > MAX_CLIENT_INFO_ACCOUNTS ||
      managed.some((client) => !record(client) || !Array.isArray(client.accounts))) {
    failAccount('unavailable');
  }

  const accounts = [];
  for (const list of [payload.accounts ?? [], ...managed.map((client) => client.accounts)]) {
    if (list.length + accounts.length > MAX_CLIENT_INFO_ACCOUNTS || list.some((row) => !record(row))) {
      failAccount('unavailable');
    }
    accounts.push(...list);
  }
  const matching = accounts.filter((row) => {
    const bankIban = ukrainianIban(row.iban);
    return bankIban && ibanFingerprint(bankIban) === fingerprint;
  });
  if (matching.length > 1) failAccount('ambiguous');
  const [target] = matching;
  if (!target || target.type !== 'fop' || target.currencyCode !== 980) failAccount('not_found');
  if (!matches(target.id, OPAQUE_ID) || target.id === '0') failAccount('unavailable');
  if (accounts.some((row) => row !== target && row.id === target.id)) failAccount('ambiguous');
  return target.id;
}

/**
 * Read one configured Monobank Personal API account statement to corroborate
 * a posted UAH credit. StatementItem has no authoritative payment-channel or
 * MIVA order field: authenticated staff must independently attest that this
 * reference was an IBAN advance for this order, through a staff-only workflow.
 * Neither descriptions, counterparty data, nor matching amount alone are
 * proof of IBAN provenance/order ownership. Never accept this attestation from
 * a customer, a bank memo, or a public callback. The caller must enforce a
 * durable reservation on returned transactionId, regardless of reference.
 *
 * Caller supplies MONOBANK_STATEMENT_TOKEN and MONOBANK_STATEMENT_ACCOUNT_ID
 * from distinct server-side configuration, never the acquired merchant
 * token, a customer's input, or the default "0" account. The only network
 * action is an HTTPS GET; it reads no more than 30 days and never retries.
 * No response balances, customer details, raw errors or secrets are returned.
 * See https://api.monobank.ua/docs/index.html and /docs/corporate.html.
 */
export async function verifyMonobankIbanPrepayment(input = {}, { fetchImpl = globalThis.fetch } = {}) {
  if (!record(input)) fail('order_ineligible');
  const { order, reference, statementToken, statementAccountId, operatorAttestation,
    now = new Date().toISOString() } = input;
  if (!matches(statementToken, TOKEN) || !matches(statementAccountId, OPAQUE_ID) ||
      statementAccountId === '0' || typeof fetchImpl !== 'function') {
    fail('not_configured');
  }
  if (!matches(reference, OPAQUE_ID)) fail('reference_invalid');

  const nowMs = parseTime(now);
  const createdMs = parseTime(order?.createdAt);
  const amountKopecks = exactKopecks(order?.prepaymentAmount);
  const totalKopecks = exactKopecks(order?.totalAmount);
  const codKopecks = exactKopecks(order?.codAmount);
  if (!record(order) || !matches(order.id, ORDER_ID) || order.prepaymentSource !== 'monobank_iban' ||
      !ELIGIBLE_ORDER_STATUSES.has(order.status) || order.cancelledAt || order.closedAt ||
      order.receiptNumber || order.receiptCreatedAt || order.checkboxDelivery || order.fiscalReceipt ||
      order.novaPayReceivedAt || order.novaPaySettledAt || order.novaPayTransactionId ||
      !Number.isSafeInteger(amountKopecks) || amountKopecks <= 0 ||
      !Number.isSafeInteger(codKopecks) || codKopecks <= 0 ||
      !Number.isSafeInteger(totalKopecks) || totalKopecks - amountKopecks !== codKopecks ||
      !Number.isFinite(nowMs) || !Number.isFinite(createdMs) || createdMs <= 0 ||
      nowMs - createdMs <= 0 || nowMs - createdMs > MAX_ORDER_AGE_MS) {
    fail('order_ineligible');
  }
  const from = Math.floor(createdMs / 1000);
  const to = Math.floor(nowMs / 1000);
  if (from >= to) fail('order_ineligible');

  const attestedMs = parseTime(operatorAttestation?.confirmedAt);
  if (!record(operatorAttestation) || operatorAttestation.orderId !== order.id ||
      operatorAttestation.accountId !== statementAccountId || operatorAttestation.reference !== reference ||
      operatorAttestation.amountKopecks !== amountKopecks || operatorAttestation.source !== 'monobank_iban' ||
      operatorAttestation.confirmed !== true || !matches(operatorAttestation.confirmedBy, ACTOR_ID) ||
      !Number.isFinite(attestedMs) || attestedMs < createdMs || attestedMs > nowMs) {
    fail('review_required');
  }

  // Capture primitive bindings before the asynchronous authenticated read.
  const orderId = order.id;
  const existingTransactionId = order.prepaymentTransactionId;
  const reviewedBy = operatorAttestation.confirmedBy;
  const url = `${STATEMENT_URL}${encodeURIComponent(statementAccountId)}/${from}/${to}`;
  let response;
  try {
    response = await fetchImpl(url, monobankGetOptions(statementToken));
  } catch {
    fail('unavailable');
  }
  if (response?.status !== 200 || response.redirected) {
    abandon(response?.body);
    fail(response?.status === 429 ? 'rate_limited' : 'unavailable');
  }

  let rows;
  try { rows = await readMonobankJson(response); } catch { fail('unavailable'); }
  if (!Array.isArray(rows) || rows.length > MAX_STATEMENT_ROWS) fail('unavailable');
  // A full page may be truncated; do not conclude the reference is unique.
  if (rows.length === MAX_STATEMENT_ROWS) fail('incomplete');
  let match;
  for (const row of rows) {
    if (!record(row) || !matches(row.id, OPAQUE_ID) ||
        (row.receiptId !== undefined && row.receiptId !== null && row.receiptId !== '' &&
          !matches(row.receiptId, OPAQUE_ID))) {
      fail('unavailable');
    }
    if (row.id === reference || row.receiptId === reference) {
      if (match) fail('ambiguous');
      match = row;
    }
  }
  if (!match) fail('not_found');
  if (rows.some((row) => row !== match && row.id === match.id)) fail('ambiguous');
  if (match.hold !== false) fail('not_posted');
  if (!Number.isSafeInteger(match.time) || match.time < Math.ceil(createdMs / 1000) ||
      match.time > to || match.time * 1000 > attestedMs || match.currencyCode !== 980 ||
      match.amount !== amountKopecks || match.operationAmount !== amountKopecks ||
      (existingTransactionId && existingTransactionId !== match.id)) {
    fail('mismatch');
  }

  return Object.freeze({
    orderId, accountId: statementAccountId, transactionId: match.id, amountKopecks,
    currency: 'UAH', direction: 'credit', status: 'completed', source: 'monobank_iban', confirmed: true,
    receivedAt: new Date(match.time * 1000).toISOString(),
    verifiedAt: new Date(nowMs).toISOString(),
    reviewedBy
  });
}
