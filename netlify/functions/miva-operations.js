import { connectOrderStore } from '../lib/order-store.js';
import { telegramClient } from '../lib/telegram-client.js';
import { kyivDay, kyivClock } from '../lib/fiscal-shift.js';
import { change, read, db, dayBefore, indexOrder, operators, sendOnce, stateKey, withState } from '../lib/ops-store.js';
import { readCarrier, readCheckbox, observation, issue } from '../lib/delivery-audit.js';
import { reportRows } from '../lib/ops-dashboard.js';
import { report } from '../lib/ops-report.js';
import { checkSiteSubmissions } from '../lib/site-order-watch.js';

// Import history into derived indexes only. Never replay a checkout, even
// when an operator has corrected an order outside Telegram.
async function reconcileIndex(store) {
  const known = (await read(store,'ops/import'))?.versions || {};
  const { blobs } = await store.list({ prefix:'orders/' });
  const batch = blobs.filter(({key,etag}) => /^orders\/MIVA-IG-\d{6}-[A-Z0-9]{6}\.json$/.test(key) &&
    (!etag || known[key] !== etag)).sort((a,b) => b.key.localeCompare(a.key)).slice(0,6);
  if (!batch.length) return;
  const orders = await Promise.all(batch.map(({key}) => read(store,key)));
  const versions = {};
  for (const [i,order] of orders.entries()) if (order) {
    await indexOrder(store,order);
    if (batch[i].etag) versions[batch[i].key] = batch[i].etag;
  }
  await change(store,'ops/import',old => ({versions:{...old?.versions,...versions}}));
}

