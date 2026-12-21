import { change, digest, read, sendOnce, webKey } from './ops-store.js';
import { parseChatIds } from './telegram-client.js';
import { normalizeUkrainianPhone } from './order-core.js';

const queue = 'ops/site-form-watch';
const deliveryKey = id => 'ops/site-notified/' + id;
const isSiteId = id => typeof id === 'string' && /^MIVA-\d{13}-[a-f0-9]{10,20}$/.test(id);

// Only verified Netlify Forms events enter this queue. Never replay a form,
// register an order, create an invoice or infer a payment from its contents.
export async function watchSubmission(store, payload, now = Date.now()) {
  const data = payload?.data;
  const id = data?.orderId ?? data?.order_id ?? data?.['order-id'] ?? data?.orderid ?? data?.order;
  const name = payload?.form_name ?? data?.['form-name'];
  if ((name && name !== 'offline-order') || !isSiteId(id) || data['bot-field']) return false;
  const row = { at: now, invalidPhone: !normalizeUkrainianPhone(data.phone).valid };
  await change(store, queue, old => old?.entries?.[id] ? null :
    { entries: { ...old?.entries, [id]: row } });
  return true;
}

// Form verification and the browser request can finish in either order.
export async function recordSiteDelivery(store, id, delivered) {
  await store.setJSON(deliveryKey(id), { recipients: delivered.map(digest) });
}

export async function checkSiteSubmissions({ store, bot, env, now = Date.now() }) {
  const chats = [...new Set(parseChatIds(env.TELEGRAM_CHAT_IDS))];
  if (!chats.length) return;
  const pending = Object.entries((await read(store, queue))?.entries ?? {})
    .filter(([id, row]) => isSiteId(id) && now - row.at >= 60000).slice(0, 10);
  if (!pending.length) return;
  const checked = await Promise.all(pending.map(async ([id, row]) => {
    const sent = await read(store, deliveryKey(id));
    const missing = chats.filter(chat => !sent?.recipients?.includes(digest(chat)));
    if (missing.length) {
      const registered = await read(store, webKey(id));
      const reason = registered ? 'Доставку картки не підтверджено.'
        : row.invalidPhone ? 'Некоректний номер телефону.' : 'Реєстрацію замовлення не підтверджено.';
      const message = ['⚠️ MIVA · перевірте заявку із сайту', id, reason,
        'Знайдіть заявку в Netlify → Forms → offline-order. Перевірте оплату окремо. Не дублюйте замовлення.'].join('\n');
      await Promise.all(missing.map(chat => sendOnce(store, bot, chat, 'site-watch:' + id, message)));
    }
    return id;
  }));
  await change(store, queue, old => {
    const entries = { ...old?.entries };
    for (const id of checked) delete entries[id];
    return { entries };
  });
}
