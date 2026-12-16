import assert from 'node:assert/strict';
import test from 'node:test';
import { getStore } from '@netlify/blobs';
import { createCheckboxDeliveryAttemptStore } from '../netlify/lib/checkbox-delivery-attempt.js';
import { checkboxDeliveryAdvanceId, createCheckboxDeliveryLinkedAttemptStore } from '../netlify/lib/checkbox-delivery-linked-attempt.js';

const TTN = '20450000000011';
const ORDER = 'SYNTHETIC-ORDER';
const ATTEMPT = '47eb60d7-ecdd-42e5-b734-8d27474f542a';
const OTHER_ATTEMPT = '018b05e9-26ce-4a14-9e0c-14d213773ce8';
const PROJECT = '13beac88-eea8-4865-bcf9-ad1f32a8358a';
const START = '2026-01-02T03:04:05.000Z';
const RECOVERY = '2026-01-02T03:04:05.500Z';
const OBSERVED = '2026-01-02T03:04:06.000Z';
const DONE = '2026-01-02T03:04:07.000Z';
const PROJECT_STARTED = '2026-01-02T03:04:08.000Z';
const CREATED = '2026-01-02T03:04:09.000Z';
const RELATION = 'synthetic-relation';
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
function fixture({ timeoutMs = 1000, lambdaEvent = event } = {}) {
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
  const options = { lambdaEvent, fetchImpl, storeFactory(options) {
    assert.equal(options.consistency, 'strong');
    assert.equal(options.edgeURL, undefined);
    return getStore(options);
  }, timeoutMs };
  db.store = createCheckboxDeliveryLinkedAttemptStore(options);
  db.plain = createCheckboxDeliveryAttemptStore(options);
  return db;
}


const writes = db => db.calls.filter(c => c.method === 'PUT' && c.phase === 'blob');
const args = (receipt, extra = {}) => ({ ttn: receipt.record.ttn, orderId: receipt.record.orderId,
  attemptId: receipt.record.attemptId, etag: receipt.etag, ...extra });
const replyAdvance = (reserved, extra = {}) => args(reserved, { receiptId: reserved.record.advanceId,
  relationId: RELATION, confirmedAt: DONE, ...extra });

test('advance UUID is stable, scoped to only the exact TTN and stored before a first fiscal POST', async () => {
  const id = checkboxDeliveryAdvanceId(TTN);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.equal(checkboxDeliveryAdvanceId(TTN), id);
  assert.notEqual(checkboxDeliveryAdvanceId('20450000000012'), id);
  const db = fixture();
  for (const bad of [TTN + '\n', Number(TTN), '../path', '', TTN + '4']) {
    assert.equal(checkboxDeliveryAdvanceId(bad), null);
    assert.deepEqual(await db.store.claimAdvance({ ...attempt, ttn: bad }), { kind: 'claim_unverified' });
  }
  assert.deepEqual(await db.store.claimAdvance({ ...attempt, advanceId: PROJECT }), { kind: 'claim_unverified' });
  assert.equal(db.calls.length, 0);
  assert.deepEqual(await db.store.read(TTN), { kind: 'absent' });
  const result = await db.store.claimAdvance({ ...attempt, advanceId: id, ignored: 'bank-token-never-keep' });
  const record = { version: 2, state: 'advance_reserved', ...attempt, advanceId: id };
  assert.deepEqual(result, { kind: 'claimed', record, etag: db.rows.get(pathFor(TTN)).etag });
  assert.deepEqual(JSON.parse(db.rows.get(pathFor(TTN)).text), record);
  assert.equal(writes(db)[0].ifNoneMatch, '*');
  assert.deepEqual(await db.store.claimAdvance(attempt), { kind: 'already_claimed' });
  assert.deepEqual(await db.store.read(TTN), { kind: 'record', record, etag: result.etag });
});

