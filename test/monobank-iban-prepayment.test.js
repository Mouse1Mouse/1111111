import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  MonobankIbanPrepaymentError, diagnoseMonobankIbanPrepaymentCandidate, findMonobankIbanPrepaymentCandidate,
  findMonobankIbanPrepaymentCandidateForOrder, resolveMonobankFopAccountId, verifyMonobankIbanPrepayment
} from '../netlify/lib/monobank-iban-prepayment.js';
import { createOrder } from '../netlify/lib/order-core.js';

const CREATED = '2026-12-01T10:00:00.000Z';
const POSTED = '2026-12-01T10:04:00.000Z';
const NOW = '2026-12-01T10:06:00.000Z';
const TRANSACTION = '+sample/bank/credit=';
const RECEIPT_REFERENCE = 'MOCK-BANK-RECEIPT-123';
const ACCOUNT = 'mock+account/id=';
const TOKEN = 'mock-statement-token-not-real';
const unix = (iso) => Date.parse(iso) / 1000;
const DAY = 24 * 60 * 60;

function fixture() {
  const order = createOrder({
    id: 'TEST-MIVA-ORDER', customerName: 'Synthetic Test', phone: '+380671234567',
    itemsSummary: 'Комплект євро', totalAmount: 1800, prepaymentAmount: 200
  }, { now: CREATED });
  return {
    order, reference: TRANSACTION, statementToken: TOKEN, statementAccountId: ACCOUNT, now: NOW,
    operatorAttestation: {
      orderId: order.id, accountId: ACCOUNT, reference: TRANSACTION, amountKopecks: 20000,
      source: 'monobank_iban', confirmed: true, confirmedBy: 'test:operator', confirmedAt: NOW
    }
  };
}

function row(patch = {}) {
  return {
    id: TRANSACTION, receiptId: RECEIPT_REFERENCE, time: unix(POSTED),
    hold: false, amount: 20000, operationAmount: 20000, currencyCode: 980,
    counterName: 'synthetic bank-only value', comment: 'arbitrary text',
    ...patch
  };
}

function statement(rows) {
  return new Response(JSON.stringify(rows), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

const fromRows = (rows) => ({ fetchImpl: async () => statement(rows) });
const hasCode = (suffix) => (err) => err instanceof MonobankIbanPrepaymentError &&
  err.code === `monobank_statement_${suffix}` && err.message === err.code;

const hasAccountCode = (suffix) => (err) => err instanceof MonobankIbanPrepaymentError &&
  err.code === `monobank_account_${suffix}` && err.message === err.code;

function syntheticIban(number) {
  // Deliberately non-bank code, but matching Ukrainian length and check digits.
  const bban = String(number).padStart(25, '0');
  return `UA${String(98n - BigInt(`${bban}301000`) % 97n).padStart(2, '0')}${bban}`;
}

const FOP_IBAN = syntheticIban(1);
const OTHER_IBAN = syntheticIban(2);
const fingerprint = iban => `sha256:${createHash('sha256').update(iban, 'ascii').digest('hex')}`;
const fopRow = (patch = {}) => ({
  id: ACCOUNT, iban: FOP_IBAN, type: 'fop', currencyCode: 980, balance: 1234567,
  ...patch
});

test('resolves only the exact FOP UAH IBAN and returns just its opaque statement ID', async () => {
  const fopIban = `  ${FOP_IBAN.toLowerCase().match(/.{1,4}/gu).join('\u00a0')}  `;
  const calls = [];
  const id = await resolveMonobankFopAccountId({ statementToken: TOKEN, fopIban }, {
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return statement({
        accounts: [fopRow({ id: 'personal', iban: OTHER_IBAN, type: 'black' })],
        managedClients: [{ accounts: [fopRow()] }],
        jars: [fopRow({ id: 'jar' })]
      });
    }
  });
  assert.equal(id, ACCOUNT);
  assert.equal(calls.length, 1);
  const { url, opts } = calls[0];
  assert.equal(url, 'https://api.monobank.ua/personal/client-info');
  assert.equal(opts.method, 'GET');
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.cache, 'no-store');
  assert.equal(opts.credentials, 'omit');
  assert.deepEqual(opts.headers, { 'X-Token': TOKEN, Accept: 'application/json' });
  assert.equal(opts.body, undefined);
  assert.ok(opts.signal instanceof AbortSignal);

  assert.equal(await resolveMonobankFopAccountId({ statementToken: TOKEN, fopIban: FOP_IBAN },
    fromRows({ accounts: [fopRow()] })), ACCOUNT);
});

