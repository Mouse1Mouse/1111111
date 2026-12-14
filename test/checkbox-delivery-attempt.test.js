import assert from 'node:assert/strict';
import test from 'node:test';
import { getStore } from '@netlify/blobs';
import { createCheckboxDeliveryAttemptStore } from '../netlify/lib/checkbox-delivery-attempt.js';

const TTN = '20450000000011';
const ORDER = 'SYNTHETIC-ORDER';
const ATTEMPT = '47eb60d7-ecdd-42e5-b734-8d27474f542a';
const OTHER_ATTEMPT = '018b05e9-26ce-4a14-9e0c-14d213773ce8';
const PROJECT = '13beac88-eea8-4865-bcf9-ad1f32a8358a';
const START = '2026-01-02T03:04:05.000Z';
const CREATED = '2026-01-02T03:04:07.000Z';
const SITE = 'e14ede62-afcc-48cb-8b64-f29e38370cc1';
const TOKEN = 'synthetic.runtime.token';
const SIGNING = 'https://api.netlify.com';
const STORAGE = 'https://storage.example.com';
const pathFor = waybill => `actions/checkbox-delivery/${waybill}.json`;
const attempt = { ttn: TTN, orderId: ORDER, attemptId: ATTEMPT, startedAt: START };
const event = { headers: { 'x-nf-site-id': SITE },
  blobs: Buffer.from(JSON.stringify({ token: TOKEN, url: 'https://unused-cache.example.com' })).toString('base64') };

// This models the real SDK's two-step signed URL transport with synthetic fetch.
// No request in this unit test can reach the internet.
function fixture({ timeoutMs = 100, lambdaEvent = event } = {}) {
  const rows = new Map(); const calls = []; const grants = new Map();
  let version = 0;
  const db = { rows, calls, intercept: null };
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const method = init.method.toUpperCase();
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    const ifMatch = headers.get('if-match');
    const ifNoneMatch = headers.get('if-none-match');
    let path;
    if (url.origin === SIGNING) {
      const prefix = `/api/v1/blobs/${SITE}/site:miva-instagram-orders/`;
      assert.ok(url.pathname.startsWith(prefix));
      path = url.pathname.slice(prefix.length);
      assert.match(path, /^actions\/checkbox-delivery\/[0-9]{14}\.json$/u);
      assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
      assert.equal(headers.get('accept'), 'application/json;type=signed-url');
      assert.equal(ifMatch, null);
      assert.equal(ifNoneMatch, null);
      assert.equal(init.body, undefined);
      const call = { phase: 'sign', method, path };
      calls.push(call);
      const error = db.intercept?.(call, rows);
      if (error !== undefined) return error;
      const signed = `${STORAGE}/synthetic?grant=${calls.length}`;
      grants.set(signed, { method, path });
      return Response.json({ url: signed });
    }
    assert.equal(url.origin, STORAGE);
    assert.equal(headers.get('authorization'), null);
    const grant = grants.get(url.href);
    assert.ok(grant, 'signed URL must be used exactly once');
    grants.delete(url.href);
    assert.equal(method, grant.method);
    path = grant.path;
    const call = { phase: 'blob', method, path, ifMatch, ifNoneMatch, body: init.body };
    calls.push(call);
    const error = db.intercept?.(call, rows);
    if (error !== undefined) return error;
    const existing = rows.get(path);
    if (method === 'GET') return existing
      ? new Response(existing.text, { status: 200, headers: { etag: existing.etag } })
      : new Response(null, { status: 404 });
    assert.equal(method, 'PUT');
    assert.ok((ifNoneMatch === '*') !== Boolean(ifMatch), 'must use exactly one CAS condition');
    if ((ifNoneMatch === '*' && existing) || (ifMatch && ifMatch !== existing?.etag)) return new Response(null, { status: 412 });
    const etag = `"synthetic-${++version}"`;
    rows.set(path, { text: init.body, etag });
    return new Response(null, { status: 200, headers: { etag } });
  };
  db.store = createCheckboxDeliveryAttemptStore({ lambdaEvent, fetchImpl, storeFactory(options) {
    assert.equal(options.consistency, 'strong');
    assert.equal(options.edgeURL, undefined);
    return getStore(options);
  }, timeoutMs });
  return db;
}

