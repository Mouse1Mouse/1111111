import { kyivDay } from './fiscal-shift.js';
import { change, read } from './ops-store.js';
import { issue } from './delivery-audit.js';
import { getCatalogProduct } from './product-catalog.js';
import { setCostGuide, unitRate } from './set-costs.js';

const short = { '150':'BED-150', '200':'BED-200', euro:'BED-EURO', euro2:'BED-EURO-2', family:'BED-FAMILY' };
const sum = (items, fn) => items.reduce((total,x) => total + fn(x), 0);
const amount = number => (number / 100).toFixed(2) + ' грн';
const money = str => /^\d{1,7}(?:[.,]\d{1,2})?$/.test(str ?? '') ? Math.round(Number(str.replace(',','.')) * 100) : null;

export const costHelp = [
  '<b>Витрати · у гривнях</b>',
  'За одиницю: /cost код тканина решта (усі витрати без тканини).',
  'Коди: 150, 200, euro, euro2, family або повний артикул MIVA-… зі звіту.',
  'За день: /expenses реклама додаткове_пакування інші_додаткові',
  'Не дублюйте витрати із собівартості. Якщо є лише реклама на 300 грн: /expenses 300 0 0.',
  'За потреби додайте дату РРРР-ММ-ДД у кінці. Повторна команда замінює суму, а не додає її.',
  'Вартість товару діє з указаної дати. Якщо витрат не було, впишіть нулі.',
  'Перегляд: /report або /report РРРР-ММ-ДД.'
].join('\n');

export function validDay(day) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0,10) === day && day <= kyivDay();
}

export async function recordCosts(store, text) {
  const [cmd, first, second, third, day = kyivDay(), ...other] = text.trim().split(/\s+/);
  const dayExpense = cmd === '/expenses';
  const values = (dayExpense ? [first,second,third] : [second,third]).map(money);
  if (!validDay(day) || other.length || values.includes(null)) return costHelp;
  if (dayExpense) {
    const [ads, packaging, extra] = values;
    await change(store, 'ops/expenses/' + day, () => ({ ads, packaging, extra }));
    return day + ' · реклама, додаткове пакування, інші додаткові: ' + values.map(amount).join(' / ') +
      (packaging || extra ? '\nВіднімаються окремо. Перевірте, що цих витрат немає в собівартості.' : '');
  }
  const sku = Object.hasOwn(short,first) ? 'MIVA-' + short[first] : first?.toUpperCase();
  if (cmd !== '/cost' || !sku || !getCatalogProduct(sku)) return costHelp;
  const [fabric, sewing] = values;
  await change(store, 'ops/rates', old => ({ rates: { ...old?.rates, [sku]: {
    ...old?.rates?.[sku], [day]: { fabric, sewing }
  } } }));
  return sku + ' з ' + day + ' · ' + amount(fabric + sewing) + ' за одиницю.';
}

export async function costOverview(store) {
  const guide = setCostGuide((await read(store,'ops/rates'))?.rates,kyivDay());
  if (!guide) return costHelp;
  const { nonFabric, components, listed, difference } = guide.included;
  return ['<b>Собівартість нових комплектів</b>',
    'Тканина (' + amount(guide.metrePrice) + '/пог. м) + решта витрат = повна собівартість.',
    ...guide.items.map(i => i.name + ' · ' + String(i.metres).replace('.',',') + ' м · ' +
      amount(i.fabric) + ' + ' + amount(i.sewing) + ' = <b>' + amount(i.fabric+i.sewing) + '</b>'),
    '', '<b>Що входить у стандартні ' + amount(nonFabric) + ' без тканини</b>',
    ...components.map(c=>c.name + ': ' + amount(c.amount)),
    'Разом за переліком: ' + amount(listed) + '. Різниця до погодженої суми: ' + amount(difference) + '.',
    'Пакування й матеріали вже враховано.', '',costHelp].join('\n');
}

export function makeReport(orders, day, rates = {}, expenses, now = Date.now(), incomplete = '') {
  const active = orders.filter(o => !o.cancelled);
  const created = active.filter(o => kyivDay(o.createdAt) === day);
  const shipped = active.filter(o => o.ops?.shippedDay === day);
  const delivered = active.filter(o => o.ops?.receivedAt && kyivDay(o.ops.receivedAt) === day);
  const refused = active.filter(o => o.ops?.refusedDay === day);
  const returned = active.filter(o => o.ops?.returnDay === day);
  const problems = active.filter(o => issue(o, now));
  const revenue = sum(delivered, o => Math.round(o.totalAmount * 100));
  const missing = new Set();
  let cost = 0;
  for (const order of delivered) {
    if (!order.lines?.length || sum(order.lines, l => Math.round(l.unitPrice * 100) * l.quantity) !== Math.round(order.totalAmount * 100)) {
      missing.add(order.id);
      continue;
    }
    for (const part of order.lines) {
      const rate = unitRate(rates, part.sku, kyivDay(order.createdAt));
      if (rate === null) missing.add(part.sku);
      else cost += (rate.fabric + rate.sewing) * part.quantity;
    }
  }
  if (!expenses) missing.add('витрати за день');
  if (returned.length) missing.add('звірка повернень');
  if (incomplete) missing.add('повні дані доставки');
  const operating = expenses ? expenses.ads + expenses.packaging + expenses.extra : 0;
  const sitePaid = active.filter(o => o.source === 'site' && o.status === 'success' && o.paymentDate === day);
  return [
    '<b>MIVA · ' + day + ' · Київ</b>',
    incomplete ? '⚠️ ' + incomplete : '',
    'Замовлення: ' + created.length + ' (сайт: ' + created.filter(o => o.source === 'site').length +
      ', Instagram: ' + created.filter(o => o.source === 'instagram').length + ')',
    'Сума замовлень: ' + amount(sum(created, o => Math.round(o.totalAmount * 100))),
    'Онлайн-оплати сайту: ' + amount(sum(sitePaid, o => Math.round(o.totalAmount * 100))) + ' (окремо, не додаються до видачі)',
    'Відправлено: ' + shipped.length + ' · отримано: ' + delivered.length,
    'Відмови: ' + refused.length + ' · повернення: ' + returned.length,
    'Вартість виданого товару: ' + amount(revenue),
    expenses ? 'Реклама / додаткове пакування / інші додаткові: ' + [expenses.ads,expenses.packaging,expenses.extra].map(amount).join(' / ') : '',
    missing.size ? 'Прибуток не пораховано. Бракує: ' + [...missing].slice(0,12).join(', ') + '. /costs'
      : 'Собівартість: ' + amount(cost) + '\nРезультат за внесеними витратами: ' + amount(revenue - cost - operating),
    'Потребують уваги зараз: ' + problems.length + (problems.length ? ' · /issues' : ''),
    'Доставка — за днем першого підтвердження в боті, не за випискою. Лише обліковані замовлення.'
  ].filter(Boolean).join('\n');
}

export async function report(store, rows, day) {
  const [costs, expenses, control] = await Promise.all([read(store,'ops/rates'),read(store,'ops/expenses/' + day),read(store,'ops/problems')]);
  const incomplete = !control || control.start > day ? 'Немає повної історії перевірок за день.'
    : control.health || (day === kyivDay() && Date.now() - Date.parse(control.lastCheck) > 3600000
      ? 'Перевірка доставки не оновлювалася понад годину.' : '');
  return makeReport(rows, day, costs?.rates, expenses,Date.now(),incomplete);
}
