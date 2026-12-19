import { priceCart } from './site-catalog.js';
import { change, digest, indexOrder, read, validId, webKey } from './ops-store.js';
import { cleanText, isValidEmail, normalizeUkrainianPhone } from './order-core.js';

export function websiteOrder(body, now = new Date().toISOString()) {
  const { items, parts, total, summary } = priceCart(body.items, body.totalSum);
  const contact = cleanText(body.contact, 160);
  const phone = normalizeUkrainianPhone(body.phone);
  if (!/^MIVA-\d{13}-[a-f0-9]{10,20}$/.test(body.orderId) || !phone.valid || !isValidEmail(contact) ||
      ![body.fullName, body.city, body.branch].every(s => typeof s === 'string' && s.trim())) {
    throw new Error('invalid_site_order');
  }
  const fields = { id: body.orderId, source: 'site', customerName: cleanText(body.fullName, 120),
    email: contact, phone: phone.phone, city: cleanText(body.city, 120), branch: cleanText(body.branch, 180),
    comments: cleanText(body.comments, 600), itemsSummary: summary, items, parts, totalAmount: total };
  return { ...fields, fingerprint: digest(JSON.stringify(fields)), status: 'awaiting_payment',
    createdAt: now, updatedAt: now };
}

export async function registerSiteOrder(store, body) {
  const order = websiteOrder(body);
  const result = await change(store, webKey(order.id), old => old ? null : order);
  if (result.value?.fingerprint !== order.fingerprint) throw new Error('order_conflict');
  await indexOrder(store, result.value);
  return result;
}

export async function reserveInvoice(store, body) {
  const { orderId } = body;
  if (!validId(orderId)) return null;
  const order = await read(store, webKey(orderId));
  if (!order || order.source !== 'site' || order.id !== orderId || order.email !== cleanText(body.customerEmail,160) ||
      order.customerName !== cleanText(body.customerName,120) || order.totalAmount !== Number(body.amount) ||
      JSON.stringify(priceCart(body.items, body.amount).items) !== JSON.stringify(order.items)) return null;
  const result = await change(store, 'ops/invoice/' + orderId, old => !old ? {
    orderId, amount: order.totalAmount * 100, reservedAt: Date.now()
  } : null);
  return { order, invoice: result.value, reserved: result.changed };
}

export async function bindInvoice(store, invoice, response) {
  if (!/^[\w-]{4,128}$/.test(response.invoiceId) ||
      !/^https:\/\/(?:pay\.monobank\.ua|mono\.checkout\.ua|pay\.mono\.ua)\//i.test(response.pageUrl)) {
    throw new Error('invalid_invoice_response');
  }
  const result = await change(store, 'ops/invoice/' + invoice.orderId, old =>
    old?.revision === invoice.revision ? { ...old, invoiceId: response.invoiceId, url: response.pageUrl } : null);
  if (!result.changed) throw new Error('invoice_not_linked');
}

const states = new Set(['created','processing','hold','success','failure','reversed','expired']);
export async function applyPayment(store, event) {
  const { reference: id, invoiceId, status, amount, ccy, modifiedDate, finalAmount } = event;
  if (!validId(id) || !states.has(status) || !Number.isFinite(Date.parse(modifiedDate))) return null;
  const invoice = await read(store, 'ops/invoice/' + id);
  if (!invoice?.invoiceId || invoice.orderId !== id || invoice.invoiceId !== invoiceId ||
      ccy !== 980 || !Number.isSafeInteger(amount) || amount !== invoice.amount) return null;
  const result = await change(store, webKey(id), order => {
    if (!order || order.source !== 'site' || order.id !== id || amount !== order.totalAmount * 100) return null;
    const prev = order.payment;
    if (prev && (prev.invoiceId !== invoiceId || Date.parse(prev.modifiedDate) > Date.parse(modifiedDate) ||
        prev.status === 'reversed' || (prev.status === 'success' && status !== 'reversed' && status !== 'success') ||
        (prev.modifiedDate === modifiedDate && prev.status === status && prev.finalAmount === finalAmount))) return null;
    const partial = status === 'success' && finalAmount != null && finalAmount !== amount;
    return { ...order, status: partial ? 'review' : status, payment: { invoiceId, status, modifiedDate, finalAmount },
      updatedAt: new Date().toISOString() };
  });
  if (!result.value?.payment) return null;
  await indexOrder(store, result.value);
  return result.value;
}