test('one TTN is reserved globally before a provider attempt, including concurrent or different order claims', async () => {
  const { store, rows, calls } = fixture();
  assert.deepEqual(await store.read(TTN), { kind: 'absent' });
  const other = { ...attempt, orderId: 'OTHER-ORDER', attemptId: OTHER_ATTEMPT };
  const claims = await Promise.all([store.claim({ ...attempt, ignored: 'untrusted-data' }), store.claim(other)]);
  assert.deepEqual(claims.map(x => x.kind).sort(), ['already_claimed', 'claimed']);
  const winner = claims.findIndex(x => x.kind === 'claimed');
  const claim = claims[winner];
  const expected = { version: 1, state: 'unknown', ...[attempt, other][winner] };
  assert.deepEqual(await store.read(TTN), { kind: 'record', record: expected });
  assert.deepEqual(JSON.parse(rows.get(pathFor(TTN)).text), expected, 'no metadata about the recipient or provider kept');
  assert.equal(claim.etag, rows.get(pathFor(TTN)).etag);
  assert.equal((await store.claim(attempt)).kind, 'already_claimed');
  assert.ok(calls.filter(c => c.method === 'PUT' && c.phase === 'blob').every(c => c.ifNoneMatch === '*'));
});

test('a provider project is recorded only with matching IDs, original revision, and monotonic time', async () => {
  const { store, calls } = fixture();
  const claim = await store.claim(attempt);
  const input = { ...attempt, etag: claim.etag, projectId: PROJECT, createdAt: CREATED };
  const getWrites = () => calls.filter(c => c.phase === 'blob' && c.method === 'PUT');
  for (const patch of [{ etag: 'wrong-etag' }, { orderId: 'OTHER' }, { attemptId: OTHER_ATTEMPT },
    { projectId: 'not-a-project-id' }, { createdAt: '2026-01-02T03:04:04.000Z' }]) {
    assert.deepEqual(await store.confirmCreated({ ...input, ...patch }), { kind: 'unverified' });
  }
  assert.equal(getWrites().length, 1, 'a mismatched confirmation must not write');
  const expected = { version: 1, state: 'created', ...attempt, projectId: PROJECT, createdAt: CREATED };
  assert.deepEqual(await store.confirmCreated(input), { kind: 'created', record: expected });
  assert.equal(getWrites()[1].ifMatch, claim.etag);
  assert.deepEqual(await store.read(TTN), { kind: 'record', record: expected });
  assert.deepEqual(await store.confirmCreated(input), { kind: 'unverified' });
  assert.equal(getWrites().length, 2, 'a finished attempt cannot be overwritten or retried');
  assert.equal((await store.claim(attempt)).kind, 'already_claimed');
});

test('a CAS conflict during confirmation leaves an unknown attempt blocked', async () => {
  const db = fixture();
  const claimed = await db.store.claim(attempt);
  db.intercept = call => call.phase === 'blob' && call.method === 'PUT' ? new Response(null, { status: 412 }) : undefined;
  const confirm = { ...attempt, etag: claimed.etag, projectId: PROJECT, createdAt: CREATED };
  assert.deepEqual(await db.store.confirmCreated(confirm), { kind: 'unverified' });
  db.intercept = null;
  assert.equal((await db.store.read(TTN)).record.state, 'unknown');
  assert.equal((await db.store.claim(attempt)).kind, 'already_claimed');
});

