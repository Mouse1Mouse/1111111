import assert from 'node:assert/strict';
import test from 'node:test';
import { getStore } from '@netlify/blobs';
import { createOrder, applyVerifiedMonobankCredit, attachTtn } from '../netlify/lib/order-core.js';
import { createMonobankPrepaymentStore } from '../netlify/lib/monobank-prepayment-store.js';

const CREATED = '2026-01-02T03:04:05.000Z';
const order = (id = 'MIVA-SYNTHETIC-01') => createOrder({ id, totalAmount: 1800, prepaymentAmount: 200,
  customerName: 'Synthetic buyer', phone: '+380671111111', instagramHandle: 'synthetic', itemsSummary: 'Synthetic item' }, { now: CREATED });
const proof = (card = order(), fields = {}) => ({ orderId: card.id, accountId: '+Synthetic/Account=1',
  transactionId: '/Synthetic+Transaction=1', amountKopecks: 20000, currency: 'UAH', direction: 'credit',
  status: 'completed', source: 'monobank_iban', confirmed: true, receivedAt: '2026-01-02T03:04:06.000Z',
  verifiedAt: '2026-01-02T03:05:06.000Z', reviewedBy: '42', ...fields });
const sideKey = id => `prepayments/monobank/v1/orders/${id}.json`;
const isCredit = key => /^prepayments\/monobank\/v1\/credits\/[0-9a-f]{64}\.json$/.test(key);
const candidateKey = (id, actor = '42') => `prepayments/monobank/v1/candidates/${id}-${actor}.json`;
const cardCandidateKey = (id, actor = '42') => `prepayments/monobank/v1/card-candidates/${id}-${actor}.json`;
const isCandidate = key => /^prepayments\/monobank\/v1\/(?:card-)?candidates\/[A-Za-z0-9_.-]+-[1-9][0-9]*\.json$/.test(key);
const orderKey = id => `orders/${id}.json`;
const SITE_ID = 'e14ede62-afcc-48cb-8b64-f29e38370cc1';
const FIXTURE_TOKEN = 'fake.lambda.token';
const SIGNED_ORIGIN = 'https://storage.example.com';
const testLambdaEvent = () => ({ headers: { 'x-nf-site-id': SITE_ID },
  blobs: Buffer.from(JSON.stringify({ token: FIXTURE_TOKEN, url: 'https://never-send-to-this-cache.example.com' })).toString('base64') });

