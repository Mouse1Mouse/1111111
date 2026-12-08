import test from 'node:test';
import assert from 'node:assert/strict';
import { createWaybillClaim } from '../netlify/lib/nova-poshta-claim.js';

function fixture(status, etag = 'synthetic-etag') {
  let calls = 0;
  const fetchImpl = async (_url, init) => { calls++; assert.equal(init.redirect, 'error');
    return new Response(null, { status, headers: etag ? { etag } : {} }); };
  // Model only the SDK bug: a non-412 HTTP response is otherwise reported as
  // modified even for errors. The boundary must reject the response first.
  const storeFactory = ({ fetch }) => ({ async set(key, body, opts) {
    assert.match(key, /^actions\/create-ttn\//); assert.equal(opts.onlyIfNew, true);
    assert.equal(JSON.parse(body).state, 'processing');
    const response = await fetch('https://synthetic.invalid', { method: 'PUT' });
    return response.status === 412 ? { modified: false } : { modified: true, etag: response.headers.get('etag') || '' };
  } });
  return { claim: createWaybillClaim({ fetchImpl, storeFactory }), count: () => calls };
}

test('claims only a successful conditional write with a nonempty ETag', async () => {
  const success = fixture(200); assert.deepEqual(await success.claim('ORDER-1'), { kind: 'claimed' });
  const duplicate = fixture(412); assert.deepEqual(await duplicate.claim('ORDER-1'), { kind: 'already_claimed' });
  const noEtag = fixture(200, ''); assert.deepEqual(await noEtag.claim('ORDER-1'), { kind: 'claim_unverified' });
});

test('403 and other failed responses cannot masquerade as claims, even with an ETag', async () => {
  for (const status of [403, 429, 500, 302]) {
    const x = fixture(status); assert.deepEqual(await x.claim('ORDER-1'), { kind: 'claim_unverified' });
    assert.equal(x.count(), 1);
  }
  const invalid = fixture(200); assert.deepEqual(await invalid.claim('../bad'), { kind: 'claim_unverified' });
  assert.equal(invalid.count(), 0);
});

test('network and SDK errors are redacted and never permit creation', async () => {
  const x = createWaybillClaim({ fetchImpl: async () => { throw new Error('secret connection text'); },
    storeFactory: ({ fetch }) => ({ async set() { await fetch('https://synthetic.invalid'); } }) });
  assert.deepEqual(await x('ORDER-1'), { kind: 'claim_unverified' });
});