test('rejects invalid IBANs locally without a bank request', async () => {
  let attempts = 0;
  for (const fopIban of [undefined, '', FOP_IBAN.slice(0, -1), `${FOP_IBAN.slice(0, -1)}7`,
    `UA00${FOP_IBAN.slice(4)}`, FOP_IBAN.replace('UA', 'GB'), `prefix:${FOP_IBAN}`, 980,
    fingerprint(FOP_IBAN).slice(0, -1), `sha256:${'A'.repeat(64)}`, `${fingerprint(FOP_IBAN)}\n`]) {
    await assert.rejects(resolveMonobankFopAccountId({ statementToken: TOKEN, fopIban }, {
      fetchImpl: async () => { attempts++; return statement({ accounts: [fopRow()] }); }
    }), hasAccountCode('not_configured'));
  }
  await assert.rejects(resolveMonobankFopAccountId({ statementToken: 'invalid', fopIban: FOP_IBAN }, {
    fetchImpl: async () => { attempts++; return statement({ accounts: [fopRow()] }); }
  }), hasAccountCode('not_configured'));
  assert.equal(attempts, 0);
});

test('fingerprint mode matches a normalized, checked IBAN on a UAH FOP account only', async () => {
  const input = { statementToken: TOKEN, fopIban: fingerprint(FOP_IBAN) };
  const normalizedAtBank = `  ${FOP_IBAN.toLowerCase().match(/.{1,4}/gu).join(' ')}  `;
  assert.equal(await resolveMonobankFopAccountId(input, fromRows({ accounts: [fopRow({ iban: normalizedAtBank })] })), ACCOUNT);
  for (const payload of [
    { accounts: [fopRow({ iban: OTHER_IBAN })] }, { accounts: [fopRow({ type: 'black' })] },
    { accounts: [fopRow({ currencyCode: 840 })] }, { accounts: [], jars: [fopRow()] }
  ]) await assert.rejects(resolveMonobankFopAccountId(input, fromRows(payload)), hasAccountCode('not_found'));
  await assert.rejects(resolveMonobankFopAccountId(input, fromRows({ accounts: [fopRow(), fopRow({ id: 'alternate' })] })),
    hasAccountCode('ambiguous'));
  const badCheckDigits = `UA00${FOP_IBAN.slice(4)}`;
  await assert.rejects(resolveMonobankFopAccountId({ ...input, fopIban: fingerprint(badCheckDigits) },
    fromRows({ accounts: [fopRow({ iban: badCheckDigits })] })), hasAccountCode('not_found'));
});

test('does not guess by account count, default ID, currency coercion, or alternate account kind', async () => {
  const input = { statementToken: TOKEN, fopIban: FOP_IBAN };
  for (const payload of [
    { accounts: [] }, { accounts: [fopRow({ iban: OTHER_IBAN })] },
    { accounts: [], jars: [fopRow()] }, { accounts: [fopRow({ type: 'black' })] },
    { accounts: [fopRow({ currencyCode: 840 })] }, { accounts: [fopRow({ currencyCode: '980' })] }
  ]) {
    await assert.rejects(resolveMonobankFopAccountId(input, fromRows(payload)), hasAccountCode('not_found'));
  }
  for (const id of ['0', '', undefined]) {
    await assert.rejects(resolveMonobankFopAccountId(input, fromRows({ accounts: [fopRow({ id })] })),
      hasAccountCode('unavailable'));
  }
});

test('rejects ambiguous client-info records and sanitizes rate limits and payload errors', async () => {
  const input = { statementToken: TOKEN, fopIban: FOP_IBAN };
  for (const payload of [
    { accounts: [fopRow()], managedClients: [{ accounts: [fopRow({ id: 'another' })] }] },
    { accounts: [fopRow(), fopRow()] },
    { accounts: [fopRow(), fopRow({ iban: OTHER_IBAN })] }
  ]) {
    await assert.rejects(resolveMonobankFopAccountId(input, fromRows(payload)), hasAccountCode('ambiguous'));
  }
  let attempts = 0;
  await assert.rejects(resolveMonobankFopAccountId(input, {
    fetchImpl: async () => { attempts++; return new Response(TOKEN, { status: 429 }); }
  }), hasAccountCode('rate_limited'));
  assert.equal(attempts, 1);
  for (const reply of [
    () => { throw new Error(`${TOKEN} ${FOP_IBAN}`); },
    () => new Response(TOKEN, { status: 302 }),
    () => new Response(`{"accounts":[],"accounts":${JSON.stringify([fopRow()])}}`,
      { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('{}', { headers: { 'Content-Type': 'application/json', 'Content-Length': '1048577' } }),
    () => new Response(' '.repeat(1048577), { headers: { 'Content-Type': 'application/json' } }),
    () => statement({ jars: [fopRow()] }),
    () => statement({ accounts: {}, managedClients: [{ accounts: [fopRow()] }] }),
    () => statement({ accounts: [fopRow()], managedClients: [{}] }),
    () => statement({ accounts: Array.from({ length: 501 }, () => fopRow()) })
  ]) {
    await assert.rejects(resolveMonobankFopAccountId(input, { fetchImpl: async () => reply() }),
      hasAccountCode('unavailable'));
  }
});

test('reads only a fixed HTTPS GET for the explicitly configured account and returns minimal evidence', async () => {
  const calls = [];
  const evidence = await verifyMonobankIbanPrepayment(fixture(), {
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return statement([row({ id: 'not-matched' }), row()]);
    }
  });
  assert.equal(calls.length, 1);
  const { url, opts } = calls[0];
  assert.equal(url, `https://api.monobank.ua/personal/statement/${encodeURIComponent(ACCOUNT)}/${unix(CREATED) - 3 * DAY}/${unix(NOW)}`);
  assert.equal(opts.method, 'GET');
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.cache, 'no-store');
  assert.equal(opts.credentials, 'omit');
  assert.equal(opts.headers['X-Token'], TOKEN);
  assert.equal(opts.headers.Accept, 'application/json');
  assert.ok(opts.signal instanceof AbortSignal);
  assert.equal(opts.body, undefined);
  assert.deepEqual(evidence, {
    orderId: 'TEST-MIVA-ORDER', accountId: ACCOUNT, transactionId: TRANSACTION, amountKopecks: 20000,
    currency: 'UAH', direction: 'credit', status: 'completed', source: 'monobank_iban', confirmed: true,
    receivedAt: POSTED, verifiedAt: NOW, reviewedBy: 'test:operator'
  });
  assert.ok(Object.isFrozen(evidence));
});