// Every HTTP result comes from a test map addressed by a .invalid local
// transport. This tests the real installed SDK, not a financial integration.
function fixture(orders = [order()], { hasUncachedEdge = true, timeoutMs = 100, directApi = false,
  lambdaEvent = testLambdaEvent(), tamperedApi } = {}) {
  const rows = new Map(); const calls = [];
  const handshakes = [];
  const grants = new Map();
  let version = 0;
  const set = (key, body) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const etag = `"synthetic-${++version}"`;
    rows.set(key, { text, etag });
    return etag;
  };
  for (const card of orders) set(orderKey(card.id), card);
  const db = { rows, calls, handshakes, set, intercept: null, signIntercept: null };
  const fetchImpl = async (target, init) => {
    const url = new URL(target);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    const method = init.method.toUpperCase();
    let key;
    if (directApi && url.origin === 'https://api.netlify.com') {
      const prefix = `/api/v1/blobs/${SITE_ID}/site:miva-instagram-orders/`;
      assert.ok(url.pathname.startsWith(prefix), 'the storage API requests only the intended site/store');
      assert.equal(init.headers.authorization, `Bearer ${FIXTURE_TOKEN}`);
      assert.equal(init.headers.accept, 'application/json;type=signed-url');
      assert.equal(init.body, undefined);
      assert.equal(init.headers['if-match'], undefined);
      assert.equal(init.headers['if-none-match'], undefined);
      key = url.pathname.slice(prefix.length);
      handshakes.push({ method, key });
      const override = db.signIntercept?.({ method, key });
      if (override !== undefined) return override;
      const signed = `${SIGNED_ORIGIN}/blob?grant=${handshakes.length}`;
      grants.set(signed, { method, key });
      return Response.json({ url: signed });
    }
    if (directApi) {
      assert.equal(url.origin, SIGNED_ORIGIN);
      assert.equal(init.headers.authorization, undefined, 'Bearer is never sent to the signed URL');
      const grant = grants.get(url.href);
      assert.ok(grant, 'signed URL is used exactly once');
      assert.equal(method, grant.method);
      key = grant.key;
      grants.delete(url.href);
    } else {
      assert.equal(url.hostname, 'strong.invalid');
      key = decodeURIComponent(url.pathname).replace(/^\/fixture-site\/site:miva-instagram-orders\//, '');
    }
    const rec = rows.get(key);
    const call = { method, key, ifMatch: init.headers['if-match'], ifNoneMatch: init.headers['if-none-match'], body: init.body };
    calls.push(call);
    const custom = db.intercept?.(call, rec);
    if (custom !== undefined) return custom;
    if (method === 'GET') return rec ? new Response(rec.text, { status: 200, headers: { etag: rec.etag } }) : new Response(null, { status: 404 });
    assert.equal(method, 'PUT');
    assert.ok(!key.startsWith('orders/'), 'never write a full canonical card');
    assert.ok(isCredit(key) || isCandidate(key) || key.startsWith('prepayments/monobank/v1/orders/'));
    if ((call.ifNoneMatch === '*' && rec) || (call.ifMatch && call.ifMatch !== rec?.etag)) return new Response(null, { status: 412 });
    assert.ok(call.ifNoneMatch === '*' || call.ifMatch, 'a PUT must have a condition');
    return new Response(null, { status: 200, headers: { etag: set(key, call.body) } });
  };
  db.store = createMonobankPrepaymentStore({ fetchImpl, timeoutMs, applyVerifiedCredit: applyVerifiedMonobankCredit,
    ...(directApi ? { lambdaEvent } : hasUncachedEdge ? { uncachedEdgeURL: 'https://strong.invalid' } : {}),
    storeFactory: opts => directApi ? getStore({ ...opts, ...(tamperedApi ? { apiURL: tamperedApi } : {}) }) :
      getStore({ ...opts, siteID: 'fixture-site', token: 'fixture-token', edgeURL: 'https://cached.invalid' }) });
  db.bind = (card, evidence = proof(card), etag = rows.get(orderKey(card.id))?.etag) =>
    db.store.bindVerifiedMonobankPrepayment({ orderId: card.id, expectedEtag: etag, evidence });
  return db;
}

const candidateFixture = (card, db) => ({ orderId: card.id, reviewedBy: '42',
  nonce: 'h4049ubrcjNpIlw-EWM-0w', pilotStartedAt: '2026-01-02T03:04:05.001Z',
  createdAt: '2026-01-02T03:05:06.010Z', expectedEtag: db.rows.get(orderKey(card.id)).etag,
  accountId: proof().accountId, transactionId: proof().transactionId,
  amountKopecks: proof().amountKopecks, receivedAt: '2025-12-30T03:04:05.000Z' });
const candidateQuery = (c, now, overrides = {}) => ({ orderId: c.orderId, reviewedBy: c.reviewedBy,
  nonce: c.nonce, pilotStartedAt: c.pilotStartedAt, now, ...overrides });