test('same-TTN claims cannot race or duplicate across the linked and plain pilot modes', async () => {
  const db = fixture();
  const linked = await db.store.claimAdvance(attempt);
  assert.equal(linked.kind, 'claimed');
  assert.deepEqual(await db.plain.claim(attempt), { kind: 'already_claimed' });
  assert.deepEqual(await db.plain.read(TTN), { kind: 'unverified' });
  const ttn = '20450000000012';
  assert.equal((await db.plain.claim({ ...attempt, ttn })).kind, 'claimed');
  assert.deepEqual(await db.store.claimAdvance({ ...attempt, ttn }), { kind: 'already_claimed' });
  assert.deepEqual(await db.store.read(ttn), { kind: 'unverified' });
  const raceTtn = '20450000000013';
  const claims = await Promise.all([db.store.claimAdvance({ ...attempt, ttn: raceTtn }),
    db.store.claimAdvance({ ...attempt, ttn: raceTtn, orderId: 'OTHER-ORDER', attemptId: OTHER_ATTEMPT }),
    db.plain.claim({ ...attempt, ttn: raceTtn })]);
  assert.deepEqual(claims.map(x => x.kind).sort(), ['already_claimed', 'already_claimed', 'claimed']);
});

test('strong CAS advances processing to confirmed link to a single linked-project reservation and final project', async () => {
  const db = fixture();
  const reserved = await db.store.claimAdvance(attempt);
  const staged = await db.store.markAdvanceProcessing(args(reserved, { receiptId: reserved.record.advanceId, observedAt: OBSERVED }));
  assert.equal(staged.kind, 'advance_processing');
  assert.equal(staged.record.receiptId, reserved.record.advanceId);
  assert.equal(staged.record.advanceObservedAt, OBSERVED);
  assert.deepEqual(await db.store.claimAdvance(attempt), { kind: 'already_claimed' });
  assert.deepEqual(await db.store.claimProject(args(staged, { startedAt: PROJECT_STARTED })), { kind: 'unverified' });
  assert.deepEqual(await db.store.confirmAdvance(replyAdvance(reserved)), { kind: 'unverified' });
  const done = await db.store.confirmAdvance(replyAdvance(staged));
  assert.equal(done.kind, 'advance_done');
  assert.equal(done.record.relationId, RELATION);
  assert.equal(done.record.advanceConfirmedAt, DONE);
  const projectResults = await Promise.all([
    db.store.claimProject(args(done, { startedAt: PROJECT_STARTED })),
    db.store.claimProject(args(done, { startedAt: PROJECT_STARTED }))
  ]);
  assert.deepEqual(projectResults.map(x => x.kind).sort(), ['project_claimed', 'unverified']);
  const claimed = projectResults.find(x => x.kind === 'project_claimed');
  assert.equal(claimed.record.state, 'project_reserved');
  assert.equal(claimed.record.projectStartedAt, PROJECT_STARTED);
  assert.deepEqual(await db.store.claimProject(args(claimed, { startedAt: CREATED })), { kind: 'unverified' });
  const completed = await db.store.confirmProject(args(claimed, { projectId: PROJECT, createdAt: CREATED }));
  assert.equal(completed.kind, 'created');
  assert.equal(completed.record.projectId, PROJECT);
  assert.equal(completed.record.createdAt, CREATED);
  assert.deepEqual(await db.store.read(TTN), { kind: 'record', record: completed.record, etag: completed.etag });
  assert.deepEqual(await db.store.confirmProject(args(claimed, { projectId: PROJECT, createdAt: CREATED })), { kind: 'unverified' });
  assert.equal(writes(db).filter(c => c.ifNoneMatch).length, 2, 'one reservation and one rejected duplicate');
  assert.equal(new Set(writes(db).filter(c => c.ifMatch).map(c => c.ifMatch)).size, 4);
});