test('matches an exact unique bank receipt reference and returns the canonical transaction ID', async () => {
  const input = fixture();
  input.reference = RECEIPT_REFERENCE;
  input.operatorAttestation.reference = RECEIPT_REFERENCE;
  const evidence = await verifyMonobankIbanPrepayment(input, fromRows([row()]));
  assert.equal(evidence.transactionId, TRANSACTION);

  await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([row(), row({ id: RECEIPT_REFERENCE })])),
    hasCode('ambiguous'));
  await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([row(), row({ receiptId: null })])),
    hasCode('ambiguous'));
  await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([row({ receiptId: RECEIPT_REFERENCE.toLowerCase() })])),
    hasCode('not_found'));
});

test('matches a precise credit before card creation, including the 72-hour boundary, never by amount alone', async () => {
  const input = fixture();
  const otherCredit = row({ id: 'different-bank-credit', receiptId: 'OTHER-RECEIPT', time: unix(CREATED) - 60 });
  for (const time of [unix(CREATED) - 1, unix(CREATED) - 3 * DAY]) {
    const evidence = await verifyMonobankIbanPrepayment(input, fromRows([otherCredit, row({ time })]));
    assert.equal(evidence.receivedAt, new Date(time * 1000).toISOString());
    assert.equal(evidence.transactionId, TRANSACTION);
  }
  await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([otherCredit])), hasCode('not_found'));
});

test('rounds the 72-hour bound inward to bank seconds and caps a lookup for an older card at 30 days', async () => {
  for (const [createdAt, from] of [
    ['2026-12-01T10:00:00.500Z', unix(CREATED) - 3 * DAY + 1],
    ['2026-11-02T10:06:00.000Z', unix(NOW) - 30 * DAY]
  ]) {
    const input = fixture();
    input.order.createdAt = createdAt;
    const fetchImpl = async (url) => {
      assert.equal(url, `https://api.monobank.ua/personal/statement/${encodeURIComponent(ACCOUNT)}/${from}/${unix(NOW)}`);
      return statement([row({ time: from })]);
    };
    const evidence = await verifyMonobankIbanPrepayment(input, { fetchImpl });
    assert.equal(evidence.receivedAt, new Date(from * 1000).toISOString());
    await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([row({ time: from - 1 })])), hasCode('mismatch'));
  }
});

test('never requests a statement without a new eligible order and trusted IBAN attestation', async () => {
  const input = fixture();
  let calls = 0;
  const options = { fetchImpl: async () => { calls++; return statement([row()]); } };
  for (const patch of [{ statementToken: undefined }, { statementAccountId: '0' }, { statementAccountId: undefined }]) {
    await assert.rejects(verifyMonobankIbanPrepayment({ ...input, ...patch }, options), hasCode('not_configured'));
  }
  for (const patch of [
    { status: 'cancelled' }, { prepaymentAmount: '200.004' }, { codAmount: 1590 },
    { createdAt: '2026-10-25T10:00:00.000Z' }, { createdAt: NOW }, { receiptNumber: 'exists' }
  ]) {
    await assert.rejects(verifyMonobankIbanPrepayment({
      ...input, order: { ...input.order, ...patch }
    }, options), hasCode('order_ineligible'));
  }
  for (const patch of [
    { confirmed: false }, { source: 'card' }, { reference: 'different' }, { amountKopecks: 19999 },
    { orderId: 'OTHER' }, { accountId: 'OTHER' }, { confirmedBy: '' }, { confirmedAt: '2026-12-01T10:07:00.000Z' }
  ]) {
    await assert.rejects(verifyMonobankIbanPrepayment({
      ...input, operatorAttestation: { ...input.operatorAttestation, ...patch }
    }, options), hasCode('review_required'));
  }
  assert.equal(calls, 0);
});