test('candidate preview uses one protected slot, exact card, actor, nonce and pilot, and expires at five minutes', async () => {
  const card = order(); const db = fixture([card], { directApi: true });
  const candidate = candidateFixture(card, db);
  const path = candidateKey(card.id);
  assert.deepEqual(await db.store.saveMonobankCandidate({ ...candidate, payerName: 'Synthetic payer' }), { kind: 'saved' });
  assert.deepEqual(JSON.parse(db.rows.get(path).text), candidate, 'do not persist payer details');
  assert.deepEqual(await db.store.readMonobankCandidate(candidateQuery(candidate, '2026-01-02T03:10:06.009Z')),
    { kind: 'candidate', candidate });
  for (const [when, override] of [
    ['2026-01-02T03:10:06.010Z', {}],
    ['2026-01-02T03:05:06.009Z', {}],
    ['2026-01-02T03:05:07.000Z', { nonce: 'WRONGwrEIGf3iUWY5n3LAw' }],
    ['2026-01-02T03:05:07.000Z', { reviewedBy: '43' }],
    ['2026-01-02T03:05:07.000Z', { orderId: 'OTHER-CARD' }],
    ['2026-01-02T03:05:07.000Z', { pilotStartedAt: '2026-01-02T03:04:05.002Z' }]
  ]) assert.deepEqual(await db.store.readMonobankCandidate(candidateQuery(candidate, when, override)),
    { kind: 'candidate_unavailable' });
  assert.deepEqual(db.calls.filter(c => c.method === 'PUT').map(c => [c.key, c.ifNoneMatch]), [[path, '*']]);
  assert.deepEqual(db.calls.map(({ method, key }) => ({ method, key })), db.handshakes);
  assert.equal(await db.store.readVerifiedMonobankPrepayment(card.id).then(result => result.kind), 'not_bound');
});

test('candidate replacement uses CAS, invalidates the old nonce, and rejects a delayed lookup', async () => {
  const card = order(); const db = fixture([card]);
  const first = candidateFixture(card, db);
  assert.equal((await db.store.saveMonobankCandidate(first)).kind, 'saved');
  const originalEtag = db.rows.get(candidateKey(card.id)).etag;
  const next = { ...first, nonce: 'Lu4yGCQkL_7fqRTofUiSsg', createdAt: '2026-01-02T03:05:07.010Z' };
  assert.equal((await db.store.saveMonobankCandidate(next)).kind, 'saved');
  assert.equal((await db.store.readMonobankCandidate(candidateQuery(first, next.createdAt))).kind, 'candidate_unavailable');
  assert.deepEqual(await db.store.readMonobankCandidate(candidateQuery(next, next.createdAt)),
    { kind: 'candidate', candidate: next });
  assert.equal((await db.store.saveMonobankCandidate(first)).kind, 'candidate_unavailable');
  const writes = db.calls.filter(c => c.method === 'PUT');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].ifMatch, originalEtag);
});

test('malformed, future, mismatched and uncertain candidate records never produce a preview', async () => {
  const card = order(); const db = fixture([card]);
  const candidate = candidateFixture(card, db);
  const now = '2026-01-02T03:06:06.010Z';
  for (const override of [{ accountId: '0' }, { receivedAt: '2026-01-02T03:05:06.020Z' },
    { receivedAt: '2025-12-30T03:04:05.010Z' }, { receivedAt: '2025-12-30T03:04:05Z' },
    { amountKopecks: 0 }, { nonce: 'short' }, { reviewedBy: '042' }, { expectedEtag: '*invalid' },
    { createdAt: '2026-01-02T03:04:05.000Z' }, { orderId: '../other' }]) {
    assert.equal((await db.store.saveMonobankCandidate({ ...candidate, ...override })).kind, 'candidate_unavailable');
  }
  assert.equal(db.calls.length, 0);
  db.set(candidateKey(card.id), { ...candidate, untrustedField: 'unexpected' });
  assert.equal((await db.store.readMonobankCandidate(candidateQuery(candidate, now))).kind, 'candidate_unavailable');
  assert.equal((await db.store.saveMonobankCandidate({ ...candidate, createdAt: now })).kind, 'candidate_unavailable');

  const failed = fixture([card]);
  failed.intercept = call => call.method === 'PUT' ? new Response(null, { status: 403 }) : undefined;
  assert.equal((await failed.store.saveMonobankCandidate(candidateFixture(card, failed))).kind, 'store_unverified');
  assert.equal(failed.calls.filter(c => c.method === 'PUT').length, 1);
  assert.equal([...failed.rows.keys()].filter(isCandidate).length, 0);
});

