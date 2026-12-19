import { db, history, read, recent, stateKey, validId, webKey, dayBefore, summary } from '../lib/ops-store.js';
import { kyivDay } from '../lib/fiscal-shift.js';
import { issue } from '../lib/delivery-audit.js';
import { identify, session, verify, makeCode, redeem } from '../lib/hub-auth.js';
import { reportRows } from '../lib/ops-dashboard.js';
import { report, validDay } from '../lib/ops-report.js';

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
  return {
    id, day:kyivDay(o.createdAt), created:o.createdAt, site:o.source === 'site', cancelled,
    number:field(o.customerOrderNumber), name:field(o.customerName), phone:field(o.phone,25),
    handle:field(o.instagramHandle), city:field(o.city), branch:field(o.branch,180),
    color:field(o.color), items:field(o.itemsSummary,1200), ttn:field(o.ttn,25),
    total:o.totalAmount, advance:o.prepaymentAmount, cod:o.codAmount,
    payment:o.source === 'site' ? field(o.status) : '', carrier:field(ops.carrier),
    project:field(ops.project), first:receipt(ops.advance), final:receipt(ops.final),
    checked:ops.checkedAt || '', warning:cancelled ? '' : issue({...summary(o),ops})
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
  if (action === 'list') {
    const days = body.days === 30 ? 30 : 7;
    const [orders,state] = await Promise.all([recent(store,days,today),read(store,'ops/problems')]);
    const start = dayBefore(today,days-1);
    const all = [...orders.filter(o => kyivDay(o.createdAt) >= start).map(o => o.id),...Object.keys(state?.entries || {})];
    return response(200,{today,ids:[...new Set(all.filter(validId))],checked:state?.lastCheck || '',health:state?.health || ''});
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
