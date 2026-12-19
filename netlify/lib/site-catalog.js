import catalog from '../../src/shop-catalog.json' with { type: 'json' };
import { getCatalogProduct } from './product-catalog.js';

const extras = {
  pidkovdra: ['MIVA-DUVET-', 'Підковдра'],
  navolochky: ['MIVA-PILLOWCASE-', 'Наволочки'],
  prostyradlo: ['MIVA-SHEET-FLAT-', 'Простирадло']
};

function required(value) {
  if (!value) throw new Error('invalid_catalog_order');
  return value;
}

function fitted(size, custom) {
  const match = required(/^(\d{1,3})×(\d{1,3})×(\d{1,2})$/u.exec(size));
  const [width, length, height] = match.slice(1).map(Number);
  required(width && length && height && width <= 220 && length <= 240 && height <= 30);
  const known = getCatalogProduct('MIVA-SHEET-FITTED-' + size.replaceAll('×', 'X'));
  return custom || !known ? 450 : known.price;
}

function siteItem(item) {
  const { id, title, chosenSet, chosenPillow = '', quantity, price, customFitted = false } = item;
  required(typeof id === 'string' && typeof chosenSet === 'string' && typeof customFitted === 'boolean');
  required(Number.isInteger(quantity) && quantity > 0 && quantity <= 100);
  const parts = [];
  if (Object.hasOwn(catalog.colors, id)) {
    required(title === catalog.colors[id] && catalog.pillows.some(p => p.label === chosenPillow));
    const size = chosenSet.match(/простирадло на резинці ([\d×]+)/u)?.[1];
    const set = required(catalog.sets.find(s => chosenSet === (size
      ? s.label.replace(/\d+×\d+ простирадло/u, 'простирадло на резинці ' + size) : s.label)));
    const sku = 'MIVA-BED-' + set.sku;
    required(getCatalogProduct(sku)?.price === set.price);
    parts.push({ sku, quantity, unitPrice: set.price });
    if (size) {
      const rate = fitted(size, customFitted);
      parts.push({ sku: 'MIVA-SHEET-FITTED-TIER-' + rate, quantity, unitPrice: rate });
    }
  } else {
    const prefix = id.split('-')[0];
    required(!chosenPillow && id === prefix + '-' + chosenSet);
    if (prefix === 'rezinka') {
      required(title === 'Резинка (' + chosenSet + ')');
      const rate = fitted(chosenSet, customFitted);
      parts.push({ sku: 'MIVA-SHEET-FITTED-TIER-' + rate, quantity, unitPrice: rate });
    } else {
      required(Object.hasOwn(extras, prefix) && /^\d{2,3}×\d{2,3}$/u.test(chosenSet));
      const [base, label] = extras[prefix];
      required(title === label + ' (' + chosenSet + ')');
      const sku = base + chosenSet.replace('×', 'X');
      parts.push({ sku, quantity, unitPrice: required(getCatalogProduct(sku)).price });
    }
  }
  const actual = parts.reduce((sum, p) => sum + p.unitPrice, 0);
  required(actual === price);
  return { id, title, chosenSet, chosenPillow, quantity, price: actual, customFitted, parts };
}

export function priceCart(items, requested) {
  required(Array.isArray(items) && items.length && items.length <= 50);
  const lines = items.map(siteItem);
  const total = lines.reduce((sum, item) => sum + item.price * item.quantity, 0);
  required(total === Number(requested) && total > 0);
  return { items: lines, total, parts: lines.flatMap(l => l.parts),
    summary: lines.map(l => [l.title, l.chosenSet, l.chosenPillow, l.quantity + ' шт. × ' + l.price + ' грн']
      .filter(Boolean).join(' · ')).join('\n') };
}