test('private-card preview is stored separately from the pilot and binds to card, actor, nonce and five-minute age', async () => {
  const card = order(); const db = fixture([card], { directApi: true });
  const pilot = candidateFixture(card, db);
  const { pilotStartedAt, ...fields } = pilot;
  const candidate = { ...fields, nonce: 'Lu4yGCQkL_7fqRTofUiSsg' };
  assert.deepEqual(await db.store.saveMonobankCandidate(pilot), { kind: 'saved' });
  assert.deepEqual(await db.store.saveMonobankCardCandidate(pilot), { kind: 'candidate_unavailable' });
  assert.deepEqual(await db.store.saveMonobankCardCandidate({ ...candidate, counterName: 'Synthetic payer' }), { kind: 'saved' });
  assert.deepEqual(JSON.parse(db.rows.get(cardCandidateKey(card.id)).text), candidate);
  assert.deepEqual(JSON.parse(db.rows.get(candidateKey(card.id)).text), pilot);
  const read = (now, overrides = {}) => db.store.readMonobankCardCandidate({ orderId: card.id, reviewedBy: '42',
    nonce: candidate.nonce, now, ...overrides });
  const okAt = '2026-01-02T03:10:06.009Z';
  assert.deepEqual(await read(okAt), { kind: 'candidate', candidate });
  for (const [when, override] of [
    ['2026-01-02T03:10:06.010Z', {}],
    ['2026-01-02T03:05:06.009Z', {}],
    [okAt, { nonce: pilot.nonce }],
    [okAt, { reviewedBy: '43' }],
    [okAt, { orderId: 'OTHER-CARD' }],
    [okAt, { pilotStartedAt }]
  ]) assert.deepEqual(await read(when, override), { kind: 'candidate_unavailable' });
  assert.deepEqual(await db.store.readMonobankCandidate(candidateQuery({ ...candidate, pilotStartedAt }, okAt)),
    { kind: 'candidate_unavailable' });
  assert.deepEqual(db.calls.filter(c => c.method === 'PUT').map(c => [c.key, c.ifNoneMatch]),
    [[candidateKey(card.id), '*'], [cardCandidateKey(card.id), '*']]);
  assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id)).kind, 'not_bound');
});

test('private-card preview replacement uses CAS and rejects reordered or wrong-scope stored records', async () => {
  const card = order(); const db = fixture([card]);
  const pilot = candidateFixture(card, db);
  const { pilotStartedAt: ignored, ...first } = pilot;
  const key = cardCandidateKey(card.id);
  const next = { ...first, nonce: 'Lu4yGCQkL_7fqRTofUiSsg', createdAt: '2026-01-02T03:05:07.010Z' };
  assert.equal((await db.store.saveMonobankCardCandidate(first)).kind, 'saved');
  const previous = db.rows.get(key).etag;
  db.intercept = call => call.method === 'PUT' ? new Response(null, { status: 412 }) : undefined;
  assert.equal((await db.store.saveMonobankCardCandidate(next)).kind, 'candidate_unavailable');
  db.intercept = null;
  assert.equal((await db.store.saveMonobankCardCandidate(next)).kind, 'saved');
  assert.equal(db.calls.filter(c => c.method === 'PUT').at(-1).ifMatch, previous);
  const read = c => db.store.readMonobankCardCandidate({ orderId: card.id, reviewedBy: '42',
    nonce: c.nonce, now: next.createdAt });
  assert.deepEqual(await read(next), { kind: 'candidate', candidate: next });
  assert.equal((await read(first)).kind, 'candidate_unavailable');
  assert.equal((await db.store.saveMonobankCardCandidate(first)).kind, 'candidate_unavailable');
  db.set(key, pilot);
  assert.equal((await read(first)).kind, 'candidate_unavailable');
  assert.equal((await db.store.saveMonobankCardCandidate(next)).kind, 'candidate_unavailable');
});

