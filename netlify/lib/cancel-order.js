import { ORDER_STATUSES } from './order-core.js';
import { change, indexOrder, read, stateKey } from './ops-store.js';

export function cancellableCard(order) {
  return order?.source === 'instagram' && !order.ttn && !order.cancelledAt && !order.closedAt &&
    [ORDER_STATUSES.AWAITING_PREPAYMENT, ORDER_STATUSES.READY_TO_SHIP].includes(order.status) &&
    !order.novaPoshtaCreatedAt && !order.novaPoshtaRef && !order.novaPoshtaLabel &&
    !order.receiptNumber && !order.receiptCreatedAt && !order.fiscalReceipt &&
    !order.checkboxDeliveryIntent && !order.checkboxDelivery && !order.novaPayReceivedAt &&
    !order.monobankPrepaymentEvidence && !order.prepaymentTransactionId;
}

// Use the SAME conditional create key as claimWaybillAction. A successful
// cancellation fences even an old Telegram preview with a cached card.
// Never remove a carrier lock, including one with an unknown outcome.
export async function cancelUnshipped(store, id, chat) {
  if (!/^MIVA-IG-\d{6}-[A-Z0-9]{6}$/.test(id)) return 'stale';
  const key = 'orders/' + id + '.json';
  const owned = o => o?.id === id && o.createdByChatId === String(chat);
  const order = await read(store,key);
  if (!owned(order)) return 'stale';
  if (order.cancelledAt) {
    await indexOrder(store,order);
    return 'cancelled';
  }
  if (!cancellableCard(order)) return 'protected';
  const protectedCard = async () => {
    const [payment,state] = await Promise.all([
      read(store,'prepayments/monobank/v1/orders/' + id + '.json'), read(store,stateKey(id))
    ]);
    return !!(payment || state?.advance || state?.project || state?.final);
  };
  if (await protectedCard()) return 'protected';
  const reservation = await change(store,'actions/create-ttn/' + id + '.json',
    old => old ? null : {state:'cancelled_draft',orderId:id});
  if (reservation.value?.state !== 'cancelled_draft' || reservation.value.orderId !== id) return 'busy';
  const now = new Date().toISOString();
  const result = await change(store,key,current =>
    owned(current) && cancellableCard(current) && current.updatedAt === order.updatedAt
      ? {...current, status:ORDER_STATUSES.CANCELLED, cancelledAt:now, updatedAt:now} : null);
  if (!result.value?.cancelledAt) return 'stale';
  await indexOrder(store,result.value);
  return 'cancelled';
}