test('only an exact signed storage 404 proves absence; malformed, mismatched and untrusted responses fail closed', async () => {
  const { store, rows } = fixture();
  const result = await store.claim(attempt);
  for (const body of [
    '{',
    JSON.stringify({ version: 1, state: 'unknown', ...attempt, ttn: '20450000000012' }),
    JSON.stringify({ version: 1, state: 'unknown', ...attempt, donorPhone: 'untrusted-added-field' }),
    JSON.stringify({ version: 1, state: 'created', ...attempt }),
    '{"version":1,"version":1,"state":"unknown"}',
    ' '.repeat(2049)
  ]) {
    rows.set(pathFor(TTN), { text: body, etag: result.etag });
    assert.deepEqual(await store.read(TTN), { kind: 'unverified' });
  }
  for (const status of [403, 404, 500]) {
    const db = fixture();
    db.intercept = call => call.phase === 'sign' ? new Response(null, { status }) : undefined;
    assert.deepEqual(await db.store.read(TTN), { kind: 'unverified' });
    assert.equal(db.calls.length, 1, 'a signing error cannot be retried or prove missing project');
  }
});

test('real SDK cannot report a claim after an unexpected write response or without exact readback', async () => {
  for (const status of [202, 302, 403, 429, 500]) {
    const db = fixture();
    db.intercept = call => call.phase === 'blob' ? new Response(null, { status, headers: { etag: 'imaginary' } }) : undefined;
    assert.deepEqual(await db.store.claim(attempt), { kind: 'claim_unverified' });
    assert.equal(db.calls.length, 2, 'the SDK must not retry an uncertain PUT');
  }
  const db = fixture();
  db.intercept = call => call.phase === 'blob' && call.method === 'PUT'
    ? new Response(null, { status: 200, headers: { etag: 'not-durable' } }) : undefined;
  assert.deepEqual(await db.store.claim(attempt), { kind: 'claim_unverified' });
  assert.equal(db.calls.filter(c => c.phase === 'blob' && c.method === 'GET').length, 1);
});

test('rejects invalid TTNs and runtime identity before networking, and signed URLs must be safe and bounded', async () => {
  const db = fixture();
  for (const ttn of ['../foo', `${TTN}\n`, TTN + '1', Number(TTN)]) {
    assert.deepEqual(await db.store.claim({ ...attempt, ttn }), { kind: 'claim_unverified' });
    assert.deepEqual(await db.store.read(ttn), { kind: 'unverified' });
    assert.deepEqual(await db.store.confirmCreated({ ...attempt, ttn, etag: 'irrelevant', projectId: PROJECT, createdAt: CREATED }),
      { kind: 'unverified' });
  }
  assert.equal(db.calls.length, 0);
  const noIdentity = fixture({ lambdaEvent: null });
  assert.deepEqual(await noIdentity.store.claim(attempt), { kind: 'claim_unverified' });
  assert.equal(noIdentity.calls.length, 0);
  for (const url of ['http://storage.example.com/x', 'https://user:password@storage.example.com/x',
    'https://127.0.0.1/x', 'https://blob.internal/x']) {
    const unsafe = fixture();
    unsafe.intercept = () => Response.json({ url });
    assert.deepEqual(await unsafe.store.claim(attempt), { kind: 'claim_unverified' });
    assert.equal(unsafe.calls.length, 1, 'do not contact an untrusted signed destination');
  }
});

test('a timed-out claim is uncertain and a late response is cancelled without retrying', async () => {
  const db = fixture({ timeoutMs: 20 });
  let lateCancelled = false;
  db.intercept = call => call.phase === 'blob' ? new Promise(resolve => setTimeout(() => {
    const body = new ReadableStream({ cancel() { lateCancelled = true; } });
    resolve(new Response(body, { status: 200, headers: { etag: 'late' } }));
  }, 50)) : undefined;
  assert.deepEqual(await db.store.claim(attempt), { kind: 'claim_unverified' });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(db.calls.length, 2, 'exactly one signing request and one attempted PUT');
  assert.equal(lateCancelled, true);
});
