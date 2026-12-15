import { recoverLinkedCheckout, selectedLinkedRecovery } from '../lib/checkbox-delivery-linked.js';
import { createMonobankPrepaymentStore } from '../lib/monobank-prepayment-store.js';

const STATUS = /^[a-z][a-z0-9_]{0,62}$/u;

// Operator-only scheduled-function action, never exposed as a bot or public
// endpoint. The exact selector must exist in Production and expire shortly;
// the normal schedule cannot coincide with today's approved recovery.
export const handler = async (event) => {
  const selection = selectedLinkedRecovery(process.env, Date.now());
  if (!selection) return { statusCode: 200, body: JSON.stringify({ status: 'not_selected' }) };
  let result;
  try {
    const orders = createMonobankPrepaymentStore({ lambdaEvent: event });
    result = await recoverLinkedCheckout({ lambdaEvent: event, readOrder: async (id) => {
      const current = await orders.readOrder(id);
      return current.kind === 'found' ? current.order : null;
    } });
  } catch { result = { kind: 'recovery_unverified' }; }
  const summary = {
    ttnSuffix: selection.ttn.slice(-4),
    status: STATUS.test(result?.kind ?? '') ? result.kind : 'recovery_unverified',
    ...(STATUS.test(result?.reason ?? '') ? { reason: result.reason } : {})
  };
  console.info('checkbox_delivery_recovery', summary);
  return { statusCode: 200, body: JSON.stringify(summary) };
};