test('binds exact cents after three conditional, strongly read-back writes; replays only the local overlay', async () => {
  const card = order(); const db = fixture([card]);
  const original = db.rows.get(orderKey(card.id)).text;
  const start = await db.store.readOrder(card.id);
  assert.equal(start.kind, 'found');
  assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id, card)).kind, 'not_bound');
  const bound = await db.bind(card);
  assert.equal(bound.kind, 'bound');
  assert.equal(bound.order.prepaymentReceivedAmount, 200);
  assert.equal(bound.order.prepaymentTransactionId, proof().transactionId);
  assert.equal(bound.order.prepaymentReceivedAt, proof().receivedAt);
  assert.equal(bound.order.status, 'ready_to_ship');
  assert.equal(db.rows.get(orderKey(card.id)).text, original);
  const writes = db.calls.filter(c => c.method === 'PUT');
  assert.equal(writes.length, 3);
  assert.ok(isCredit(writes[0].key));
  assert.equal(writes[0].ifNoneMatch, '*');
  assert.equal(writes[1].key, sideKey(card.id));
  assert.equal(writes[1].ifNoneMatch, '*');
  assert.equal(JSON.parse(writes[1].body).state, 'pending');
  assert.ok(writes[2].ifMatch);
  assert.equal(JSON.parse(writes[2].body).state, 'bound');
  assert.ok(writes.every(c => !c.body.includes('Synthetic buyer') && !c.body.includes('380671111111')));
  assert.equal((await db.bind(card)).kind, 'order_already_claimed');

  // An unrelated legacy full save may keep neither payment marker nor ETag.
  // Legitimate later TTN attachments do not invalidate the durable sidecar.
  const shipped = { ...card, ttn: '20450000000000', updatedAt: '2026-01-02T03:06:06.000Z' };
  db.set(orderKey(card.id), shipped);
  const loaded = await db.store.readVerifiedMonobankPrepayment(card.id, shipped);
  assert.equal(loaded.kind, 'bound');
  assert.equal(loaded.order.ttn, shipped.ttn);
  assert.equal(loaded.order.status, 'awaiting_novapay');
  for (const replacement of [{ customerName: 'Different buyer' }, { source: 'different' }, { phone: '+380671111112' },
    { instagramHandle: 'different' }, { customerOrderNumber: 'different' }, { totalAmount: 1750, codAmount: 1550 }]) {
    db.set(orderKey(card.id), { ...shipped, ...replacement });
    assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id)).kind, 'binding_conflict');
  }
});

test('same account/credit cannot bind two orders concurrently; write races on one order fail closed', async () => {
  const a = order(); const b = order('MIVA-SYNTHETIC-02');
  const db = fixture([a, b]);
  const competing = await Promise.all([db.bind(a), db.bind(b)]);
  assert.deepEqual(competing.map(x => x.kind).sort(), ['bound', 'credit_already_claimed']);
  const sides = [...db.rows.keys()].filter(k => k.startsWith('prepayments/monobank/v1/orders/'));
  assert.equal(sides.length, 1);
  assert.equal((await db.store.readVerifiedMonobankPrepayment(competing.find(x => x.order).order.id)).kind, 'bound');

  const same = fixture([a]);
  const twoCredits = await Promise.all([same.bind(a), same.bind(a, proof(a, { transactionId: 'other-credit' }))]);
  assert.deepEqual(twoCredits.map(x => x.kind).sort(), ['bound', 'order_already_claimed']);
  assert.equal((await same.store.readVerifiedMonobankPrepayment(a.id)).kind, 'bound');
});

test('binds and replays a pre-card credit for an order that already has a TTN', async () => {
  const card = attachTtn(order(), '20450000000000', '2026-01-02T03:04:08.000Z');
  const db = fixture([card]);
  const receivedAt = '2025-12-30T03:04:05.000Z';
  const bound = await db.bind(card, proof(card, { receivedAt }));
  assert.equal(bound.kind, 'bound');
  assert.equal(bound.order.prepaymentReceivedAt, receivedAt);
  assert.equal(bound.order.ttn, card.ttn);
  assert.equal(bound.order.status, 'awaiting_novapay');
  const replay = await db.store.readVerifiedMonobankPrepayment(card.id);
  assert.equal(replay.kind, 'bound');
  assert.equal(replay.order.prepaymentReceivedAt, receivedAt);
});