test('rejects pending, debit, wrong currency, wrong amount, early and late credits', async () => {
  const input = fixture();
  for (const hold of [true, undefined, 'false']) {
    await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([row({ hold })])), hasCode('not_posted'));
  }
  for (const patch of [
    { amount: -20000, operationAmount: -20000 }, { amount: 19999 }, { operationAmount: 19999 },
    { currencyCode: 840 }, { currencyCode: '980' }, { time: unix(CREATED) - 3 * DAY - 1 }, { time: unix(NOW) + 1 },
    { time: unix(POSTED) + 0.1 }
  ]) {
    await assert.rejects(verifyMonobankIbanPrepayment(input, fromRows([row(patch)])), hasCode('mismatch'));
  }
  await assert.rejects(verifyMonobankIbanPrepayment({
    ...input, order: { ...input.order, prepaymentTransactionId: 'already-linked' }
  }, fromRows([row()])), hasCode('mismatch'));
});

test('caps reads and sanitizes rate limits, redirects, malformed bodies and upstream errors', async () => {
  let attempts = 0;
  await assert.rejects(verifyMonobankIbanPrepayment(fixture(), {
    fetchImpl: async () => { attempts++; return new Response(TOKEN, { status: 429 }); }
  }), hasCode('rate_limited'));
  assert.equal(attempts, 1);
  await assert.rejects(verifyMonobankIbanPrepayment(fixture(), {
    fetchImpl: async () => { throw new Error(TOKEN); }
  }), hasCode('unavailable'));
  for (const reply of [
    () => new Response(TOKEN, { status: 302 }),
    () => new Response(TOKEN),
    () => new Response('["invalid"', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('[]', { headers: { 'Content-Type': 'application/json', 'Content-Length': '1048577' } }),
    () => new Response(' '.repeat(1048577), { headers: { 'Content-Type': 'application/json' } }),
    () => statement({ list: [row()] }),
    () => statement([{}])
  ]) {
    await assert.rejects(verifyMonobankIbanPrepayment(fixture(), { fetchImpl: async () => reply() }),
      hasCode('unavailable'));
  }
  const full = Array.from({ length: 499 }, (_, index) => row({ id: `not-target-${index}` }));
  await assert.rejects(verifyMonobankIbanPrepayment(fixture(), fromRows([row(), ...full])), hasCode('incomplete'));
});

const CANDIDATE_DATE = '2026-11-30';
const CANDIDATE_POSTED = '2026-11-30T18:20:00.000Z';
const candidateFixture = () => ({ ...fixture(), paymentDate: CANDIDATE_DATE, payerName: '  ТЕСТОВИЙ  Мар’ян Олегович ' });
const candidateRow = (patch = {}) => row({ time: unix(CANDIDATE_POSTED),
  counterName: "Тестовий\u00a0Мар'ян Олегович", ...patch });

test('proposes only a matching payer, exact posted UAH amount and Kyiv date without returning personal data', async () => {
  const calls = [];
  const result = await findMonobankIbanPrepaymentCandidate(candidateFixture(), {
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return statement([
        candidateRow({ id: 'wrong-payer', counterName: 'Інший Мар’ян Олегович' }),
        candidateRow({ id: 'wrong-day', time: unix('2026-11-30T22:00:00.000Z') }),
        candidateRow({ id: 'wrong-sum', amount: 19999 }),
        candidateRow({ id: 'held', hold: true }),
        candidateRow()
      ]);
    }
  });
  assert.equal(calls.length, 1);
  const { url, opts } = calls[0];
  const from = unix('2026-11-29T22:00:00.000Z');
  const to = unix('2026-11-30T21:59:59.000Z');
  assert.equal(url, `https://api.monobank.ua/personal/statement/${encodeURIComponent(ACCOUNT)}/${from}/${to}`);
  assert.equal(opts.method, 'GET');
  assert.equal(opts.redirect, 'error');
  assert.deepEqual(result, { transactionId: TRANSACTION, receivedAt: CANDIDATE_POSTED, amountKopecks: 20000 });
  assert.ok(Object.isFrozen(result));
});

