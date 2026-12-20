// Read-only audit. No shift, receipt, refund, project or waybill writes.
import { kyivDay } from './fiscal-shift.js';
import { checkboxDeliveryAdvanceId } from './checkbox-delivery-linked-attempt.js';

const uuid = v => typeof v === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(v);
const ttn = v => typeof v === 'string' && /^\d{14}$/.test(v);
const cents = v => Math.round(Number(v) * 100);
const key = v => String(v ?? '').toLowerCase();

export async function readCarrier(numbers, env, request = fetch) {
  const unique = [...new Set(numbers.filter(ttn))];
  if (!unique.length) return new Map();
  const apiKey=env.NOVA_POSHTA_API_KEY?.trim();
  if (!apiKey || unique.length > 50) throw new Error('tracking_unavailable');
  const res = await request('https://api.novaposhta.ua/v2.0/json/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(6000), redirect: 'error',
    body: JSON.stringify({ apiKey, modelName: 'TrackingDocument',
      calledMethod: 'getStatusDocuments', methodProperties: { Documents: unique.map(DocumentNumber => ({ DocumentNumber })) } })
  });
  const reply = res.ok && await res.json();
  if (!reply?.success || !Array.isArray(reply.data)) throw new Error('tracking_unavailable');
  const map = new Map();
  for (const row of reply.data) {
    const number = String(row?.Number ?? row?.DocumentNumber ?? '').trim();
    if (!unique.includes(number)) continue;
    const code = String(row.StatusCode ?? '').trim();
    const status = ['9','10','11'].includes(code) ? 'received'
      : ['102','103','108'].includes(code) ? 'refused'
      : ['2','3'].includes(code) ? 'unavailable'
      : ['4','41','5','6','7','8','12','101'].includes(code) ? 'transit'
      : code === '1' ? 'prepared' : 'unknown';
    map.set(number, { status, code });
  }
  return map;
}

async function checkboxReader(env, request, checkShift, timeoutMs) {
  const license = env.CHECKBOX_LICENSE_KEY?.trim(), pin = env.CHECKBOX_CASHIER_PIN?.trim();
  const expected = env.MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID?.trim();
  const fiscal = env.MIVA_CHECKBOX_LINKED_FISCAL_REGISTER?.trim();
  if (!license || !pin || (!expected && !fiscal)) throw new Error('register_config');
  const headers = { 'X-License-Key': license, 'Content-Type': 'application/json',
    'X-Client-Name': 'MIVA Telegram Delivery', 'X-Client-Version': '1.0.0' };
  const signal = AbortSignal.timeout(timeoutMs);
  const api = async (path, body) => {
    const res = await request('https://api.checkbox.ua/api/v1/' + path, { signal, redirect: 'error',
      headers: { ...headers }, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body) });
    if (res.status !== 200) throw new Error('checkbox_' + res.status);
    return res.json();
  };
  const reg = await api('cash-registers/info');
  if (reg?.is_test !== false || !uuid(reg.id) ||
      (expected && key(reg.id) !== key(expected)) || (fiscal && reg.fiscal_number !== fiscal)) throw new Error('register_identity');
  const health = { register:reg.id, offline:reg.is_active === false || reg.active === false ||
    reg.is_blocked === true || reg.offline_mode === true || reg.stay_offline === true };
  if (!checkShift) return { health };
  const auth = await api('cashier/signinPinCode', { pin_code: pin });
  if (!/^[\w.-]{16,8192}$/.test(auth?.access_token ?? '')) throw new Error('cashier_auth');
  headers.Authorization = 'Bearer ' + auth.access_token;
  // The device flag is only a hint; overnight closure is normal.
  try {
    const shift = await api('cashier/shift');
    const sameRegister = key(shift?.cash_register?.id) === key(reg.id);
    health.shiftClosed = shift === null || (sameRegister && shift?.status === 'CLOSED');
    health.shiftMismatch = shift?.status === 'OPENED' && (!sameRegister ||
      shift.cash_register?.active === false || !shift.opened_at || kyivDay(shift.opened_at) !== kyivDay());
    health.shiftOpen = !health.shiftMismatch && shift?.status === 'OPENED' && uuid(shift.id) &&
      shift.closed_at == null && shift.cash_register?.active === true;
    health.shiftUnknown = !health.shiftOpen && !health.shiftClosed && !health.shiftMismatch;
  } catch { health.shiftUnknown = true; }
  return { api, health };
}

export async function readCheckboxShift(env = process.env, request = fetch) {
  const { health } = await checkboxReader(env,request,true,4500);
  return health;
}

