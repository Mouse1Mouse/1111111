import { getStore } from '@netlify/blobs';
import { createHash, randomUUID } from 'node:crypto';
import { kyivDay } from './fiscal-shift.js';
import { normalizeUkrainianPhone } from './order-core.js';
import { parseChatIds } from './telegram-client.js';

export const digest = value => createHash('sha256').update(String(value)).digest('hex');
export const validId = id => typeof id === 'string' && /^MIVA-[a-zA-Z0-9-]{8,35}$/.test(id);
// Lambda compatibility supplies only a cached edge URL. Explicit runtime
// identity uses the signed store path, including for conditional writes.
export function db(event) {
  const siteID = event?.headers?.['x-nf-site-id'];
  const { token } = JSON.parse(Buffer.from(event.blobs,'base64').toString('utf8'));
  if (!siteID || !token) throw new Error('ops_storage_unavailable');
  return getStore({ name:'miva-instagram-orders',siteID,token,consistency:'strong' });
}
export const read = (store, key) => store.get(key, { type: 'json' });
export const dayBefore = (day, offset = 1) =>
  new Date(Date.parse(day + 'T12:00:00Z') - offset * 86400000).toISOString().slice(0, 10);

export function operators(env = process.env) {
  const allowed = parseChatIds(env.TELEGRAM_OPERATOR_CHAT_IDS || env.TELEGRAM_CHAT_IDS);
  const pair = env.MIVA_MONOBANK_OPERATOR_CHAT_IDS;
  const single = env.MIVA_MONOBANK_OPERATOR_CHAT_ID;
  if (pair !== undefined && (!/^[1-9]\d{0,19},[1-9]\d{0,19}$/.test(pair) ||
      new Set(pair.split(',')).size !== 2)) return [];
  const target = pair !== undefined ? pair.split(',') : single !== undefined ? [single]
    : env.TELEGRAM_OPERATOR_CHAT_IDS !== undefined || allowed.length === 1 ? allowed : [];
  return [...new Set(target.filter(id => /^[1-9]\d{0,19}$/.test(id) && allowed.includes(id)))];
}

// Confirm a conditional update by reading it back. The SDK's modified flag
// alone is not evidence that a write succeeded. No business actions in fn.
export async function change(store, key, fn) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const old = await store.getWithMetadata(key, { type: 'json' });
    if (old && !old.etag) throw new Error('missing_revision');
    const next = fn(old?.data ?? null);
    if (!next) return { changed: false, value: old?.data ?? null };
    const value = { ...next, revision: randomUUID() };
    const put = await store.setJSON(key, value, old ? { onlyIfMatch: old.etag } : { onlyIfNew: true });
    if (put.modified === false) continue;
    const saved = await read(store, key);
    if (saved?.revision === value.revision) return { changed: true, value };
    if (!saved) throw new Error('write_unconfirmed');
  }
  throw new Error('record_busy');
}

export function contactKey(phone) {
  const parsed = normalizeUkrainianPhone(phone);
  return parsed.valid ? digest('customer:' + parsed.phone) : null;
}

export function summary(order) {
  const { id, source, ttn, createdAt, totalAmount, prepaymentAmount, codAmount } = order;
  return { id, source, ttn, createdAt, totalAmount, prepaymentAmount, codAmount,
    updatedAt: order.updatedAt || createdAt, customerName: order.customerName,
    customer: contactKey(order.phone), itemsSummary: String(order.itemsSummary || '').slice(0, 240),
    paymentDate: order.payment?.modifiedDate ? kyivDay(order.payment.modifiedDate) : null,
    lines: order.parts || order.checkboxDeliveryIntent?.fiscalItems || [],
    linked: order.checkboxDeliveryIntent?.version === 2 ||
      (!!order.novaPoshtaCreatedAt && prepaymentAmount > 0 && codAmount > 0 && !order.receiptNumber),
    status: order.status,
    sentAt: order.novaPoshtaCreatedAt, cancelled: !!order.cancelledAt || order.status === 'cancelled' };
}

// Derived index only. Never copy a status back into the shipping or fiscal hold.
export async function indexOrder(store, order) {
  if (!validId(order?.id) || !order.createdAt) return;
  const item = summary(order);
  const day = kyivDay(order.createdAt);
  const merge = old => {
    const prev = old?.entries?.[item.id];
    if (prev && (prev.updatedAt > item.updatedAt || (prev.ttn && !item.ttn) ||
      JSON.stringify(prev) === JSON.stringify(item))) return null;
    return { entries: { ...old?.entries, [item.id]: item } };
  };
  await change(store, 'ops/day/' + day, merge);
  if (item.ttn && kyivDay(item.sentAt || item.createdAt) >= dayBefore(kyivDay(),30)) {
    await change(store,'ops/shipments',old => {
      const merged = merge(old);
      if (!merged) return null;
      const cutoff = dayBefore(kyivDay(),30);
      return { entries:Object.fromEntries(Object.entries(merged.entries)
        .filter(([,row]) => kyivDay(row.sentAt || row.createdAt) >= cutoff)) };
    });
  }
  if (item.sentAt && kyivDay(item.sentAt) !== day) await change(store, 'ops/day/' + kyivDay(item.sentAt), merge);
  if (item.paymentDate && item.paymentDate !== day) await change(store, 'ops/day/' + item.paymentDate, merge);
  if (item.customer) await change(store, 'ops/customers/' + item.customer, merge);
}

export async function history(store, phone) {
  const key = contactKey(phone);
  if (!key) return [];
  const data = await read(store, 'ops/customers/' + key);
  return Object.values(data?.entries ?? {}).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}

export async function recent(store, count = 3, day = kyivDay()) {
  const list = await Promise.all(Array.from({ length: count }, (_, n) =>
    read(store, 'ops/day/' + dayBefore(day, n))));
  const sorted = list.flatMap(d => Object.values(d?.entries || {})).sort((a,b) => a.updatedAt.localeCompare(b.updatedAt));
  return [...new Map(sorted.map(o => [o.id,o])).values()].sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}

export const webKey = id => 'ops/site/' + id;
export const stateKey = id => 'ops/status/' + id;
export async function withState(store, orders) {
  return Promise.all(orders.map(async item => ({ ...item, ops: await read(store, stateKey(item.id)) || {} })));
}

export async function patchState(store, id, fields) {
  if (!validId(id)) throw new Error('invalid_order');
  return change(store, stateKey(id), old => ({ ...old, ...fields }));
}

export async function sendOnce(store, bot, chat, key, text, options = {}) {
  const path = 'ops/messages/' + digest(chat + ':' + key);
  const result = await change(store, path, old => !old ? { time: Date.now(), state: 'reserved' } : null);
  if (!result.changed) return false;
  try {
    await bot.sendMessage(chat, text, options);
  } catch {
    // Network outcome is uncertain; do not blindly resend.
    console.error('ops_notification_unconfirmed');
    return false;
  }
  await store.setJSON(path, { time: Date.now(), state: 'sent' });
  return true;
}