test('card search uses one bounded statement request, without a manually supplied date or bank reference', async () => {
  const { order, statementAccountId, statementToken, payerName } = candidateFixture();
  const requested = [];
  const input = { order, statementAccountId, statementToken, payerName, now: '2026-12-05T10:00:00.000Z' };
  const before = unix(CREATED) - 3 * DAY;
  const after = unix(CREATED) + DAY;
  const result = await findMonobankIbanPrepaymentCandidateForOrder(input, {
    fetchImpl: async (url, opts) => {
      requested.push([url, opts.method]);
      return statement([
        candidateRow(),
        candidateRow({ id: 'outside-early', receiptId: null, time: before - 1 }),
        candidateRow({ id: 'outside-late', receiptId: null, time: after + 1 }),
        candidateRow({ id: 'wrong-name', receiptId: null, counterName: 'Інший Платник' }),
        candidateRow({ id: 'wrong-sum', receiptId: null, amount: 19999 }),
        candidateRow({ id: 'wrong-operation-sum', receiptId: null, operationAmount: 19999 }),
        candidateRow({ id: 'unposted', receiptId: null, hold: true }),
        candidateRow({ id: 'not-uah', receiptId: null, currencyCode: 978 })
      ]);
    }
  });
  assert.deepEqual(requested, [[`https://api.monobank.ua/personal/statement/${encodeURIComponent(ACCOUNT)}/${before}/${after}`, 'GET']]);
  assert.deepEqual(result, { transactionId: TRANSACTION, receivedAt: CANDIDATE_POSTED, amountKopecks: 20000 });
  assert.ok(Object.isFrozen(result));
});

test('card search excludes future credits, refuses competing matches, and leaves the date command strict', async () => {
  const { order, statementAccountId, statementToken, now, payerName } = candidateFixture();
  const input = { order, statementAccountId, statementToken, now, payerName };
  const nextSecond = unix(now) + 1;
  const bank = fromRows([candidateRow({ time: nextSecond })]);
  await assert.rejects(findMonobankIbanPrepaymentCandidateForOrder(input, bank), hasCode('not_found'));
  await assert.rejects(findMonobankIbanPrepaymentCandidateForOrder(input, fromRows([
    candidateRow(),
    candidateRow({ id: 'another-candidate', receiptId: 'other-receipt', time: unix(POSTED) })
  ])), hasCode('ambiguous'));
  await assert.rejects(findMonobankIbanPrepaymentCandidateForOrder(input, fromRows([
    candidateRow(),
    candidateRow({ id: 'other-credit', receiptId: TRANSACTION, amount: 50000, operationAmount: 50000 })
  ])), hasCode('ambiguous'));
  await assert.rejects(findMonobankIbanPrepaymentCandidate(input, {
    fetchImpl: async () => assert.fail('missing day must fail before contacting the bank')
  }), hasCode('date_invalid'));
});

test('allows an omitted patronymic only when both name words match the bank payer exactly', async () => {
  for (const [payerName, counterName] of [
    ['Тестовий Мар’ян', "ТЕСТОВИЙ  Мар'ян Олегович"],
    ['Мар’ян Тестовий', "Тестовий Мар'ян Олегович"],
    ['Тестова Марія', 'Тестова Марія Олексіївна']
  ]) {
    const result = await findMonobankIbanPrepaymentCandidate({ ...candidateFixture(), payerName },
      fromRows([candidateRow({ counterName })]));
    assert.deepEqual(result, { transactionId: TRANSACTION, receivedAt: CANDIDATE_POSTED, amountKopecks: 20000 });
  }
});

test('missing-patronymic lookup still rejects different names, extra words, dates and amounts', async () => {
  const input = { ...candidateFixture(), payerName: 'Тестовий Мар’ян' };
  for (const patch of [
    { counterName: 'Інший Мар’ян Олегович' },
    { counterName: 'Тестовий Марко Олегович' },
    { counterName: 'Тестовий Мар’ян Покупець' },
    { counterName: 'Тестовий Мар’ян Олегович Покупець' },
    { amount: 19999, operationAmount: 19999 },
    { time: unix('2026-11-30T22:00:00.000Z') }
  ]) {
    await assert.rejects(findMonobankIbanPrepaymentCandidate(input, fromRows([candidateRow(patch)])), hasCode('not_found'));
  }
  // When the card does have a patronymic, that part is still mandatory and exact.
  await assert.rejects(findMonobankIbanPrepaymentCandidate(candidateFixture(),
    fromRows([candidateRow({ counterName: 'Тестовий Мар’ян Іванович' })])), hasCode('not_found'));
});

test('an exact short name and a valid patronymic extension compete instead of choosing one', async () => {
  const input = { ...candidateFixture(), payerName: 'Тестовий Мар’ян' };
  const exact = candidateRow({ id: 'exact-short-name', receiptId: 'OTHER-RECEIPT', counterName: 'Тестовий Мар’ян' });
  await assert.rejects(findMonobankIbanPrepaymentCandidate(input, fromRows([exact, candidateRow()])), hasCode('ambiguous'));
});