test('rejects stale ETag, wrong cents and invalid evidence before reserving any money', async () => {
  const card = order(); const db = fixture([card]);
  assert.equal((await db.bind(card, proof(), 'stale-etag')).kind, 'order_revision_conflict');
  for (const fields of [{ amountKopecks: 19999 }, { amountKopecks: 20000.01 }, { accountId: 'x\n' },
    { source: 'acquiring' }, { confirmed: false }, { status: 'pending' }, { direction: 'debit' },
    { receivedAt: '2026-02-31T00:00:00.000Z' }, { receivedAt: '2025-12-30T03:04:04.000Z' }]) {
    assert.equal((await db.bind(card, proof(card, fields))).kind, 'invalid_binding');
  }
  assert.ok(db.calls.every(c => c.method === 'GET'));
  assert.equal((await fixture([card], { hasUncachedEdge: false }).bind(card)).kind, 'store_unverified');
});

test('a concurrent canonical change leaves the verified credit locked but never reports a pending sidecar as bound', async () => {
  const card = order(); const db = fixture([card]);
  db.intercept = call => {
    if (call.method === 'PUT' && call.key === sideKey(card.id) && call.ifNoneMatch === '*') {
      db.set(orderKey(card.id), { ...card, phone: '+380671111112' });
    }
  };
  assert.equal((await db.bind(card)).kind, 'order_revision_conflict');
  assert.equal(JSON.parse(db.rows.get(sideKey(card.id)).text).state, 'pending');
  assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id)).kind, 'binding_conflict');
  assert.equal((await db.bind(card)).kind, 'order_already_claimed');
  assert.equal(db.calls.filter(c => c.method === 'PUT').length, 2);
});

test('403/failed writes, unknown acknowledgements and read-back disagreement cannot create successful bindings', async () => {
  const card = order();
  for (const status of [403, 429, 500, 302]) {
    const db = fixture([card]);
    db.intercept = c => c.method === 'PUT' ? new Response(null, { status, headers: { etag: 'misleading' } }) : undefined;
    assert.deepEqual(await db.bind(card), { kind: 'store_unverified' });
    assert.equal(db.calls.filter(c => c.method === 'PUT').length, 1);
    assert.equal(db.rows.size, 1);
  }
  const lost = fixture([card]);
  lost.intercept = c => {
    if (c.method !== 'PUT') return undefined;
    lost.set(c.key, c.body);
    throw new Error('dropped acknowledgement; synthetic secret');
  };
  assert.deepEqual(await lost.bind(card), { kind: 'store_unverified' });
  const other = order('MIVA-SYNTHETIC-OTHER');
  lost.intercept = null;
  lost.set(orderKey(other.id), other);
  assert.equal((await lost.bind(other)).kind, 'credit_already_claimed');
  assert.equal((await lost.store.readVerifiedMonobankPrepayment(card.id)).kind, 'not_bound');

  const mismatch = fixture([card]);
  mismatch.intercept = c => c.method === 'PUT' ? new Response(null, { status: 200, headers: { etag: 'misleading' } }) : undefined;
  assert.deepEqual(await mismatch.bind(card), { kind: 'store_unverified' });
  assert.equal(mismatch.calls.filter(c => c.method === 'PUT').length, 1);

  const timedOut = fixture([card], { timeoutMs: 8 });
  timedOut.intercept = c => c.method === 'PUT' ? new Promise(() => {}) : undefined;
  assert.deepEqual(await timedOut.bind(card), { kind: 'store_unverified' });
  assert.equal(timedOut.calls.filter(c => c.method === 'PUT').length, 1);
});

test('read-only projection requires both matching records and never trusts a manual card marker', async () => {
  const card = order(); const db = fixture([card]);
  db.set(orderKey(card.id), { ...card, prepaymentReceivedAt: proof().receivedAt });
  assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id)).kind, 'not_bound');
  assert.equal((await db.bind(card)).kind, 'bound');
  const tx = [...db.rows.keys()].find(isCredit);
  const row = db.rows.get(tx);
  db.set(tx, { ...JSON.parse(row.text), orderId: 'different' });
  assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id)).kind, 'binding_conflict');
  db.rows.delete(tx);
  assert.equal((await db.store.readVerifiedMonobankPrepayment(card.id)).kind, 'binding_conflict');
});

