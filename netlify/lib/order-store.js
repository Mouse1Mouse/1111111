import { connectLambda, getStore } from '@netlify/blobs';
import { randomUUID } from 'node:crypto';

const STORE_NAME = 'miva-instagram-orders';
const NOVAPAY_CREDENTIAL_LEASE_KEY = 'locks/novapay-credential-rotation.json';
const NOVAPAY_AUTH_ATTEMPT_KEY = 'integrations/novapay-auth-attempt.json';
const NOVAPAY_MONITOR_DISPATCH_LEASE_KEY = 'locks/novapay-monitor-dispatch.json';
const NOVAPAY_MONITOR_HEALTH_KEY = 'integrations/novapay-monitor-health.json';
const NOVAPAY_MONITOR_HEALTH_STATUSES = new Set(['completed', 'paused', 'deferred', 'failed']);
const NOVAPAY_MONITOR_HEALTH_SOURCES = new Set(['bootstrap', 'stored', 'not_needed', 'none', 'unknown']);
const NOVAPAY_MONITOR_HEALTH_REASONS = new Set([
  'not_configured',
  'telegram_not_configured',
  'credential_rotation_in_progress',
  'credential_rotation_outcome_unknown',
  'reauthorization_required',
  'reconnect_required',
  'refresh_token_rejected',
  'certificate_rejected',
  'upstream_http_5xx',
  'upstream_http_4xx',
  'user_authentication_rejected',
  'monitor_failed'
]);
// Authentication can wait up to two minutes, followed by three read-only SOAP
// calls. Leave a buffer so another scheduled/background invocation cannot
// spend the same rotating pair while that bounded path is still in flight.
export const NOVAPAY_CREDENTIAL_LEASE_MS = 6 * 60 * 1000;
export const NOVAPAY_MONITOR_DISPATCH_LEASE_MS = 12 * 60 * 1000;

export function connectOrderStore(event) {
  connectLambda(event);
}

function store() {
  return getStore(STORE_NAME);
}

function allowedNovaPayMonitorHealthValue(value, allowed, fallback = null) {
  const normalized = String(value || '').trim();
  return allowed.has(normalized) ? normalized : fallback;
}

function nonNegativeMonitorCount(value) {
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 && count <= 100000 ? count : null;
}

function healthTimestamp(value, fallback = null) {
  const milliseconds = Date.parse(String(value || ''));
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : fallback;
}

// This rolling record is deliberately non-secret: it lets the short scheduled
// dispatcher expose the most recent background outcome in its retained logs.
// Never add credentials, login names, raw provider responses, or order data.
export function normalizeNovaPayMonitorHealth(value = {}, { fallbackCompletedAt = null } = {}) {
  const health = value && typeof value === 'object' ? value : {};
  return {
    status: allowedNovaPayMonitorHealthValue(health.status, NOVAPAY_MONITOR_HEALTH_STATUSES, 'failed'),
    source: allowedNovaPayMonitorHealthValue(health.source, NOVAPAY_MONITOR_HEALTH_SOURCES, 'unknown'),
    checked: nonNegativeMonitorCount(health.checked),
    payments: nonNegativeMonitorCount(health.payments),
    matched: nonNegativeMonitorCount(health.matched),
    checkboxDeliverySettlements: nonNegativeMonitorCount(health.checkboxDeliverySettlements),
    notified: nonNegativeMonitorCount(health.notified),
    reason: allowedNovaPayMonitorHealthValue(health.reason, NOVAPAY_MONITOR_HEALTH_REASONS),
    completedAt: healthTimestamp(health.completedAt, fallbackCompletedAt)
  };
}

export async function getOrder(id) {
  return store().get(`orders/${id}.json`, { type: 'json' });
}

export async function saveOrder(order, previousDraft) {
  const key = `orders/${order.id}.json`;
  if (previousDraft && !previousDraft.ttn) {
    // A delayed edit or manual TTN must not overwrite a concurrent cancellation.
    const snapshot = await store().getWithMetadata(key, {type:'json'});
    const current = snapshot?.data;
    if (!snapshot?.etag || current?.id !== previousDraft.id || current.ttn || current.cancelledAt ||
        current.status === 'cancelled' || current.updatedAt !== previousDraft.updatedAt) throw new Error('Order changed');
    const saved = await store().setJSON(key,order,{onlyIfMatch:snapshot.etag});
    if (!saved.modified || !saved.etag) throw new Error('Order changed');
    return order;
  }
  await store().setJSON(key, order);
  return order;
}

export async function listOrders({ includeClosed = false, limit = 20 } = {}) {
  const result = await store().list({ prefix: 'orders/' });
  const keys = result.blobs.map((blob) => blob.key).slice(-100);
  const orders = (await Promise.all(keys.map((key) => store().get(key, { type: 'json' }))))
    .filter(Boolean)
    .filter((order) => includeClosed || !['closed', 'receipt_done', 'cancelled'].includes(order.status))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return orders.slice(0, limit);
}