test('only maps Latin I/i within an otherwise Cyrillic bank name to the matching Ukrainian letter', async () => {
  const input = { ...candidateFixture(), payerName: 'Тестова Інна' };
  const match = { transactionId: TRANSACTION, receivedAt: CANDIDATE_POSTED, amountKopecks: 20000 };
  for (const counterName of [
    'Тестова Інна Олександрівна',
    'Тестова Iнна Олександрівна',
    'Тестова iнна Олександрівна'
  ]) {
    assert.deepEqual(await findMonobankIbanPrepaymentCandidate(input, fromRows([candidateRow({ counterName })])), match);
  }
  for (const counterName of [
    'Тестова Инна Олександрівна',
    'Тестова Inna Олександрівна',
    'Тестова Iннa Олександрівна',
    'Тестовa Інна Олександрівна',
    'Інша Iнна Олександрівна'
  ]) {
    await assert.rejects(findMonobankIbanPrepaymentCandidate(input, fromRows([candidateRow({ counterName })])),
      hasCode('not_found'));
  }
  await assert.rejects(findMonobankIbanPrepaymentCandidate(input, fromRows([
    candidateRow({ counterName: 'Тестова Iнна Олександрівна' }),
    candidateRow({ id: 'another-exact-payer', counterName: 'Тестова Інна Олександрівна' })
  ])), hasCode('ambiguous'));
});

test('Kyiv date search respects daylight-saving days and precard/now bounds', async () => {
  const scenarios = [
    { date: '2026-03-29', created: '2026-03-30T09:00:00.000Z', now: '2026-03-30T12:00:00.000Z',
      from: '2026-03-28T22:00:00.000Z', to: '2026-03-29T20:59:59.000Z' },
    { date: '2026-10-25', created: '2026-10-26T09:00:00.000Z', now: '2026-10-26T12:00:00.000Z',
      from: '2026-10-24T21:00:00.000Z', to: '2026-10-25T21:59:59.000Z' },
    { date: '2026-11-28', created: '2026-12-01T10:00:00.500Z', now: NOW,
      from: '2026-11-28T10:00:01.000Z', to: '2026-11-28T21:59:59.000Z' },
    { date: '2026-12-01', created: CREATED, now: NOW,
      from: '2026-11-30T22:00:00.000Z', to: NOW }
  ];
  for (const { date, created, now, from, to } of scenarios) {
    const input = candidateFixture();
    input.order.createdAt = created;
    const match = await findMonobankIbanPrepaymentCandidate({ ...input, paymentDate: date, now }, {
      fetchImpl: async (url) => {
        assert.ok(url.endsWith(`/${unix(from)}/${unix(to)}`), url);
        return statement([candidateRow({ time: unix(from) })]);
      }
    });
    assert.equal(match.receivedAt, from);
  }
});

test('cannot search for an invalid payer/date or for an ineligible order or date outside the window', async () => {
  const input = candidateFixture();
  let attempts = 0;
  const fake = { fetchImpl: async () => { attempts++; return statement([candidateRow()]); } };
  for (const payerName of [undefined, '', 'Тестовий', 'Тестовий\nМар’ян', 'Тестовий 123', 'Тестовий М.']) {
    await assert.rejects(findMonobankIbanPrepaymentCandidate({ ...input, payerName }, fake), hasCode('payer_invalid'));
  }
  for (const paymentDate of [undefined, '', '2026-11-31', '30.11.2026', '2026-11-30T00:00:00Z']) {
    await assert.rejects(findMonobankIbanPrepaymentCandidate({ ...input, paymentDate }, fake), hasCode('date_invalid'));
  }
  for (const paymentDate of ['2026-11-27', '2026-12-02']) {
    await assert.rejects(findMonobankIbanPrepaymentCandidate({ ...input, paymentDate }, fake),
      hasCode('date_outside_window'));
  }
  await assert.rejects(findMonobankIbanPrepaymentCandidate({ ...input, order: { ...input.order, receiptNumber: 'exists' } },
    fake), hasCode('order_ineligible'));
  await assert.rejects(findMonobankIbanPrepaymentCandidate({ ...input, order: { ...input.order, source: 'store' } },
    fake), hasCode('order_ineligible'));
  await assert.rejects(findMonobankIbanPrepaymentCandidate({ ...input, statementAccountId: '0' }, fake),
    hasCode('not_configured'));
  assert.equal(attempts, 0);
});