test('project-only recovery has one durable winner and cannot use a different receipt relation', async () => {
  const db = fixture();
  const reserved = await db.store.claimAdvance(attempt);
  const done = await db.store.confirmAdvance(replyAdvance(reserved));
  const project = await db.store.claimProject(args(done, { startedAt: PROJECT_STARTED }));
  const claim = args(project, { relationId: RELATION, reservedAt: CREATED });
  assert.deepEqual(await db.store.reserveProjectRecovery({ ...claim, relationId: 'other' }), { kind: 'unverified' });
  const racing = await Promise.all([db.store.reserveProjectRecovery(claim), db.store.reserveProjectRecovery(claim)]);
  assert.deepEqual(racing.map(r => r.kind).sort(), ['project_recovery_reserved', 'unverified']);
  const next = racing.find(r => r.kind === 'project_recovery_reserved');
  assert.equal(next.record.projectRecoveryReservedAt, CREATED);
  assert.equal(next.record.receiptId, done.record.receiptId);
  assert.deepEqual(await db.store.reserveProjectRecovery(args(next,
    { relationId: RELATION, reservedAt: '2026-01-02T03:04:10.000Z' })), { kind: 'unverified' });
  assert.deepEqual(await db.store.confirmProject(args(next, { projectId: PROJECT, createdAt: PROJECT_STARTED })), { kind: 'unverified' });
  const completed = await db.store.confirmProject(args(next, { projectId: PROJECT, createdAt: CREATED }));
  assert.equal(completed.kind, 'created');
  assert.equal(completed.record.projectRecoveryReservedAt, CREATED);
});

test('one recovery claimant can win the original reservation revision, and later transitions preserve its timestamp', async () => {
  const db = fixture();
  const reserved = await db.store.claimAdvance(attempt);
  const observed = await db.store.read(TTN);
  assert.equal(observed.record.advanceRecoveryReservedAt, undefined);
  const requests = await Promise.all([
    db.store.reserveAdvanceRecovery(args(observed, { reservedAt: RECOVERY })),
    db.store.reserveAdvanceRecovery(args(observed, { reservedAt: OBSERVED }))
  ]);
  assert.deepEqual(requests.map(x => x.kind).sort(), ['recovery_reserved', 'unverified']);
  const recovery = requests.find(x => x.kind === 'recovery_reserved');
  const recoveryAt = recovery.record.advanceRecoveryReservedAt;
  assert.ok([RECOVERY, OBSERVED].includes(recoveryAt));
  assert.equal(recovery.record.state, 'advance_reserved');
  assert.equal(recovery.record.attemptId, reserved.record.attemptId);
  assert.equal(recovery.record.advanceId, reserved.record.advanceId);
  assert.notEqual(recovery.etag, reserved.etag);
  assert.deepEqual(await db.store.reserveAdvanceRecovery(args(recovery, { reservedAt: PROJECT_STARTED })), { kind: 'unverified' });
  assert.deepEqual(await db.store.confirmAdvance(replyAdvance(reserved)), { kind: 'unverified' });
  assert.deepEqual(await db.store.confirmAdvance(replyAdvance(recovery, { confirmedAt: START })), { kind: 'unverified' });
  const pending = await db.store.markAdvanceProcessing(args(recovery, { receiptId: recovery.record.advanceId, observedAt: OBSERVED }));
  assert.equal(pending.kind, 'advance_processing');
  assert.equal(pending.record.advanceRecoveryReservedAt, recoveryAt);
  const done = await db.store.confirmAdvance(replyAdvance(pending));
  const project = await db.store.claimProject(args(done, { startedAt: PROJECT_STARTED }));
  const created = await db.store.confirmProject(args(project, { projectId: PROJECT, createdAt: CREATED }));
  assert.equal(created.kind, 'created');
  assert.equal(created.record.advanceRecoveryReservedAt, recoveryAt);
  assert.equal(created.record.advanceId, reserved.record.advanceId);
  const final = await db.store.read(TTN);
  assert.deepEqual(final, { kind: 'record', record: created.record, etag: created.etag });
  assert.deepEqual(await db.store.reserveAdvanceRecovery(args(final, { reservedAt: CREATED })), { kind: 'unverified' });
});