export async function getSession(chatId) {
  return store().get(`sessions/${chatId}.json`, { type: 'json' });
}

export async function saveSession(chatId, session) {
  await store().setJSON(`sessions/${chatId}.json`, session);
}

export async function clearSession(chatId) {
  await store().delete(`sessions/${chatId}.json`);
}

export async function claimUpdate(updateId) {
  const result = await store().set(`updates/${updateId}`, new Date().toISOString(), { onlyIfNew: true });
  return result.modified;
}

export async function claimAction(action, orderId) {
  const key = `actions/${action}/${orderId}.json`;
  const value = { state: 'processing', startedAt: new Date().toISOString() };
  const result = await store().set(key, JSON.stringify(value), {
    onlyIfNew: true,
    metadata: { contentType: 'application/json' }
  });
  return result.modified;
}

export async function completeAction(action, orderId, result = {}) {
  await store().setJSON(`actions/${action}/${orderId}.json`, {
    state: 'completed',
    completedAt: new Date().toISOString(),
    ...result
  });
}

export async function releaseAction(action, orderId) {
  await store().delete(`actions/${action}/${orderId}.json`);
}

export async function getAction(action, orderId) {
  return store().get(`actions/${action}/${orderId}.json`, { type: 'json' });
}

export async function saveBotError(entry) {
  const createdAt = entry.createdAt || new Date().toISOString();
  const suffix = Math.random().toString(36).slice(2, 8);
  const key = `errors/${createdAt.replace(/[^\d]/g, '')}-${suffix}.json`;
  await store().setJSON(key, { ...entry, createdAt });
}

export async function listBotErrors({ limit = 10 } = {}) {
  const result = await store().list({ prefix: 'errors/' });
  const keys = result.blobs.map((blob) => blob.key).slice(-Math.max(limit, 30));
  const entries = (await Promise.all(keys.map((key) => store().get(key, { type: 'json' }))))
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return entries.slice(0, limit);
}

export async function getNovaPayMonitorHealth() {
  const health = await store().get(NOVAPAY_MONITOR_HEALTH_KEY, { type: 'json' });
  return health ? normalizeNovaPayMonitorHealth(health) : null;
}

export async function saveNovaPayMonitorHealth(health) {
  const value = normalizeNovaPayMonitorHealth(health, {
    fallbackCompletedAt: new Date().toISOString()
  });
  await store().setJSON(NOVAPAY_MONITOR_HEALTH_KEY, value);
  return value;
}

export async function getFiscalShiftState(cashId) {
  return store().get(`fiscal/shifts/${cashId}.json`, { type: 'json' });
}

export async function saveFiscalShiftState(state) {
  await store().setJSON(`fiscal/shifts/${state.cashId}.json`, state);
  return state;
}

export async function getNovaPayApiCredentials() {
  const raw = await store().get('integrations/novapay-api-credentials.json', { type: 'text' });
  return parseNovaPayApiCredentials(raw);
}