test('fails closed on absent, competing, malformed, incomplete or expired candidate evidence', async () => {
  const find = (rows, extra) => findMonobankIbanPrepaymentCandidate({ ...candidateFixture(), ...extra }, fromRows(rows));
  for (const patch of [
    { amount: -20000, operationAmount: -20000 }, { operationAmount: 19999 }, { currencyCode: 840 },
    { hold: true }, { counterName: undefined }, { counterName: 'Тестовий' }, { counterName: 'Тестовий Мар’ян' },
    { time: unix('2026-11-29T21:59:59.000Z') }, { time: unix('2026-11-30T22:00:00.000Z') }
  ]) await assert.rejects(find([candidateRow(patch)]), hasCode('not_found'));
  await assert.rejects(find([candidateRow()], { order: { ...fixture().order, prepaymentTransactionId: 'claimed-other' } }),
    hasCode('not_found'));
  for (const competitor of [
    candidateRow(),
    candidateRow({ id: 'other-credit' }),
    candidateRow({ id: 'other-credit', receiptId: TRANSACTION, amount: 50000, operationAmount: 50000 })
  ]) await assert.rejects(find([candidateRow(), competitor]), hasCode('ambiguous'));
  for (const invalid of [{}, candidateRow({ hold: 'false' }), candidateRow({ amount: '20000' }),
    candidateRow({ time: 12.5 }), candidateRow({ counterName: 7 })]) {
    await assert.rejects(find([candidateRow(), invalid]), hasCode('unavailable'));
  }
  const full = Array.from({ length: 499 }, (_, index) => candidateRow({ id: 'other' + index, counterName: undefined }));
  await assert.rejects(find([candidateRow(), ...full]), hasCode('incomplete'));
});

const probeFixture = () => ({ ...candidateFixture(), paymentTime: '20:20' });

