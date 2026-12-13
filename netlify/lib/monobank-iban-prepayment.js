import { createHash } from 'node:crypto';
import { exactKopecks } from './exact-kopecks.js';
import { monobankPrepaymentWindow } from './monobank-prepayment-window.js';
import { ORDER_STATUSES } from './order-core.js';
import { parseUniqueJson } from './parse-unique-json.js';

const CLIENT_INFO_URL = 'https://api.monobank.ua/personal/client-info';
const STATEMENT_URL = 'https://api.monobank.ua/personal/statement/';
const MAX_STATEMENT_ROWS = 500;
const MAX_MONOBANK_BYTES = 1024 * 1024;
const MAX_CLIENT_INFO_ACCOUNTS = 500;
const REQUEST_TIMEOUT_MS = 8_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const KYIV_DATE = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit'
});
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

function validateStatementConfig(statementToken, statementAccountId, fetchImpl) {
  if (!matches(statementToken, TOKEN) || !matches(statementAccountId, OPAQUE_ID) ||
      statementAccountId === '0' || typeof fetchImpl !== 'function') fail('not_configured');
}

function statementOrderBounds(order, nowMs) {
  const createdMs = parseTime(order?.createdAt);
  const window = monobankPrepaymentWindow(createdMs, nowMs);
  const amountKopecks = exactKopecks(order?.prepaymentAmount);
  const totalKopecks = exactKopecks(order?.totalAmount);
  const codKopecks = exactKopecks(order?.codAmount);
  if (!record(order) || !matches(order.id, ORDER_ID) || order.prepaymentSource !== 'monobank_iban' ||
      !ELIGIBLE_ORDER_STATUSES.has(order.status) || order.cancelledAt || order.closedAt ||
      order.receiptNumber || order.receiptCreatedAt || order.checkboxDelivery || order.fiscalReceipt ||
      order.novaPayReceivedAt || order.novaPaySettledAt || order.novaPayTransactionId ||
      !Number.isSafeInteger(amountKopecks) || amountKopecks <= 0 ||
      !Number.isSafeInteger(codKopecks) || codKopecks <= 0 ||
      !Number.isSafeInteger(totalKopecks) || totalKopecks - amountKopecks !== codKopecks || !window) {
    fail('order_ineligible');
  }
  return { ...window, createdMs, amountKopecks };
}

async function readStatementRows({ statementAccountId, statementToken, from, to }, fetchImpl) {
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
  return rows;
}

function hasStatementRowIdentity(row) {
  return record(row) && matches(row.id, OPAQUE_ID) &&
    (row.receiptId === undefined || row.receiptId === null || row.receiptId === '' || matches(row.receiptId, OPAQUE_ID));
}

function matchesStatementCredit(row, { from, to, amountKopecks, existingTransactionId }) {
  return Number.isSafeInteger(row.time) && row.time >= from && row.time <= to && row.currencyCode === 980 &&
    row.amount === amountKopecks && row.operationAmount === amountKopecks &&
    (!existingTransactionId || existingTransactionId === row.id);
}

