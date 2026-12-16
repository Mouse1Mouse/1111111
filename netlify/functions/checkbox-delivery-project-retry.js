import { retryRateLimitedLinkedProject } from '../lib/checkbox-delivery-linked.js';
import { createMonobankPrepaymentStore } from '../lib/monobank-prepayment-store.js';

const STATUS = /^[a-z][a-z0-9_]{0,62}$/u;

// Production schedule only. This function can link a verified existing
// advance to an existing waybill; it cannot start the advance flow.
export const handler = async (event) => {
  let result;
  try {
    const orders = createMonobankPrepaymentStore({ lambdaEvent: event });
    result = await retryRateLimitedLinkedProject({ lambdaEvent: event, readOrder: async (id) => {
      const current = await orders.readOrder(id);
      return current.kind === 'found' ? current.order : null;
    } });
  } catch { result = { kind: 'retry_unverified' }; }
  const summary = {
    status: STATUS.test(result?.kind ?? '') ? result.kind : 'retry_unverified',
    ...(STATUS.test(result?.reason ?? '') ? { reason: result.reason } : {})
  };
  if (summary.status !== 'not_selected') console.info('checkbox_delivery_project_retry', summary);
  return { statusCode: 200, body: JSON.stringify(summary) };
};