test('recovery cannot change ownership, revive pending advances, or restore a claim after losing a commit acknowledgement', async () => {
  const db = fixture();
  const reserved = await db.store.claimAdvance(attempt);
  const baseline = writes(db).length;
  for (const patch of [{ orderId: 'OTHER' }, { attemptId: OTHER_ATTEMPT }, { etag: 'wrong' },
    { ttn: '20450000000012' }, { reservedAt: START }, { reservedAt: '2026-01-02T03:04:04.000Z' },
    { reservedAt: '2026-01-02T03:04:06Z' }, { reservedAt: undefined }]) {
    assert.deepEqual(await db.store.reserveAdvanceRecovery(args(reserved, { reservedAt: RECOVERY, ...patch })), { kind: 'unverified' });
  }
  assert.equal(writes(db).length, baseline);
  db.intercept = (call, rows) => {
    if (call.phase !== 'blob' || call.method !== 'PUT') return undefined;
    assert.equal(call.ifMatch, reserved.etag);
    rows.set(call.path, { text: call.body, etag: '"lost-recovery-ack"' });
    throw Error('private upstream text must not escape');
  };
  assert.deepEqual(await db.store.reserveAdvanceRecovery(args(reserved, { reservedAt: RECOVERY })), { kind: 'unverified' });
  db.intercept = null;
  const nowReserved = await db.store.read(TTN);
  assert.equal(nowReserved.record.advanceRecoveryReservedAt, RECOVERY);
  assert.deepEqual(await db.store.reserveAdvanceRecovery(args(nowReserved, { reservedAt: OBSERVED })), { kind: 'unverified' });
  assert.equal(writes(db).length, baseline + 1);

  const other = await db.store.claimAdvance({ ...attempt, ttn: '20450000000012' });
  const pending = await db.store.markAdvanceProcessing(args(other, { receiptId: other.record.advanceId, observedAt: OBSERVED }));
  assert.equal(pending.kind, 'advance_processing');
  assert.deepEqual(await db.store.reserveAdvanceRecovery(args(pending, { reservedAt: DONE })), { kind: 'unverified' });
});

test('wrong object, stage, receipt or relation, stale revision, or reversed time cannot mutate durable state', async () => {
  const db = fixture();
  const reserved = await db.store.claimAdvance(attempt);
  assert.deepEqual(await db.store.claimProject(args(reserved, { startedAt: OBSERVED })), { kind: 'unverified' });
  assert.deepEqual(await db.store.confirmProject(args(reserved, { projectId: PROJECT, createdAt: DONE })), { kind: 'unverified' });
  for (const patch of [{ orderId: 'OTHER' }, { attemptId: OTHER_ATTEMPT }, { etag: 'wrong' },
    { ttn: '20450000000012' }, { receiptId: PROJECT }, { observedAt: '2026-01-02T03:04:04.000Z' }]) {
    const input = args(reserved, { receiptId: reserved.record.advanceId, observedAt: OBSERVED, ...patch });
    assert.deepEqual(await db.store.markAdvanceProcessing(input), { kind: 'unverified' });
  }
  for (const patch of [{ orderId: 'OTHER' }, { receiptId: PROJECT }, { relationId: '' },
    { relationId: 'secret\nnot-valid' }, { confirmedAt: '2026-01-02T03:04:04.000Z' }]) {
    assert.deepEqual(await db.store.confirmAdvance(replyAdvance(reserved, patch)), { kind: 'unverified' });
  }
  assert.equal(writes(db).length, 1);
  const done = await db.store.confirmAdvance(replyAdvance(reserved));
  assert.equal(done.kind, 'advance_done');
  assert.equal(done.record.advanceObservedAt, undefined);
  assert.deepEqual(await db.store.claimProject(args(done, { startedAt: OBSERVED })), { kind: 'unverified' });
  assert.deepEqual(await db.store.markAdvanceProcessing(args(done, { receiptId: done.record.advanceId, observedAt: CREATED })),
    { kind: 'unverified' });
  const claimed = await db.store.claimProject(args(done, { startedAt: PROJECT_STARTED }));
  for (const patch of [{ orderId: 'OTHER' }, { attemptId: OTHER_ATTEMPT }, { etag: done.etag },
    { projectId: 'malformed' }, { createdAt: DONE }]) {
    assert.deepEqual(await db.store.confirmProject(args(claimed, { projectId: PROJECT, createdAt: CREATED, ...patch })),
      { kind: 'unverified' });
  }
  assert.equal(writes(db).length, 3, 'successful lane only: initial, advance DONE, and project reservation');
});