export async function readCheckbox(since, env, request = fetch, checkProjects = true) {
  const { api, health } = await checkboxReader(env,request,checkProjects,9500);
  if (!checkProjects) return { ...health,projects:[] };
  const projects = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const params = new URLSearchParams({ provider: 'novapost', date_from: since, limit: '100', offset: String(offset) });
    const page = await api('ettn?' + params);
    if (!Array.isArray(page) || page.some(p => !uuid(p?.id) || !ttn(p.ettnNumber))) throw new Error('project_list');
    projects.push(...page);
    if (page.length < 100) return { projects,...health };
  }
  throw new Error('project_list_truncated');
}

export function inspectProject(order, journal, data) {
  if (!data) return {};
  const matches = data.projects.filter(p => p.ettnNumber === order.ttn);
  const valid = journal?.orderId === order.id && journal.ttn === order.ttn && journal.version === 2;
  const advance = valid && journal.receiptId === checkboxDeliveryAdvanceId(order.ttn) && journal.advanceConfirmedAt &&
    journal.relationId && ['advance_done','project_reserved','created'].includes(journal.state) ? journal.receiptId : null;
  const base = { advance, final: null };
  if (matches.length === 0) return { ...base, project: 'missing' };
  const [p] = matches;
  if (order.linked && !advance) return { ...base, project:'unverified' };
  const relation = p.receiptRelationId ?? p.receiptBody?.relationId;
  if (matches.length !== 1 || !uuid(p.id) || !uuid(data.register) || key(p.cashRegister?.id) !== key(data.register) ||
      p.totalSum !== cents(order.codAmount) || (p.provider && p.provider !== 'novapost') ||
      (valid && journal.projectId && key(journal.projectId) !== key(p.id)) ||
      (advance && (relation !== journal.relationId || (p.receiptBody?.relationId && p.receiptBody.relationId !== relation)))) {
    return { ...base, project: 'conflict' };
  }
  const status = key(p.status);
  if (status === 'returned' || status === 'cancelled') return { ...base, project: status };
  if (status === 'receipt_error' || p.rawError) return { ...base, project: 'error' };
  if (status === 'created') return { ...base, project: 'waiting' };
  if (['done','done_without_sms'].includes(status) && uuid(p.receiptId) && p.receiptId !== advance) {
    return { ...base, project: 'done', final: p.receiptId, smsFailed: status === 'done_without_sms' };
  }
  return { ...base, project: 'unverified' };
}

export function observation(item, carrier, journal, data, now) {
  const old = item.ops || {};
  const today = kyivDay(now);
  const next = { checkedAt: new Date(now).toISOString() };
  if (carrier) {
    next.carrier = carrier.status;
    next.pickup = carrier.status === 'transit' && ['7','8'].includes(String(carrier.code));
    next.pickupSince = next.pickup ? old.pickupSince || next.checkedAt : null;
    next.carrierAt = next.checkedAt;
    if (['transit','received','refused'].includes(carrier.status)) next.shippedDay = old.shippedDay || today;
    if (carrier.status === 'received') next.receivedAt = old.receivedAt || next.checkedAt;
    if (carrier.status === 'refused') next.refusedDay = old.refusedDay || today;
  }
  if (item.codAmount > 0 && data) {
    Object.assign(next, { smsFailed:false }, inspectProject(item, journal, data));
    if (next.project === 'returned') next.returnDay = old.returnDay || today;
    next.checkboxAt = next.checkedAt;
  }
  return next;
}

export function issue(item, now = Date.now()) {
  const s = item.ops || {};
  if (s.project === 'returned') return 'Повернення в Checkbox. Перевірте оплату та аванс.';
  if (s.carrier === 'refused') return 'Відмова від посилки. Перевірте повернення й аванс.';
  if (s.carrier === 'unavailable') return 'Нова пошта не підтвердила ТТН.';
  if (s.project === 'cancelled') return 'Проєкт скасовано. Перевірте відправлення.';
  if (s.project === 'error') return 'Checkbox повідомив про помилку чека.';
  if (s.project === 'conflict') return 'Розбіжність проєкту, суми або прив’язки. Не дублюйте чек.';
  if (s.smsFailed) return 'Чек є, але SMS не підтверджено.';
  if ((item.linked || s.advance || s.project === 'waiting') && item.codAmount > 0 && s.receivedAt &&
      !s.final && now - Date.parse(s.receivedAt) >= 900000)
    return 'Посилку видано, фінальний чек не підтверджено.';
  if (item.linked && s.project === 'missing' && now - Date.parse(item.sentAt || item.createdAt) >= 1200000)
    return s.advance ? 'Аванс є, проєкт не знайдено. Не повторюйте аванс.' : 'Аванс і проєкт не підтверджені.';
  if (s.project === 'unverified') return 'Checkbox: статус фінального чека потребує звірки.';
  return '';
}