export function parseNovaPayApiCredentials(raw) {
  if (!raw) return null;
  try {
    const json = String(raw).startsWith('base64:')
      ? Buffer.from(String(raw).slice('base64:'.length), 'base64').toString('utf8')
      : raw;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function serializeNovaPayApiCredentials(credentials, rotatedAt = new Date().toISOString()) {
  const value = {
    refreshToken: String(credentials.refreshToken || ''),
    publicCertificate: String(credentials.publicCertificate || ''),
    sourceVersion: String(credentials.sourceVersion || ''),
    credentialEpoch: String(credentials.credentialEpoch || ''),
    rotatedAt
  };
  const authAttemptId = String(credentials.authAttemptId || '');
  return authAttemptId ? { ...value, authAttemptId } : value;
}

export async function saveNovaPayApiCredentials(credentials) {
  const value = serializeNovaPayApiCredentials(credentials);
  if (!value.refreshToken || !value.publicCertificate || !value.credentialEpoch) {
    throw new Error('NovaPay rotated credentials are incomplete');
  }
  await store().setJSON('integrations/novapay-api-credentials.json', value);
  return value;
}

// A refresh token may have been rotated by NovaPay even when the caller loses
// the response. This record contains no credential material; it lets a later
// invocation stop safely instead of retrying a possibly spent token.
export async function getNovaPayAuthAttempt(blobStore = store()) {
  const current = await blobStore.getWithMetadata(NOVAPAY_AUTH_ATTEMPT_KEY, { type: 'json' });
  return current ? { ...current.data, etag: current.etag } : null;
}

export async function beginNovaPayAuthAttempt({ credentialEpoch, source } = {}, blobStore = store()) {
  const epoch = String(credentialEpoch || '').trim();
  if (!epoch) throw new Error('NovaPay authentication attempt requires a credential epoch');
  const attempt = {
    state: 'pending',
    attemptId: randomUUID(),
    credentialEpoch: epoch,
    source: String(source || 'unknown'),
    startedAt: new Date().toISOString()
  };
  const written = await blobStore.setJSON(NOVAPAY_AUTH_ATTEMPT_KEY, attempt);
  return { ...attempt, etag: written.etag };
}

export async function resolveNovaPayAuthAttempt(attempt, blobStore = store()) {
  if (!attempt?.attemptId || !attempt?.etag) return false;
  const { etag, ...attemptData } = attempt;
  const resolved = await blobStore.setJSON(NOVAPAY_AUTH_ATTEMPT_KEY, {
    ...attemptData,
    state: 'resolved',
    resolvedAt: new Date().toISOString()
  }, { onlyIfMatch: etag });
  return Boolean(resolved.modified);
}

// NovaPay refresh tokens rotate after every successful authorization. This
// lease ensures two monitor invocations cannot spend the same pair.
// It stores no credential material and self-expires if an invocation dies.
export async function claimNovaPayCredentialLease({ durationMs = NOVAPAY_CREDENTIAL_LEASE_MS } = {}) {
  const now = Date.now();
  const lease = {
    ownerId: randomUUID(),
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + durationMs).toISOString()
  };

  const created = await store().setJSON(NOVAPAY_CREDENTIAL_LEASE_KEY, lease, { onlyIfNew: true });
  if (created.modified) return { ...lease, etag: created.etag };

  const current = await store().getWithMetadata(NOVAPAY_CREDENTIAL_LEASE_KEY, { type: 'json' });
  if (!current) {
    const retried = await store().setJSON(NOVAPAY_CREDENTIAL_LEASE_KEY, lease, { onlyIfNew: true });
    return retried.modified ? { ...lease, etag: retried.etag } : null;
  }

  const expiresAt = Date.parse(String(current.data?.expiresAt || ''));
  if (Number.isFinite(expiresAt) && expiresAt > now) return null;

  const takenOver = await store().setJSON(NOVAPAY_CREDENTIAL_LEASE_KEY, lease, {
    onlyIfMatch: current.etag
  });
  return takenOver.modified ? { ...lease, etag: takenOver.etag } : null;
}

export async function releaseNovaPayCredentialLease(lease) {
  if (!lease?.ownerId || !lease?.etag) return false;
  const current = await store().getWithMetadata(NOVAPAY_CREDENTIAL_LEASE_KEY, { type: 'json' });
  if (!current || current.data?.ownerId !== lease.ownerId) return false;

  const released = await store().setJSON(NOVAPAY_CREDENTIAL_LEASE_KEY, {
    ...current.data,
    releasedAt: new Date().toISOString(),
    expiresAt: new Date(0).toISOString()
  }, { onlyIfMatch: lease.etag });
  return Boolean(released.modified);
}

// The scheduler invokes a public Background Function endpoint. Its HMAC makes
// the endpoint private in practice; this short durable lease additionally
// makes an intercepted/replayed signed request a no-op. One rolling record is
// sufficient and avoids retaining a Blob for every scheduled invocation.
export async function claimNovaPayMonitorDispatch(dispatchId, {
  durationMs = NOVAPAY_MONITOR_DISPATCH_LEASE_MS
} = {}) {
  const id = String(dispatchId || '').trim();
  if (!/^[\da-f-]{36}$/iu.test(id)) return false;
  const now = Date.now();
  const lease = {
    dispatchId: id,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + durationMs).toISOString()
  };
  const created = await store().setJSON(NOVAPAY_MONITOR_DISPATCH_LEASE_KEY, lease, { onlyIfNew: true });
  if (created.modified) return true;

  const current = await store().getWithMetadata(NOVAPAY_MONITOR_DISPATCH_LEASE_KEY, { type: 'json' });
  if (!current) return false;
  if (current.data?.dispatchId === id) return false;
  const expiresAt = Date.parse(String(current.data?.expiresAt || ''));
  if (Number.isFinite(expiresAt) && expiresAt > now) return false;

  const takenOver = await store().setJSON(NOVAPAY_MONITOR_DISPATCH_LEASE_KEY, lease, {
    onlyIfMatch: current.etag
  });
  return Boolean(takenOver.modified);
}

export async function claimFiscalNotification(key, details = {}) {
  const result = await store().set(
    `fiscal/notifications/${key}.json`,
    JSON.stringify({ ...details, createdAt: new Date().toISOString() }),
    {
      onlyIfNew: true,
      metadata: { contentType: 'application/json' }
    }
  );
  return result.modified;
}
