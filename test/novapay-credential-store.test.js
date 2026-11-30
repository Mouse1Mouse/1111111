import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginNovaPayAuthAttempt,
  getNovaPayAuthAttempt,
  NOVAPAY_CREDENTIAL_LEASE_MS,
  normalizeNovaPayMonitorHealth,
  parseNovaPayApiCredentials,
  resolveNovaPayAuthAttempt,
  serializeNovaPayApiCredentials
} from '../netlify/lib/order-store.js';

test('serializes the NovaPay credential epoch with each rotated pair', () => {
  const value = serializeNovaPayApiCredentials({
    refreshToken: 'rotated-token',
    publicCertificate: 'rotated-certificate',
    sourceVersion: 'jwt-rotation-v3-serialized',
    credentialEpoch: 'epoch-2026-10-22'
  }, '2026-10-22T12:00:00.000Z');

  const expected = {
    refreshToken: 'rotated-token',
    publicCertificate: 'rotated-certificate',
    sourceVersion: 'jwt-rotation-v3-serialized',
    credentialEpoch: 'epoch-2026-10-22',
    rotatedAt: '2026-10-22T12:00:00.000Z'
  };

  assert.deepEqual(value, expected);
  assert.deepEqual(parseNovaPayApiCredentials(JSON.stringify(value)), expected);
});

test('keeps a non-secret authentication attempt id only when one exists', () => {
  const value = serializeNovaPayApiCredentials({
    refreshToken: 'rotated-token',
    publicCertificate: 'rotated-certificate',
    sourceVersion: 'jwt-rotation-v5-normalized-pem-20261102',
    credentialEpoch: 'epoch-2026-10-22',
    authAttemptId: 'attempt-123'
  }, '2026-11-17T12:00:00.000Z');

  assert.equal(value.authAttemptId, 'attempt-123');
  assert.ok(NOVAPAY_CREDENTIAL_LEASE_MS >= 6 * 60 * 1000);
});

test('keeps only safe fields in the persisted NovaPay monitor health', () => {
  const value = normalizeNovaPayMonitorHealth({
    status: 'paused',
    source: 'stored',
    checked: 32,
    payments: 2,
    matched: 1,
    checkboxDeliverySettlements: 1,
    notified: 0,
    reason: 'refresh_token_rejected',
    completedAt: '2026-11-30T08:00:00.000Z',
    refreshToken: 'must-not-be-persisted',
    publicCertificate: 'must-not-be-persisted',
    rawError: 'must-not-be-persisted'
  });

  assert.deepEqual(value, {
    status: 'paused',
    source: 'stored',
    checked: 32,
    payments: 2,
    matched: 1,
    checkboxDeliverySettlements: 1,
    notified: 0,
    reason: 'refresh_token_rejected',
    completedAt: '2026-11-30T08:00:00.000Z'
  });
  assert.equal(JSON.stringify(value).includes('must-not-be-persisted'), false);
});

test('finalizes a NovaPay authentication attempt with its write ETag, without a stale read', async () => {
  const writes = [];
  const blobStore = {
    async getWithMetadata() {
      throw new Error('A same-invocation finalize must not re-read an eventually consistent Blob');
    },
    async setJSON(key, value, options) {
      writes.push({ key, value, options });
      return writes.length === 1
        ? { modified: true, etag: 'attempt-write-etag' }
        : { modified: true, etag: 'resolved-write-etag' };
    }
  };

  const attempt = await beginNovaPayAuthAttempt({
    credentialEpoch: 'epoch-2026-11-30',
    source: 'bootstrap'
  }, blobStore);

  assert.equal(attempt.etag, 'attempt-write-etag');
  assert.equal(await resolveNovaPayAuthAttempt(attempt, blobStore), true);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].options, { onlyIfMatch: 'attempt-write-etag' });
  assert.equal(writes[1].value.state, 'resolved');
  assert.equal('etag' in writes[1].value, false);
});

test('hydrates the ETag on a recovered NovaPay authentication attempt', async () => {
  const attempt = await getNovaPayAuthAttempt({
    async getWithMetadata() {
      return {
        data: {
          state: 'pending',
          attemptId: 'attempt-1',
          credentialEpoch: 'epoch-2026-11-30',
          source: 'bootstrap'
        },
        etag: 'stored-attempt-etag'
      };
    }
  });

  assert.deepEqual(attempt, {
    state: 'pending',
    attemptId: 'attempt-1',
    credentialEpoch: 'epoch-2026-11-30',
    source: 'bootstrap',
    etag: 'stored-attempt-etag'
  });
});
