import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLinkedCheckoutBeforeWaybill, linkedRegisterShiftKey } from '../netlify/lib/checkbox-delivery-linked.js';
import { createWaybillClaim } from '../netlify/lib/nova-poshta-claim.js';

const start = '2026-12-14T18:00:00.000Z';
const preClose = Date.parse('2026-12-14T20:45:00.000Z');
const makeEnv = () => ({ MIVA_CHECKBOX_LINKED_START_AT: start, MIVA_CHECKBOX_LINKED_AUTO_OPEN: 'enabled',
  MIVA_CHECKBOX_LINKED_ADVANCE_MODE: 'enabled',
  MIVA_CHECKBOX_LINKED_FISCAL_REGISTER: '4000000009', MIVA_CHECKBOX_DELIVERY_TAX_CODE: '8',
  CHECKBOX_CASHIER_PIN: '654321', CHECKBOX_LICENSE_KEY: 'synthetic-only-license' });
const accepted = { preview: { start } };

test('one stable auto-open shift UUID per confirmed register and Kyiv day, including next day before UTC midnight', () => {
  const ref = '4000000009';
  const first = linkedRegisterShiftKey(ref, preClose);
  assert.equal(first.day, '2026-12-14');
  assert.match(first.shiftId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.deepEqual(first, linkedRegisterShiftKey(ref, preClose + 60_000));
  assert.notEqual(first.shiftId, linkedRegisterShiftKey('4000000010', preClose).shiftId);
  const midnight = linkedRegisterShiftKey(ref, Date.parse('2026-12-14T22:10:00.000Z'));
  assert.equal(midnight.day, '2026-12-15');
  assert.notEqual(first.shiftId, midnight.shiftId);
});

test('no attempt when opt-in is missing, preview is stale, or Kyiv closing window is active', async () => {
  const env = makeEnv();
  for (const clock of ['2026-12-14T21:24:59.999Z', '2026-12-14T21:25:00.000Z',
    '2026-12-14T21:30:00.000Z', '2026-12-14T22:04:59.999Z', '2026-12-14T22:05:00.000Z']) {
    const now = () => Date.parse(clock);
    let calls = 0;
    const verify = async () => { calls += 1; return { kind: 'register_ready' }; };
    const result = await checkLinkedCheckoutBeforeWaybill(accepted, { env, now, verify });
    const blocked = /T21:(?:25|30):|T22:04:/u.test(clock);
    assert.equal(result.kind, blocked ? 'shift_closing_window' : 'register_ready');
    assert.equal(calls, blocked ? 0 : 1);
  }
  env.MIVA_CHECKBOX_LINKED_AUTO_OPEN = '';
  await checkLinkedCheckoutBeforeWaybill(accepted, { env, now: () => preClose,
    verify: async options => { assert.equal(options.autoOpen, undefined); return { kind: 'register_ready' }; } });
  const stale = await checkLinkedCheckoutBeforeWaybill({}, { env, now: () => preClose,
    verify: () => assert.fail('must not contact the provider on a stale preview') });
  assert.equal(stale.kind, 'not_configured');
});

test('exactly one claimant can POST and a gate change between claim and send cancels the write', async () => {
  const env = makeEnv(), keys = new Set();
  let writes = 0;
  const claim = async key => {
    if (keys.has(key)) return { kind: 'already_claimed' };
    keys.add(key);
    return { kind: 'claimed' };
  };
  const verify = async ({ autoOpen }) => {
    assert.equal(autoOpen.shiftId, linkedRegisterShiftKey('4000000009', preClose).shiftId);
    assert.equal(autoOpen.acceptOpenedAt(new Date(preClose).toISOString()), true);
    assert.equal(autoOpen.acceptOpenedAt(new Date(preClose - 3_600_000).toISOString()), false);
    if (!await autoOpen.beforeOpen()) return { kind: 'shift_open_not_sent' };
    writes += 1;
    return { kind: 'shift_open_unverified' }; // The open may have been accepted; never replay.
  };
  const options = { env, now: () => preClose, claim, verify };
  const result = await Promise.all([checkLinkedCheckoutBeforeWaybill(accepted, options),
    checkLinkedCheckoutBeforeWaybill(accepted, options)]);
  assert.equal(writes, 1);
  assert.deepEqual(new Set(result.map(item => item.kind)), new Set(['shift_open_not_sent', 'shift_open_unverified']));
  keys.clear();
  const raced = await checkLinkedCheckoutBeforeWaybill(accepted, { ...options, claim: async key => {
    const result = await claim(key);
    env.MIVA_CHECKBOX_LINKED_AUTO_OPEN = '';
    return result;
  } });
  assert.equal(raced.kind, 'shift_open_not_sent');
  assert.equal(writes, 1);
});

test('shift-open uses its own conditional storage namespace, never the existing TTN journal', async () => {
  const records = [];
  const storeFactory = () => ({ set: async (key, value, options) => {
    records.push({ key, value, options });
    return { modified: true, etag: 'synthetic-etag' };
  } });
  const reserve = createWaybillClaim({ namespace: 'checkbox-linked-open-shift', storeFactory });
  assert.equal((await reserve('4000000009-2026-12-14')).kind, 'claimed');
  assert.equal(records[0].key, 'actions/checkbox-linked-open-shift/4000000009-2026-12-14.json');
  assert.equal(records[0].options.onlyIfNew, true);
});
