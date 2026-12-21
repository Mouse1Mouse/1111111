import { escapeHtml, normalizeUkrainianPhone } from './order-core.js';
import { kyivDay } from './fiscal-shift.js';
import { issue } from './delivery-audit.js';
import { read, recent, history, withState, webKey, stateKey, validId, digest, change, operators } from './ops-store.js';
import { costOverview, report, recordCosts, validDay } from './ops-report.js';

const h = value => escapeHtml(String(value ?? ''));
const button = (text, callback_data) => ({ text, callback_data });
const options = rows => ({ reply_markup: { inline_keyboard: rows } });
export const dashboard = '📊 Звіт і контроль';
export const hubButton = { text:'Відкрити MIVA Hub', web_app:{url:'https://miva.com.ua/hub/'} };
const labels = {
  awaiting_payment: 'оплату не підтверджено', created: 'рахунок створено', processing: 'банк обробляє',
  hold: 'резерв коштів', success: 'оплачено', reversed: 'повернено', review: 'звірити суму',
  failure: 'оплата не пройшла', expired: 'рахунок прострочено'
};
const carrier = { prepared: 'ТТН створено', transit: 'в дорозі / на пошті', received: 'отримано',
  refused: 'відмова', unavailable: 'ТТН недоступна', unknown: 'уточнюється' };

export const shortStatus = row => row.cancelled ? 'скасовано' : row.source === 'site'
  ? labels[row.status] || 'звірити' : row.ops?.project === 'returned' ? 'повернення'
    : carrier[row.ops?.carrier] || (row.ttn ? 'ТТН створено' : 'картка');

export function compactCard(order, state = {}, details = false) {
  const site = order.source === 'site';
  const lines = [
    '<b>' + h(order.id) + '</b> · ' + (site ? 'Сайт' : 'Instagram'),
    '👤 ' + h(order.customerName) + (details ? ' · ' + h(order.phone) : ''),
    '📍 ' + h(order.city) + ' · ' + h(order.branch),
    '🛏 ' + h(String(order.itemsSummary || '').slice(0,details ? 1200 : 160)),
    '💰 ' + order.totalAmount + ' грн',
    site ? 'Банк: ' + shortStatus(order) : 'Аванс: ' + order.prepaymentAmount + ' грн · залишок: ' + order.codAmount + ' грн',
    order.ttn ? '🚚 ТТН ' + h(order.ttn) + ' · ' + (carrier[state.carrier] || 'створено') : '',
    order.ttn && order.novaPoshtaLabel?.ttn===order.ttn ? '🏷 Передано в Нову пошту: ' + h(order.novaPoshtaLabel.text) : '',
    details && order.comments ? h(order.comments) : '',
    details && order.email ? h(order.email) : ''
  ];
  if (order.checkboxDeliveryIntent?.sendEmail) lines.push('📧 Надсилання через Checkbox замовлено · доставка листа не перевірена');
  if (!site && order.ttn && order.codAmount > 0) {
    if (order.prepaymentAmount > 0) lines.push(state.advance ? '✅ Чек авансу підтверджено' : 'Чек авансу: немає підтвердження');
    if (state.project === 'waiting') lines.push('✅ Проєкт є · очікуємо видачу й чек');
    else if (state.project === 'done' && state.final) lines.push('✅ Фінальний чек підтверджено');
    else lines.push('Проєкт: ' + (state.project === 'missing' ? 'не знайдено' : 'потрібна перевірка'));
    const alert = issue({ ...order, ops: state,sentAt:order.novaPoshtaCreatedAt,
      linked: !!order.checkboxDeliveryIntent || (!!order.novaPoshtaCreatedAt && order.prepaymentAmount > 0) });
    if (alert) lines.push('⚠️ ' + alert);
  }
  if (state.checkedAt) lines.push('Перевірка: ' + new Date(state.checkedAt).toLocaleString('uk-UA',{ timeZone:'Europe/Kyiv' }));
  return lines.filter(Boolean).join('\n');
}

export function compactButtons(order, state = {}, details = false) {
  const rows = [];
  if (order.ttn) rows.push([button('🖨 А4', 'np_label:a4:' + order.id),button('🏷 100×100','np_label:zebra:' + order.id)]);
  rows.push([button(details ? 'Згорнути' : 'Детальніше', (details ? 'ops:' : 'detail:') + order.id),
    button('Історія','history:' + order.id)]);
  if (details) {
    const links = [[state.advance,'Чек авансу'],[state.final,'Фінальний чек']].filter(([id]) => /^[a-f\d-]{36}$/i.test(id))
      .map(([id,text]) => ({ text, url:'https://check.checkbox.ua/' + id }));
    if (links.length) rows.push(links);
  }
  return options(rows);
}

