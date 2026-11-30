import test from 'node:test';
import assert from 'node:assert/strict';
import {
  enqueueNovaPayMonitorBackgroundRun,
  isNovaPayMonitorDispatchAuthorized,
  NOVAPAY_MONITOR_BACKGROUND_PATH,
  signNovaPayMonitorDispatch
} from '../netlify/lib/novapay-monitor-dispatch.js';
import {
  createNovaPayMonitorBackgroundHandler,
  novaPayMonitorHealthFromResponse
} from '../netlify/functions/novapay-monitor-background.js';

const dispatchId = '2f8751ec-4b11-48d5-a3d4-3e1a20f5cf54';
const issuedAt = 1_763_500_000_000;
const env = {
  URL: 'https://miva.example',
  TELEGRAM_BOT_TOKEN: 'test-only-bot-token'
};

test('signs and queues the protected NovaPay background worker', async () => {
  const timeoutValues = [];
  let request;
  const result = await enqueueNovaPayMonitorBackgroundRun({
    env,
    now: () => issuedAt,
    dispatchId,
    timeoutFactory: (milliseconds) => {
      timeoutValues.push(milliseconds);
      return new AbortController().signal;
    },
    fetchImpl: async (url, init) => {
      request = { url, init };
      return new Response('', { status: 202 });
    }
  });

  assert.deepEqual(result, { queued: true, dispatchId });
  assert.equal(request.url, `${env.URL}${NOVAPAY_MONITOR_BACKGROUND_PATH}`);
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers['x-miva-novapay-dispatch-id'], dispatchId);
  assert.equal(isNovaPayMonitorDispatchAuthorized(request.init.headers, { env, now: issuedAt }), true);
  assert.equal(JSON.stringify(request.init.headers).includes(env.TELEGRAM_BOT_TOKEN), false);
  assert.deepEqual(timeoutValues, [10000]);
});

test('rejects missing, stale, and tampered background dispatch signatures', () => {
  const validHeaders = {
    'x-miva-novapay-dispatch-id': dispatchId,
    'x-miva-novapay-dispatch-issued-at': String(issuedAt),
    'x-miva-novapay-dispatch-signature': signNovaPayMonitorDispatch(dispatchId, issuedAt, env)
  };

  assert.equal(isNovaPayMonitorDispatchAuthorized(validHeaders, { env, now: issuedAt }), true);
  assert.equal(isNovaPayMonitorDispatchAuthorized({ ...validHeaders, 'x-miva-novapay-dispatch-signature': 'tampered' }, { env, now: issuedAt }), false);
  assert.equal(isNovaPayMonitorDispatchAuthorized(validHeaders, { env, now: issuedAt + 600_001 }), false);
  assert.equal(isNovaPayMonitorDispatchAuthorized({
    'x-miva-novapay-dispatch-id': dispatchId,
    'x-miva-novapay-dispatch-issued-at': String(issuedAt),
    'x-miva-novapay-dispatch-signature': ''
  }, {
    env: { URL: env.URL },
    now: issuedAt
  }), false);
});

test('background handler refuses untrusted or duplicate dispatches before monitoring', async () => {
  const calls = [];
  const handler = createNovaPayMonitorBackgroundHandler({
    authorize: () => true,
    connectStore: () => { calls.push('connect'); },
    claimDispatch: async () => false,
    runMonitor: async () => {
      calls.push('run');
      return { statusCode: 200, body: '{}' };
    }
  });
  const result = await handler({
    httpMethod: 'POST',
    headers: { 'x-miva-novapay-dispatch-id': dispatchId }
  });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: false, skipped: 'duplicate_or_in_progress' });
  assert.deepEqual(calls, ['connect']);
});

test('background handler does not connect or run for an unauthorized request', async () => {
  const handler = createNovaPayMonitorBackgroundHandler({
    authorize: () => false,
    connectStore: () => { throw new Error('should not connect'); },
    claimDispatch: async () => { throw new Error('should not claim'); },
    runMonitor: async () => { throw new Error('should not run'); }
  });
  const result = await handler({ httpMethod: 'POST', headers: {} });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: false, skipped: 'unauthorized_dispatch' });
});

test('persists a safe background health summary after a monitor run', async () => {
  let savedHealth = null;
  const handler = createNovaPayMonitorBackgroundHandler({
    authorize: () => true,
    connectStore: () => {},
    claimDispatch: async () => true,
    runMonitor: async () => ({
      statusCode: 200,
      body: JSON.stringify({
        ok: true,
        source: 'stored',
        checked: 4,
        payments: 1,
        matched: 1,
        checkboxDeliverySettlements: 0,
        notified: 1,
        refreshToken: 'must-not-be-persisted'
      })
    }),
    saveMonitorHealth: async (value) => { savedHealth = value; }
  });

  await handler({ httpMethod: 'POST', headers: { 'x-miva-novapay-dispatch-id': dispatchId } });

  assert.deepEqual(savedHealth, {
    status: 'completed',
    source: 'stored',
    checked: 4,
    payments: 1,
    matched: 1,
    checkboxDeliverySettlements: 0,
    notified: 1,
    reason: null,
    completedAt: null
  });
  assert.equal(JSON.stringify(savedHealth).includes('must-not-be-persisted'), false);
});

test('classifies a failed monitor response without copying its error text', () => {
  const health = novaPayMonitorHealthFromResponse({
    statusCode: 500,
    body: JSON.stringify({ ok: false, error: 'upstream returned a sensitive diagnostic' })
  });

  assert.deepEqual(health, {
    status: 'failed',
    source: 'unknown',
    checked: null,
    payments: null,
    matched: null,
    checkboxDeliverySettlements: null,
    notified: null,
    reason: 'monitor_failed',
    completedAt: null
  });
});