test('unknown initial or project claim never allows authority to POST again, even if a blob write committed but reply was lost', async () => {
  const db = fixture();
  db.intercept = (call, rows) => {
    if (call.phase !== 'blob' || call.method !== 'PUT') return undefined;
    rows.set(call.path, { text: call.body, etag: '"lost-advance-ack"' });
    throw Error('private upstream text must not escape');
  };
  assert.deepEqual(await db.store.claimAdvance(attempt), { kind: 'claim_unverified' });
  assert.equal(writes(db).length, 1);
  db.intercept = null;
  assert.deepEqual(await db.store.claimAdvance(attempt), { kind: 'already_claimed' });
  const uncertain = await db.store.read(TTN);
  assert.equal(uncertain.record.state, 'advance_reserved');
  assert.deepEqual(await db.store.claimProject(args(uncertain, { startedAt: PROJECT_STARTED })), { kind: 'unverified' });

  // An independently verified GET of that deterministic advance receipt can
  // prove DONE without ever reissuing the advance POST.
  const done = await db.store.confirmAdvance(replyAdvance(uncertain));
  assert.equal(done.kind, 'advance_done');
  db.intercept = (call, rows) => {
    if (call.phase !== 'blob' || call.method !== 'PUT') return undefined;
    rows.set(call.path, { text: call.body, etag: '"lost-project-ack"' });
    throw Error('private upstream text must not escape');
  };
  assert.deepEqual(await db.store.claimProject(args(done, { startedAt: PROJECT_STARTED })), { kind: 'unverified' });
  db.intercept = null;
  const unknownProject = await db.store.read(TTN);
  assert.equal(unknownProject.record.state, 'project_reserved');
  const before = writes(db).length;
  assert.deepEqual(await db.store.claimProject(args(unknownProject, { startedAt: CREATED })), { kind: 'unverified' });
  assert.deepEqual(await db.store.claimProject(args(done, { startedAt: CREATED })), { kind: 'unverified' });
  assert.equal(writes(db).length, before, 'do not authorize another project POST');
});

test('proof requires real signed responses, not faulty SDK modified=true, stale bytes, or corrupt state', async () => {
  const db = fixture();
  db.intercept = call => call.phase === 'blob' && call.method === 'PUT' ?
    new Response(null, { status: 403, headers: { etag: 'untrusted' } }) : undefined;
  assert.deepEqual(await db.store.claimAdvance(attempt), { kind: 'claim_unverified' });
  assert.equal(db.calls.length, 2);
  db.intercept = call => call.phase === 'sign' && call.method === 'GET' ?
    new Response(null, { status: 404 }) : undefined;
  assert.deepEqual(await db.store.read(TTN), { kind: 'unverified' });
  db.intercept = call => call.phase === 'blob' && call.method === 'PUT' ?
    new Response(null, { status: 200, headers: { etag: 'phantom' } }) : undefined;
  assert.deepEqual(await db.store.claimAdvance(attempt), { kind: 'claim_unverified' });
  db.intercept = null;
  const claimed = await db.store.claimAdvance(attempt);
  for (const text of [
    JSON.stringify({ ...claimed.record, advanceId: PROJECT }),
    JSON.stringify({ ...claimed.record, ttn: '20450000000012' }),
    JSON.stringify({ ...claimed.record, private: 'do not retain extras' }),
    JSON.stringify({ ...claimed.record, advanceRecoveryReservedAt: START }),
    JSON.stringify({ ...claimed.record, advanceRecoveryReservedAt: '2026-01-02T03:04:06Z' }),
    JSON.stringify({ ...claimed.record, state: 'advance_processing', advanceRecoveryReservedAt: DONE,
      advanceObservedAt: OBSERVED, receiptId: claimed.record.advanceId }),
    JSON.stringify({ ...claimed.record, state: 'advance_done', receiptId: claimed.record.advanceId }),
    '{"state":"advance_reserved","state":"advance_done"}'
  ]) {
    db.rows.set(pathFor(TTN), { text, etag: claimed.etag });
    assert.deepEqual(await db.store.read(TTN), { kind: 'unverified' });
  }
});