test('diagnostic returns only five aggregate counts for two exact clock interpretations in one bank day', async () => {
  const kyiv = unix(CANDIDATE_POSTED);
  const berlin = kyiv + 3600;
  const calls = [];
  const result = await diagnoseMonobankIbanPrepaymentCandidate(probeFixture(), {
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return statement([
        candidateRow({ id: 'kyiv-exact', time: kyiv }),
        candidateRow({ id: 'kyiv-no-name', time: kyiv + 49, counterName: undefined }),
        candidateRow({ id: 'berlin-mismatch', time: berlin + 59, counterName: 'Інший Тест Іванович' }),
        candidateRow({ id: 'operation-differs', time: kyiv + 59, operationAmount: 19999 }),
        candidateRow({ id: 'one-second-too-early', time: kyiv - 1 }),
        candidateRow({ id: 'one-second-too-late', time: berlin + 60 }),
        candidateRow({ id: 'outside-kyiv-date', time: unix('2026-11-30T22:00:00.000Z') }),
        candidateRow({ id: 'different-amount', time: kyiv, amount: 19999 }),
        candidateRow({ id: 'still-held', time: kyiv, hold: true }),
        candidateRow({ id: 'debit', time: kyiv, amount: -20000, operationAmount: -20000 }),
        candidateRow({ id: 'not-uah', time: kyiv, currencyCode: 840 })
      ]);
    }
  });
  const from = unix('2026-11-29T22:00:00.000Z');
  const to = unix('2026-11-30T21:59:59.000Z');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.monobank.ua/personal/statement/${encodeURIComponent(ACCOUNT)}/${from}/${to}`);
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.redirect, 'error');
  assert.deepEqual(result, { amountCredits: 6, nearTimeCredits: 4, nearTimeWithName: 3,
    nearTimeWithMatchingName: 2, nearTimeWithMatchingOperationAmount: 3 });
});

test('diagnostic does not include a Berlin-time alternative on the next Kyiv day', async () => {
  const result = await diagnoseMonobankIbanPrepaymentCandidate({ ...probeFixture(), paymentTime: '23:59' }, fromRows([
    candidateRow({ id: 'last-minute-kyiv', time: unix('2026-11-30T21:59:59.000Z'), counterName: ' ' }),
    candidateRow({ id: 'last-minute-berlin', time: unix('2026-11-30T22:59:59.000Z') })
  ]));
  assert.deepEqual(result, { amountCredits: 1, nearTimeCredits: 1, nearTimeWithName: 0,
    nearTimeWithMatchingName: 0, nearTimeWithMatchingOperationAmount: 1 });
});

test('diagnostic classifies fields of a unique exact-minute credit without returning their text', async () => {
  const input = { ...probeFixture(), payerName: 'Тестовий Мар’ян', inspectNameFields: true };
  const credit = candidateRow({
    id: 'sensitive-synthetic-transaction',
    counterName: 'Тестовий Мар’ян Олегович',
    description: 'Оплата за товар, Тестовий Мар’ян',
    comment: undefined
  });
  const result = await diagnoseMonobankIbanPrepaymentCandidate(input, fromRows([credit]));
  assert.deepEqual(result, {
    amountCredits: 1, nearTimeCredits: 1, nearTimeWithName: 1,
    nearTimeWithMatchingName: 1, nearTimeWithMatchingOperationAmount: 1,
    nameFields: { counterName: 'exact', description: 'both_words', comment: 'absent' },
    counterpartyOrganization: false
  });
  const reported = JSON.stringify(result);
  for (const hidden of [credit.id, credit.counterName, credit.description]) assert.ok(!reported.includes(hidden));
});

test('diagnostic identifies a Latin I name difference without exposing either name', async () => {
  const payerName = 'Тестова Інна';
  const counterName = 'Тестова Iнна Олександрівна';
  const result = await diagnoseMonobankIbanPrepaymentCandidate(
    { ...probeFixture(), payerName, inspectNameFields: true }, fromRows([candidateRow({ counterName })]));
  assert.equal(result.nameFields.counterName, 'one_word');
  assert.deepEqual(result.counterpartyDifference, { exactWord: 1, kind: 'latin_i' });
  assert.ok(!JSON.stringify(result).includes(counterName));
  assert.ok(!JSON.stringify(result).includes(payerName));
});

test('diagnostic omits field classifications for ambiguous or different-operation-amount credits', async () => {
  const input = { ...probeFixture(), inspectNameFields: true };
  const wrongOperationAmount = candidateRow({ id: 'different-operation-amount', operationAmount: 19999 });
  for (const rows of [[candidateRow(), candidateRow({ id: 'another-credit' })], [wrongOperationAmount],
    [candidateRow(), wrongOperationAmount]]) {
    const result = await diagnoseMonobankIbanPrepaymentCandidate(input, fromRows(rows));
    assert.equal(result.nearTimeCredits, rows.length);
    assert.equal(Object.hasOwn(result, 'nameFields'), false);
  }
});

test('diagnostic distinguishes letter encoding, Cyrillic spelling and an unrelated word without showing names', async () => {
  const input = { ...probeFixture(), payerName: 'Тестова Інна', inspectNameFields: true };
  for (const [counterName, kind] of [
    ['Тестова Iнна Олександрівна', 'latin_i'],
    ['Тестова ІНHА Олександрівна', 'mixed_script'],
    ['Тестова Инна Олександрівна', 'language_i'],
    ['Тестова Ганна Олександрівна', 'unknown']
  ]) {
    const report = await diagnoseMonobankIbanPrepaymentCandidate(input, fromRows([candidateRow({ counterName })]));
    assert.deepEqual(report.counterpartyDifference, { exactWord: 1, kind });
    assert.equal(report.nearTimeWithMatchingName, kind === 'latin_i' ? 1 : 0);
    assert.ok(!JSON.stringify(report).includes(counterName));
  }
});

test('diagnostic rejects invalid scope or strictly invalid date and minute before requesting statements', async () => {
  const input = probeFixture();
  let attempts = 0;
  const fake = { fetchImpl: async () => { attempts++; return statement([candidateRow()]); } };
  const probe = (patch, code) => assert.rejects(diagnoseMonobankIbanPrepaymentCandidate({ ...input, ...patch }, fake),
    hasCode(code));
  for (const paymentTime of [undefined, '', '2:20', '24:00', '20:60', '20:20:00', '20:20\n']) {
    await probe({ paymentTime }, 'time_invalid');
  }
  await probe({ paymentDate: '2026-11-31' }, 'date_invalid');
  await probe({ paymentDate: '2026-11-27' }, 'date_outside_window');
  await probe({ order: { ...input.order, source: 'store' } }, 'order_ineligible');
  await probe({ order: { ...input.order, receiptNumber: 'exists' } }, 'order_ineligible');
  await probe({ statementAccountId: '0' }, 'not_configured');
  assert.equal(attempts, 0);
});

test('diagnostic refuses malformed or potentially truncated statements and rate-limit failures without retries', async () => {
  const input = probeFixture();
  let attempts = 0;
  await assert.rejects(diagnoseMonobankIbanPrepaymentCandidate(input, {
    fetchImpl: async () => { attempts++; return new Response(TOKEN, { status: 429 }); }
  }), hasCode('rate_limited'));
  assert.equal(attempts, 1);
  for (const invalid of [{}, candidateRow({ counterName: { value: 'unsupported' } }),
    candidateRow({ operationAmount: '20000' })]) {
    await assert.rejects(diagnoseMonobankIbanPrepaymentCandidate(input, fromRows([candidateRow(), invalid])),
      hasCode('unavailable'));
  }
  const full = Array.from({ length: 500 }, (_, i) => candidateRow({ id: `capped-${i}`, counterName: undefined }));
  await assert.rejects(diagnoseMonobankIbanPrepaymentCandidate(input, fromRows(full)), hasCode('incomplete'));
});
