import {
  claimNovaPayMonitorDispatch,
  connectOrderStore,
  normalizeNovaPayMonitorHealth,
  saveNovaPayMonitorHealth
} from '../lib/order-store.js';
import { runNovaPayMonitor } from './novapay-monitor.js';
import { isNovaPayMonitorDispatchAuthorized } from '../lib/novapay-monitor-dispatch.js';

function response(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body)
  };
}

export function novaPayMonitorHealthFromResponse(result) {
  let body = {};
  try {
    body = JSON.parse(String(result?.body || '{}'));
  } catch {
    body = {};
  }
  const status = body.ok === true
    ? 'completed'
    : body.skipped === 'credential_rotation_in_progress'
      ? 'deferred'
      : body.skipped || body.reason
        ? 'paused'
        : 'failed';
  return normalizeNovaPayMonitorHealth({
    status,
    source: body.source || 'unknown',
    checked: body.checked,
    payments: body.payments,
    matched: body.matched,
    checkboxDeliverySettlements: body.checkboxDeliverySettlements,
    notified: body.notified,
    reason: status === 'completed' ? null : body.reason || body.skipped || 'monitor_failed'
  });
}

async function persistNovaPayMonitorHealth(saveHealth, health) {
  try {
    await saveHealth(health);
  } catch {
    // Never turn a completed reconciliation into a failed request because the
    // non-secret diagnostic record could not be saved.
    console.error('NovaPay monitor health persistence failed');
  }
}

export function createNovaPayMonitorBackgroundHandler({
  authorize = isNovaPayMonitorDispatchAuthorized,
  connectStore = connectOrderStore,
  claimDispatch = claimNovaPayMonitorDispatch,
  runMonitor = runNovaPayMonitor,
  saveMonitorHealth = saveNovaPayMonitorHealth
} = {}) {
  return async (event) => {
    if (event.httpMethod !== 'POST' || !authorize(event.headers)) {
      console.warn('NovaPay monitor background rejected an unauthorized dispatch');
      // Finish successfully so an unauthenticated request is never retried by
      // Netlify as a background failure.
      return response(200, { ok: false, skipped: 'unauthorized_dispatch' });
    }
    const dispatchId = String(
      Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === 'x-miva-novapay-dispatch-id')?.[1] || ''
    ).trim();
    connectStore(event);
    if (!await claimDispatch(dispatchId)) {
      console.info('NovaPay monitor background skipped a duplicate or overlapping dispatch');
      return response(200, { ok: false, skipped: 'duplicate_or_in_progress' });
    }
    try {
      const result = await runMonitor(event);
      await persistNovaPayMonitorHealth(saveMonitorHealth, novaPayMonitorHealthFromResponse(result));
      return result;
    } catch (error) {
      await persistNovaPayMonitorHealth(saveMonitorHealth, {
        status: 'failed',
        source: 'unknown',
        reason: 'monitor_failed'
      });
      throw error;
    }
  };
}

// The -background filename makes this a Netlify Background Function. The
// scheduled dispatcher receives 202 quickly while this worker can wait for a
// 120-second NovaPay authentication without the 30-second schedule limit.
// Temporary maintenance bridge. A delayed or retried old dispatch reaching
// this deployment must not read or rotate credentials or touch order storage.
// Existing invocations of older deployments are not stopped by this handler.
export const handler = async () => {
  console.info('NovaPay maintenance bridge: background paused');
  return response(200, { ok: true, skipped: 'maintenance_bridge' });
};