export async function audit({ store, bot, env, now = Date.now(), carrier = readCarrier, checkbox = readCheckbox }) {
  const day = kyivDay(now);
  const stamp = new Date(now).toISOString();
  const chats = operators(env);
  if (!chats.length) throw new Error('no_private_recipient');
  const previous = await read(store,'ops/problems');
  const start = previous?.start || day;
  const health = [];
  try { await reconcileIndex(store); }
  catch { health.push('Історія замовлень оновлена не повністю.'); }
  const eligible = Object.values((await read(store,'ops/shipments'))?.entries || {}).filter(o => o.ttn && !o.cancelled &&
    /^\d{14}$/.test(o.ttn) && kyivDay(o.sentAt || o.createdAt) >= start);
  const completed = { ...previous?.completed };
  for (const id of Object.keys(completed)) if (completed[id] < dayBefore(day,30)) delete completed[id];
  const pending = eligible.filter(o => !completed[o.id]).sort((a,b) => a.id.localeCompare(b.id));
  const offset = pending.findIndex(o => o.id > (previous?.after || ''));
  const pivot = offset < 0 ? 0 : offset;
  const batch = await withState(store,[...pending.slice(pivot), ...pending.slice(0,pivot)].slice(0,24));
  const since = new Date(Math.min(now,...batch.map(o => Date.parse(o.sentAt || o.createdAt))) - 86400000).toISOString();
  const hasProjects = batch.some(o => o.codAmount > 0);
  const [np,cb] = await Promise.allSettled([carrier(batch.map(o => o.ttn),env),checkbox(since,env,fetch,hasProjects)]);
  if (np.status === 'rejected' || batch.some(o => !np.value.has(o.ttn))) health.push('Нова пошта: не всі статуси доступні.');
  if (cb.status === 'rejected') health.push('Не вдалося перевірити касу або проєкти Checkbox.');
  else if (cb.value.offline) health.push('Перевірте касу Checkbox: є ознака блокування або офлайну.');
  else if (cb.value.shiftMismatch) health.push('Перевірте зміну Checkbox: інша каса, дата або каса неактивна.');
  else if (hasProjects && kyivClock(now).hour >= 9 && kyivClock(now).hour < 20 &&
      (cb.value.shiftClosed || cb.value.shiftUnknown)) health.push('Є післяплати, відкриту зміну Checkbox не підтверджено.');
  const entries = { ...previous?.entries };
  const pickup = new Set((previous?.pickup || []).filter(id=>pending.some(row=>row.id===id)));
  for (const row of Object.values(entries)) {
    if (eligible.some(o => o.id === row.id)) continue;
    if (row.sentAt && kyivDay(row.sentAt) < dayBefore(day,30)) continue;
    delete entries[row.id];
  }
  const notices = [];
  const events = {};
  await Promise.all(batch.map(async item => {
    const journal = item.linked ? await read(store,'actions/checkbox-delivery/' + item.ttn + '.json') : null;
    const delta = observation(item,np.value?.get(item.ttn),journal,cb.value,now);
    const result = await change(store,stateKey(item.id),old => {
      if (old?.checkedAt > stamp) return null;
      const next = { ...old,...delta };
      if (old?.final && !delta.final && delta.project) {
        next.final = old.final;
        if (!['returned','cancelled'].includes(delta.project)) next.project = 'conflict';
      }
      return next;
    });
    const row = { ...item,ops:result.value };
    const s = row.ops;
    if(s.pickup)pickup.add(item.id);
    else pickup.delete(item.id);
    if ([s.shippedDay,s.refusedDay,s.returnDay,s.receivedAt && kyivDay(s.receivedAt)].includes(day)) events[item.id] = row;
    const problem = issue(row,now);
    if (problem) {
      if (problem !== entries[item.id]?.reason) notices.push('ТТН …' + item.ttn.slice(-4) + ' · ' + problem);
      entries[item.id] = { ...row, reason:problem };
    } else delete entries[item.id];
    if (!problem && s.carrier === 'received' && (s.final || !item.codAmount)) completed[item.id] = day;
  }));
  if (Object.keys(events).length) await change(store,'ops/events/' + day, old => ({entries:{...old?.entries,...events}}));
  const warning = health.join('\n');
  // Persist only the result of the existing check, never the shift or register payload.
  const cash = cb.status !== 'fulfilled' ? 'unknown' : cb.value.offline ? 'offline'
    : cb.value.shiftMismatch ? 'mismatch' : cb.value.shiftOpen ? 'opened' : cb.value.shiftClosed ? 'closed'
    : hasProjects ? 'unknown' : 'unchecked';
  if (warning && previous?.health !== warning) notices.unshift(warning);
  const state = await change(store,'ops/problems',old => old?.lastCheck >= stamp ? null : ({
    entries,completed,start,health:warning,cash,pickup:[...pickup],lastCheck:stamp,after:batch.at(-1)?.id || '',
    reported:old?.reported || start
  }));
  if (!state.changed) return { skipped:true };
  if (notices.length) {
    const text = ['⚠️ MIVA · контроль',...notices.slice(0,12),'Усі проблеми: /issues. Чеки не повторюйте.'].join('\n');
    await Promise.all(chats.map(chat => sendOnce(store,bot,chat,'warning:'+stamp,text)));
  }
  const yesterday = dayBefore(day);
  if (start <= yesterday && state.value.reported !== day) {
    const text = await report(store,await reportRows(store,yesterday),yesterday);
    await Promise.all(chats.map(chat => sendOnce(store,bot,chat,'report:'+yesterday,text)));
    await change(store,'ops/problems',old => ({ ...old,reported:day }));
  }
  return { checked:batch.length,pending:pending.length,issues:Object.keys(entries).length,healthy:!warning };
}

export const handler = async event => {
  if (process.env.CONTEXT && process.env.CONTEXT !== 'production') return { statusCode:204 };
  try {
    connectOrderStore(event);
    const context = { store:db(event),bot:telegramClient(process.env.TELEGRAM_BOT_TOKEN),env:process.env };
    const [main, forms] = await Promise.allSettled([audit(context), checkSiteSubmissions(context)]);
    if (forms.status === 'rejected') console.error('site_form_check_incomplete');
    if (main.status === 'rejected') throw main.reason;
    const result = main.value;
    console.info('miva_audit',result);
    return { statusCode:200,body:JSON.stringify(result) };
  } catch {
    console.error('miva_audit_incomplete');
    return { statusCode:500,body:'audit_incomplete' };
  }
};