test('legacy runtime uses the fixed Netlify API and one scoped signed-URL operation per call', async () => {
  const first = order(); const second = order('MIVA-SYNTHETIC-02');
  const db = fixture([first, second], { directApi: true });
  assert.equal((await db.store.readOrder(first.id)).kind, 'found');
  assert.equal((await db.store.readVerifiedMonobankPrepayment(first.id)).kind, 'not_bound');
  assert.equal((await db.bind(first)).kind, 'bound');
  assert.equal((await db.bind(second)).kind, 'credit_already_claimed');
  assert.equal((await db.store.readVerifiedMonobankPrepayment(first.id)).kind, 'bound');
  assert.deepEqual(db.calls.map(({ method, key }) => ({ method, key })), db.handshakes);
  const puts = db.calls.filter(c => c.method === 'PUT');
  assert.equal(puts.length, 4);
  assert.deepEqual(puts.map(c => [c.ifNoneMatch ?? null, Boolean(c.ifMatch)]),
    [['*', false], ['*', false], [null, true], ['*', false]]);
});

test('a malformed or untrusted runtime identity, API route or signed URL opens no write', async () => {
  const card = order();
  for (const lambdaEvent of [
    { ...testLambdaEvent(), headers: { 'x-nf-site-id': `${SITE_ID}/extra` } },
    { ...testLambdaEvent(), blobs: 'bad!base64' },
    { ...testLambdaEvent(), blobs: Buffer.from('{"token":"fake.token","token":"duplicate.token","url":"https://miva.example.com"}').toString('base64') },
    { headers: testLambdaEvent().headers, body: JSON.stringify({ blobs: testLambdaEvent().blobs }) }
  ]) {
    const db = fixture([card], { directApi: true, lambdaEvent });
    assert.deepEqual(await db.bind(card), { kind: 'store_unverified' });
    assert.equal(db.handshakes.length + db.calls.length, 0);
  }
  const outsideApi = fixture([card], { directApi: true, tamperedApi: 'https://outside.example.com' });
  assert.deepEqual(await outsideApi.bind(card), { kind: 'store_unverified' });
  assert.equal(outsideApi.handshakes.length + outsideApi.calls.length, 0);
  for (const url of ['http://storage.example.com/', 'https://foo:password@storage.example.com/', 'https://127.0.0.1/',
    'https://anything.localhost/', 'https://storage.example.com:8443/', 'https://storage.example.com/#fragment']) {
    const db = fixture([card], { directApi: true });
    db.signIntercept = () => Response.json({ url });
    assert.deepEqual(await db.bind(card), { kind: 'store_unverified' });
    assert.equal(db.handshakes.length, 1);
    assert.equal(db.calls.length, 0);
  }
});

test('403 from either Netlify API signing or the signed target stops after one attempt', async () => {
  const card = order();
  const signing = fixture([card], { directApi: true });
  signing.signIntercept = c => c.method === 'PUT' ? new Response(null, { status: 403 }) : undefined;
  assert.deepEqual(await signing.bind(card), { kind: 'store_unverified' });
  assert.equal(signing.handshakes.filter(c => c.method === 'PUT').length, 1);
  assert.equal(signing.calls.filter(c => c.method === 'PUT').length, 0);
  assert.equal(signing.rows.size, 1);

  const target = fixture([card], { directApi: true });
  target.intercept = c => c.method === 'PUT' ? new Response(null, { status: 403, headers: { etag: 'misleading' } }) : undefined;
  assert.deepEqual(await target.bind(card), { kind: 'store_unverified' });
  assert.equal(target.handshakes.filter(c => c.method === 'PUT').length, 1);
  assert.equal(target.calls.filter(c => c.method === 'PUT').length, 1);
  assert.equal(target.rows.size, 1);
});