function normalizedFullPayerName(name) {
  if (typeof name !== 'string' || name.length < 3 || name.length > 200) return null;
  const normalized = name.normalize('NFC').replace(/[\u2019\u02bc]/gu, "'")
    .replace(/[ \t\u00a0\u202f]+/gu, ' ').replace(/^ | $/gu, '');
  const words = normalized.split(' ');
  const fullNameWord = /^\p{L}[\p{L}\p{M}]*(?:['-]\p{L}[\p{L}\p{M}]*)*$/u;
  return words.length >= 2 && words.length <= 8 && words.every((word) => fullNameWord.test(word))
    ? normalized.toLocaleLowerCase('uk-UA') : null;
}

function repairBankLatinI(word) {
  // The statement returned a Latin I inside an otherwise Cyrillic name.
  // Don't transliterate all-Latin words or substitute any other letters.
  return /^[\p{Script=Cyrillic}\p{M}Ii'-]+$/u.test(word) && /\p{Script=Cyrillic}/u.test(word)
    ? word.replace(/[Ii]/g, letter => letter === 'I' ? 'І' : 'і')
    : word;
}

function matchesNormalizedCandidatePayer(payer, cardName) {
  if (payer === cardName) return true;
  const card = cardName.split(' ');
  const bank = payer.split(' ');
  if (card.length !== 2) return false;
  // Only ignore a recognizable trailing patronymic if the card has just
  // surname and given name. Never drop an arbitrary word or fuzzy-match.
  if (bank.length !== 2 && !(bank.length === 3 &&
      /^[\p{Script=Cyrillic}'-]+(?:івна|ївна|ович|евич|євич)$/u.test(bank[2]))) return false;
  return (bank[0] === card[0] && bank[1] === card[1]) || (bank[0] === card[1] && bank[1] === card[0]);
}

function matchesCandidatePayer(bankName, cardName, { repairLatinI = true } = {}) {
  const payer = normalizedFullPayerName(bankName);
  if (!payer) return false;
  if (matchesNormalizedCandidatePayer(payer, cardName)) return true;
  if (!repairLatinI || !payer.includes('i')) return false;
  const repaired = payer.split(' ').map(repairBankLatinI).join(' ');
  return repaired !== payer && matchesNormalizedCandidatePayer(repaired, cardName);
}

function restrictToKyivDate({ from, to }, paymentDate) {
  if (!matches(paymentDate, /^\d{4}-\d{2}-\d{2}$/u)) fail('date_invalid');
  const dayMs = parseTime(`${paymentDate}T00:00:00.000Z`);
  if (!Number.isFinite(dayMs) || dayMs <= 0 || paymentDate.slice(0, 4) === '9999') fail('date_invalid');
  const dayAt = (seconds) => KYIV_DATE.format(seconds * 1000);
  if (paymentDate < dayAt(from) || paymentDate > dayAt(to)) fail('date_outside_window');
  const nextDate = new Date(dayMs + DAY_MS).toISOString().slice(0, 10);
  // Find the first bank second on each Kyiv date. This handles both 23-
  // and 25-hour days without assuming a fixed Ukraine/UTC offset.
  const lowerBound = (day) => {
    let low = from;
    let high = to + 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (dayAt(middle) < day) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const start = lowerBound(paymentDate);
  const end = lowerBound(nextDate) - 1;
  if (start >= end) fail('date_outside_window');
  return { from: start, to: end };
}

function requireCandidateRow(row) {
  if (!hasStatementRowIdentity(row) || !Number.isSafeInteger(row.time) || row.time <= 0 ||
      typeof row.hold !== 'boolean' || !Number.isSafeInteger(row.amount) ||
      !Number.isSafeInteger(row.operationAmount) || !Number.isSafeInteger(row.currencyCode) ||
      (row.counterName != null && typeof row.counterName !== 'string')) fail('unavailable');
}

const PROBE_CLOCKS = ['Europe/Kyiv', 'Europe/Berlin'].map(timeZone => new Intl.DateTimeFormat('sv-SE', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}));

function diagnosticNameField(value, cardName) {
  if (value == null || (typeof value === 'string' && !value.trim())) return 'absent';
  if (typeof value !== 'string' || value.length > 1000) return 'unreadable';
  if (matchesCandidatePayer(value, cardName, { repairLatinI: false })) return 'exact';
  const text = value.normalize('NFC').replace(/[‘’ʼ`]/gu, "'")
    .replace(/[‐‑‒–—−]/gu, '-').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('uk-UA');
  const undecorated = text.replace(/^(?:фоп|фізична особа-підприємець)[: ]+/u, '')
    .replace(/^[«"“](.+)[»"”]$/u, '$1')
    .replace(/(?<=\p{L})[,;]\s+(?=\p{L})/gu, ' ');
  if (matchesCandidatePayer(undecorated, cardName, { repairLatinI: false })) return 'decorated';
  const terms = new Set(text.match(/\p{L}[\p{L}\p{M}]*(?:['-]\p{L}[\p{L}\p{M}]*)*/gu));
  if (!terms.size) return 'unreadable';
  const [first, second] = cardName.split(' ');
  if (terms.has(first) && terms.has(second) && first !== second) return 'both_words';
  return terms.has(first) || terms.has(second) ? 'one_word' : 'no_words';
}

// Do not return name fragments or send raw financial data to Telegram. These
// transformations are for diagnosing mismatches; they grant no name match.
function diagnosticCounterNameDifference(value, cardName) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const [first, second, ...rest] = cardName.split(' ');
  if (rest.length || first === second) return null;
  const words = value.normalize('NFC').replace(/[‘’ʼ`]/gu, "'").replace(/[‐‑‒–—−]/gu, '-')
    .match(/\p{L}[\p{L}\p{M}]*(?:['-]\p{L}[\p{L}\p{M}]*)*/gu) ?? [];
  const lower = word => word.toLocaleLowerCase('uk-UA');
  const formatted = words.map(lower);
  const exactFirst = formatted.includes(first);
  const exactSecond = formatted.includes(second);
  if (exactFirst === exactSecond) return null;
  const spelling = exactFirst ? second : first;
  const latinI = word => lower(repairBankLatinI(word));
  const letterLike = new Map(Object.entries({
    A: 'А', a: 'а', B: 'В', C: 'С', c: 'с', E: 'Е', e: 'е', H: 'Н', I: 'І', i: 'і',
    K: 'К', k: 'к', M: 'М', O: 'О', o: 'о', P: 'Р', p: 'р', T: 'Т', X: 'Х', x: 'х', Y: 'У', y: 'у'
  }));
  const lookalikes = word => /\p{Script=Cyrillic}/u.test(word)
    ? lower([...word].map(char => letterLike.get(char) || char).join('')) : lower(word);
  const diff = (left, right) => {
    if (left === right) return 0;
    if (Math.abs(left.length - right.length) > 1 || Math.min(left.length, right.length) < 3) return 2;
    if (left.length === right.length) return [...left].filter((letter, index) => letter !== right[index]).length;
    const [long, short] = left.length > right.length ? [left, right] : [right, left];
    return [...long].some((_, index) => long.slice(0, index) + long.slice(index + 1) === short) ? 1 : 2;
  };
  const languageI = word => lower(word).replace(/[іи]/gu, 'і');
  let kind;
  if (words.some(word => latinI(word) === spelling)) kind = 'latin_i';
  else if (words.some(word => lookalikes(word) === spelling)) kind = 'mixed_script';
  else if (words.some(word => languageI(word) === languageI(spelling))) kind = 'language_i';
  else if ([...spelling].length >= 3 && formatted.includes([...spelling][0])) kind = 'initial';
  else if (formatted.some(word => diff(word, spelling) === 1)) kind = 'single_edit';
  else if (formatted.some(word => {
    if (word.length !== spelling.length || word.length < 4) return false;
    return [...word].some((_, i) => word.slice(0, i) + (word[i + 1] ?? '') + word[i] + word.slice(i + 2) === spelling);
  })) kind = 'adjacent_swap';
  else kind = 'unknown';
  return Object.freeze({ exactWord: exactFirst ? 1 : 2, kind });
}

/** Staff-only caller: diagnose the already scoped order/day, never return individual rows or attest another payment. */
export async function diagnoseMonobankIbanPrepaymentCandidate(input = {}, { fetchImpl = globalThis.fetch } = {}) {
  if (!record(input)) fail('order_ineligible');
  const { order, payerName, paymentDate, paymentTime, statementToken, statementAccountId, inspectNameFields = false,
    now = new Date().toISOString() } = input;
  validateStatementConfig(statementToken, statementAccountId, fetchImpl);
  if (!matches(paymentTime, /^(?:[01]\d|2[0-3]):[0-5]\d$/u)) fail('time_invalid');
  const payer = normalizedFullPayerName(payerName);
  if (!payer) fail('payer_invalid');
  if (order?.source !== 'instagram') fail('order_ineligible');
  const bounds = statementOrderBounds(order, parseTime(now));
  const { from, to } = restrictToKyivDate(bounds, paymentDate);
  const dayRows = await readStatementRows({ statementAccountId, statementToken, from, to }, fetchImpl);
  const referenceMinute = `${paymentDate} ${paymentTime}`;
  const summary = { amountCredits: 0, nearTimeCredits: 0, nearTimeWithName: 0, nearTimeWithMatchingName: 0,
    nearTimeWithMatchingOperationAmount: 0 };
  let minuteRow;
  for (const row of dayRows) {
    requireCandidateRow(row);
    if (row.time < from || row.time > to || row.hold || row.currencyCode !== 980 || row.amount !== bounds.amountKopecks) continue;
    summary.amountCredits++;
    // The operator's app might display their device time. Check just the same
    // literal minute in Kyiv and Berlin without widening the Kyiv-day read.
    if (!PROBE_CLOCKS.some(clock => clock.format(row.time * 1000) === referenceMinute)) continue;
    summary.nearTimeCredits++;
    minuteRow = row;
    if (row.counterName?.trim()) summary.nearTimeWithName++;
    if (matchesCandidatePayer(row.counterName, payer)) summary.nearTimeWithMatchingName++;
    if (row.operationAmount === bounds.amountKopecks) summary.nearTimeWithMatchingOperationAmount++;
  }
  if (inspectNameFields === true && summary.nearTimeCredits === 1 && summary.nearTimeWithMatchingOperationAmount === 1) {
    summary.nameFields = Object.freeze({
      counterName: diagnosticNameField(minuteRow.counterName, payer),
      description: diagnosticNameField(minuteRow.description, payer),
      comment: diagnosticNameField(minuteRow.comment, payer)
    });
    summary.counterpartyOrganization = typeof minuteRow.counterName === 'string' &&
      /(?:^|[^\p{L}\p{N}])(?:ат|пат|приватне акціонерне товариство|акціонерне товариство|тов|товариство з обмеженою відповідальністю|прат|банк|monobank)(?=$|[^\p{L}\p{N}])/iu.test(minuteRow.counterName);
    if (summary.nameFields.counterName === 'one_word') {
      summary.counterpartyDifference = diagnosticCounterNameDifference(minuteRow.counterName, payer);
    }
  }
  return Object.freeze(summary);
}

async function findMonobankStatementCandidate(input, fetchImpl, useOrderWindow) {
  if (!record(input)) fail('order_ineligible');
  const { order, payerName, paymentDate, statementToken, statementAccountId,
    now = new Date().toISOString() } = input;
  validateStatementConfig(statementToken, statementAccountId, fetchImpl);
  if (order?.source !== 'instagram') fail('order_ineligible');
  const payer = normalizedFullPayerName(payerName);
  if (!payer) fail('payer_invalid');
  const bounds = statementOrderBounds(order, parseTime(now));
  const { amountKopecks } = bounds;
  const { from, to } = useOrderWindow
    ? { from: bounds.from, to: Math.min(bounds.to, Math.floor((bounds.createdMs + DAY_MS) / 1000)) }
    : restrictToKyivDate(bounds, paymentDate);
  const credit = { from, to, amountKopecks, existingTransactionId: order.prepaymentTransactionId };
  const rows = await readStatementRows({ statementAccountId, statementToken, from, to }, fetchImpl);
  let match;
  for (const row of rows) {
    requireCandidateRow(row);
    if (row.hold === false && matchesStatementCredit(row, credit) && matchesCandidatePayer(row.counterName, payer)) {
      if (match) fail('ambiguous');
      match = row;
    }
  }
  if (!match) fail('not_found');
  // An ID appearing elsewhere as an ID or receipt reference would be ambiguous on confirmation.
  if (rows.some((row) => row !== match && (row.id === match.id || row.receiptId === match.id))) fail('ambiguous');
  return Object.freeze({ transactionId: match.id, receivedAt: new Date(match.time * 1000).toISOString(), amountKopecks });
}

/**
 * Suggest one exact credit for the operator-supplied Kyiv day. The caller
 * enforces the single-order pilot; this lookup never claims the credit.
 */
export function findMonobankIbanPrepaymentCandidate(input = {}, { fetchImpl = globalThis.fetch } = {}) {
  return findMonobankStatementCandidate(input, fetchImpl, false);
}

/**
 * Suggest one credit for an authorized order-card lookup, from the existing
 * pre-card lookback to at most 24 hours after card creation. The caller
 * authorizes each lookup, takes the payer name from a verified stored card,
 * and requires the operator to confirm the credit belongs to the order.
 */
export function findMonobankIbanPrepaymentCandidateForOrder(input = {}, { fetchImpl = globalThis.fetch } = {}) {
  return findMonobankStatementCandidate(input, fetchImpl, true);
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
  validateStatementConfig(statementToken, statementAccountId, fetchImpl);
  if (!matches(reference, OPAQUE_ID)) fail('reference_invalid');

  const nowMs = parseTime(now);
  const { from, to, createdMs, amountKopecks } = statementOrderBounds(order, nowMs);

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
  const rows = await readStatementRows({ statementAccountId, statementToken, from, to }, fetchImpl);
  let match;
  for (const row of rows) {
    if (!hasStatementRowIdentity(row)) fail('unavailable');
    if (row.id === reference || row.receiptId === reference) {
      if (match) fail('ambiguous');
      match = row;
    }
  }
  if (!match) fail('not_found');
  if (rows.some((row) => row !== match && row.id === match.id)) fail('ambiguous');
  if (match.hold !== false) fail('not_posted');
  if (!matchesStatementCredit(match, { from, to, amountKopecks, existingTransactionId }) ||
      match.time * 1000 > attestedMs) {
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