export async function warnDuplicate(store, bot, chat, order, confirmed = false) {
  const key = 'ops/duplicate/' + digest([order.phone,order.totalAmount,order.prepaymentAmount].join(':'));
  const now = Date.now();
  const recentOrders = await history(store,order.phone);
  // A cancelled, unshipped draft must not block its corrected replacement.
  const lock = await change(store,key,old => !old || now - old.time > 86400000 ||
    recentOrders.some(row => row.id === old.id && row.cancelled && !row.ttn)
    ? { id: order.id, time: now } : null);
  const same = recentOrders.find(o => o.id !== order.id && !o.cancelled &&
    o.totalAmount === order.totalAmount && now - Date.parse(o.createdAt) < 86400000);
  const previous = same?.id || lock.value.id;
  if (previous === order.id) return false;
  const proof = digest(JSON.stringify([order.id,order.phone,order.totalAmount,order.itemsSummary,previous])).slice(0,12);
  const pending = !same?.ttn && validId(previous)
    ? await read(store,'actions/create-ttn/' + previous + '.json') : null;
  if (pending && pending.state !== 'cancelled_draft') {
    await bot.sendMessage(chat,'⚠️ Створення попередньої ТТН ще не звірено. Не повторюйте замовлення. Перевірте накладну в Новій пошті.',
      options([[button('Відкрити картку','ops:' + previous)], [button('Скасувати нову чернетку','opcancel:' + order.id)]]));
    return true;
  }
  if (confirmed === proof) return false;
  await bot.sendMessage(chat, '⚠️ За останню добу вже є схожа картка або спроба: ' + h(previous) +
    ' · ' + order.totalAmount + ' грн' + (same?.ttn ? ' · ТТН …' + h(same.ttn.slice(-4)) : '') +
    (same?.ttn && same.prepaymentAmount > 0 ? '. Для заміни ТТН не створюйте нову картку: аванс може пробитися повторно.' : '') +
    ' Перевірте, чи це окреме замовлення. Нову ТТН не створено.',
    options([[button('Відкрити попередню картку','ops:' + previous)],
      [button('Це інше замовлення','distinct:' + proof + ':' + order.id)], [button('Скасувати','opcancel:' + order.id)]]));
  return true;
}

export async function reportRows(store, day) {
  const [created, events, pending] = await Promise.all([recent(store,1,day), read(store,'ops/events/' + day),read(store,'ops/problems')]);
  const all = [...created,...Object.values(events?.entries || {}),...Object.values(pending?.entries || {})];
  const map = new Map(all.map(row => [row.id, row]));
  return [...map.values()];
}

export async function showList(store, bot, chat, rows, title, offset = 0, pageKey = '') {
  const slice = rows.slice(offset,offset+12);
  const enriched = await withState(store,slice);
  const keys = enriched.map(o => [button((o.source === 'site' ? 'Сайт' : 'IG') + ' · ' +
    String(o.customerName).slice(0,24) + ' · ' + o.totalAmount + ' грн · ' + shortStatus(o), 'ops:' + o.id)]);
  if (pageKey && offset+12 < rows.length) keys.push([button('Ще →',pageKey + ':' + (offset+12))]);
  return bot.sendMessage(chat, '<b>' + h(title) + '</b> · ' + rows.length +
    (rows.length ? '\nНатисніть замовлення для деталей.' : ''), keys.length ? options(keys) : {});
}

export async function panel({ store, bot, chat, input, actor, showInstagram }) {
  if (!operators().includes(String(chat)) || actor.chat?.type !== 'private' ||
      actor.from?.is_bot !== false || String(actor.from?.id) !== String(chat)) {
    return bot.sendMessage(chat,'Тільки для оператора в приватному чаті.');
  }
  const [cmd, value] = input === dashboard ? ['/report'] : input.split(/[:\s]+/);
  if (cmd === '/report' || cmd === 'report') {
    const day = value || kyivDay();
    if (!validDay(day)) return bot.sendMessage(chat,'Дата: /report РРРР-ММ-ДД');
    return bot.sendMessage(chat,await report(store,await reportRows(store,day),day),
      options([[button('Усі замовлення','all:0'),button('⚠️ Перевірити','issues')],
        [button('Витрати','costs'),button('Історія клієнта','lookup')],
        ...(process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS ? [[hubButton]] : [])]));
  }
  if (cmd === '/costs' || cmd === 'costs') return bot.sendMessage(chat,await costOverview(store));
  if (cmd === '/cost' || cmd === '/expenses') return bot.sendMessage(chat,await recordCosts(store,input));
  if (cmd === '/issues' || cmd === 'issues') {
    const data = await read(store,'ops/problems');
    const entries = Object.values(data?.entries ?? {});
    const offset = Math.max(0,Number(value)||0);
    const page = entries.slice(offset,offset+12);
    const notes = page.map(o => '…' + h(o.ttn.slice(-4)) + ' · ' + issue(o));
    const rows = page.map(o => [button('ТТН …' + o.ttn.slice(-4),'ops:' + o.id)]);
    if (offset+12 < entries.length) rows.push([button('Ще →','issues:'+(offset+12))]);
    return bot.sendMessage(chat, ['⚠️ Потребують уваги: ' + entries.length,
      data?.health || '', ...notes, data?.lastCheck ? 'Останній цикл: ' + new Date(data.lastCheck).toLocaleString('uk-UA',{timeZone:'Europe/Kyiv'}) : 'Очікуємо першу перевірку.']
      .filter(Boolean).join('\n'), rows.length ? options(rows) : {});
  }
  if (cmd === 'all' || cmd === '/all') return showList(store,bot,chat,await recent(store,30),'Сайт + Instagram · 30 днів',Number(value)||0,'all');
  if (cmd === 'lookup' || cmd === '/client') {
    const phone = normalizeUkrainianPhone(input.slice(cmd.length));
    if (!phone.valid) return bot.sendMessage(chat,'Надішліть /client і номер телефону в одному повідомленні.');
    return showList(store,bot,chat,await history(store,phone.phone),'Історія за номером телефону');
  }
  if (!validId(value)) return;
  const order = await read(store, value.startsWith('MIVA-IG-') ? 'orders/' + value + '.json' : webKey(value));
  if (!order || order.id !== value) return bot.sendMessage(chat,'Картку не знайдено.');
  if (cmd === 'history') return showList(store,bot,chat,await history(store,order.phone),'Історія за номером телефону');
  if (!order.ttn && order.source === 'instagram') return showInstagram(order);
  const state = await read(store,stateKey(value)) || {};
  const details = cmd === 'detail';
  return bot.sendMessage(chat,compactCard(order,state,details),compactButtons(order,state,details));
}
