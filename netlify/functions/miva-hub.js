import { db, history, read, recent, stateKey, validId, webKey, dayBefore, summary } from '../lib/ops-store.js';
import { kyivDay } from '../lib/fiscal-shift.js';
import { issue, readCarrier } from '../lib/delivery-audit.js';
import { identify, session, verify, makeCode, redeem } from '../lib/hub-auth.js';
import { reportRows } from '../lib/ops-dashboard.js';
import { report, validDay } from '../lib/ops-report.js';
import { periodLedger } from '../lib/hub-ledger.js';
import { labels } from '../lib/hub-print.js';
import { telegramClient } from '../lib/telegram-client.js';
import { hubCarrier, trackShipments } from '../lib/hub-tracking.js';

const response = (statusCode, data = {}) => ({
  statusCode, headers: { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff', 'Cross-Origin-Resource-Policy':'same-origin' },
  body: JSON.stringify(data)
});

const field = (value, n = 100) => String(value ?? '').slice(0,n);
const receipt = id => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) ? id : '';
async function card(store, id) {
  const [o,s] = await Promise.all([
    read(store,id.startsWith('MIVA-IG-') ? 'orders/' + id + '.json' : webKey(id)),read(store,stateKey(id))
  ]);
  if (!o || o.id !== id || !o.createdAt) return null;
  const ops = s || {};
  const cancelled = !!o.cancelledAt || o.status === 'cancelled';
  const info=summary(o);
  return {
    id, day:kyivDay(o.createdAt), created:o.createdAt, site:o.source === 'site', cancelled,
    number:field(o.customerOrderNumber), name:field(o.customerName), phone:field(o.phone,25),
    handle:field(o.instagramHandle), city:field(o.city), branch:field(o.branch,180),
    color:field(o.color), items:field(o.itemsSummary,1200), ttn:field(o.ttn,25),
    label:o.ttn && o.novaPoshtaLabel?.ttn===o.ttn ? field(o.novaPoshtaLabel.text,36) : '',
    total:o.totalAmount, advance:o.prepaymentAmount, cod:o.codAmount,
    payment:o.source === 'site' ? field(o.status) : '', carrier:field(ops.carrier),
    project:field(ops.project), first:receipt(ops.advance), final:receipt(ops.final),
    checked:ops.checkedAt || '', warning:cancelled ? '' : issue({...info,ops}),
    linked:!!info.linked, smsFailed:!!ops.smsFailed,
    editable:o.source==='instagram' && !cancelled && !o.ttn && !o.receiptNumber && !o.fiscalReceipt && !['closed','receipt_done'].includes(o.status),
    updated:o.updatedAt, issued:o.novaPoshtaCreatedAt, shipped:ops.shippedDay,
    pickup:!!ops.pickup, pickupSince:ops.pickupSince, received:ops.receivedAt,
    refused:ops.refusedDay, returned:ops.returnDay, cancelledAt:o.cancelledAt,
    carrierAt:ops.carrierAt, checkboxAt:ops.checkboxAt
  };
}

export async function serveHub(event, env, getStore, now = Date.now()) {
  if (event.httpMethod !== 'POST') return response(405);
  if (env.CONTEXT && env.CONTEXT !== 'production') return response(403);
  const headers = event.headers || {};
  if (headers.origin && !['https://miva.com.ua','https://www.miva.com.ua'].includes(headers.origin)) return response(403);
  if (!/^application\/json(?:;|$)/i.test(headers['content-type']) || !event.body || event.body.length > 12000) return response(400);
  let body;
  try { body = JSON.parse(event.body); } catch { return response(400); }
  if (!body?.action || !env.TELEGRAM_BOT_TOKEN) return response(403);
  const {action,ids,day} = body;
  if (action === 'login' || action === 'redeem') {
    const id = action === 'login' ? identify(body.init,env,now) : await redeem(getStore(),body.code,env,now);
    return id ? response(200,session(id,action === 'login' ? 'tg' : 'web',env,now)) : response(401);
  }
  const user = verify(body.token,env,now);
  if (!user) return response(401);
  const store = getStore();
  if (action === 'pair' && user.via === 'tg') return response(200,await makeCode(store,user.id,now));
  const today = kyivDay(now);
  if (action === 'track' && validId(body.id)) {
    const row=await card(store,body.id);
    if(!row || row.cancelled || !/^\d{14}$/.test(row.ttn))return response(409);
    const hit=(await readCarrier([row.ttn],env)).get(row.ttn);
    const carrier=hubCarrier(hit);
    if(!carrier)return response(503);
    return response(200,{id:row.id,ttn:row.ttn,carrier,carrierAt:new Date(now).toISOString(),
      pickup:hit.status==='transit' && ['7','8'].includes(hit.code)});
  }
  if (action === 'archive') {
    const [instagram,site] = await Promise.all(['orders/','ops/site/'].map(prefix=>store.list({prefix})));
    const keys = [...instagram.blobs.map(b=>/^orders\/(MIVA-IG-[A-Z0-9-]+)\.json$/.exec(b.key)?.[1]),
      ...site.blobs.map(b=>/^ops\/site\/(MIVA-[a-zA-Z0-9-]+)$/.exec(b.key)?.[1])];
    return response(200,{ids:[...new Set(keys.filter(validId))].sort().reverse()});
  }
  if (action === 'ledger' && [1,7,30].includes(body.days)) {
    return response(200,await periodLedger(store,today,body.days,now));
  }
  if (action === 'print') {
    const file=await labels(store,body.items,body.format);
    return file ? response(200,{file}) : response(409);
  }
  if (action === 'editor' && validId(body.id)) {
    if (!(await card(store,body.id))?.editable) return response(409);
    const bot=await telegramClient(env.TELEGRAM_BOT_TOKEN).getMe();
    if (!/^[a-zA-Z0-9_]{5,32}$/.test(bot?.username||'')) return response(503);
    return response(200,{bot:bot.username});
  }
  if (action === 'list') {
    const days = body.days === 30 ? 30 : 7;
    const [orders,state,shipments] = await Promise.all([recent(store,days,today),read(store,'ops/problems'),
      read(store,'ops/shipments')]);
    const {updates,include,asOf,missing}=await trackShipments(shipments,orders,state,env,now);
    const start = dayBefore(today,days-1);
    // Include prepared shipments even if the draft predates the selected week.
    // Changing tabs must not remove them from the attention queue.
    const all = [...orders.filter(o => kyivDay(o.createdAt) >= start).map(o => o.id),...Object.keys(state?.entries || {}),...(state?.pickup||[]),...include,
      ...updates.map(u=>u.id)];
    return response(200,{today,ids:[...new Set(all.filter(validId))],checked:state?.lastCheck || '',health:state?.health || '',
      tracking:{updates,asOf,missing},
      cash:state?.cash || 'unknown'});
  }
  if (action === 'history' && typeof body.phone === 'string') {
    return response(200,{ids:(await history(store,body.phone)).map(row => row.id).filter(validId)});
  }
  if (action === 'cards' && Array.isArray(ids) && ids.length <= 20 && ids.every(validId)) {
    const rows = await Promise.all([...new Set(ids)].map(id => card(store,id)));
    return response(200,{rows:rows.filter(Boolean)});
  }
  if (action === 'report' && typeof day === 'string' && validDay(day) && day <= today) {
    const text = await report(store,await reportRows(store,day),day);
    return response(200,{text:text.replace(/<\/?b>/g,'')});
  }
  return response(400);
}

export async function handler(event) {
  try { return await serveHub(event,process.env,() => db(event)); }
  catch { console.error('hub_read_unavailable'); return response(503); }
}
