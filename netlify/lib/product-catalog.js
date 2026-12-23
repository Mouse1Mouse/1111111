import { cleanText } from './order-core.js';
import { exactKopecks } from './exact-kopecks.js';

export const PRODUCT_CATALOG_VERSION = '2026-12-19';

const product = (sku, name, price, kind, size, aliases = []) => Object.freeze({
  sku,
  name,
  price,
  kind,
  size,
  unit: 'шт',
  group: 'Постіль',
  aliases
});

export const SOTA_PRODUCT_CATALOG = Object.freeze([
  product('MIVA-BED-150', 'Комплект постільної білизни — 1,5-спальний', 1650, 'bed_set', '150', [
    'півтораспальний', 'півтора спальне', '1,5-спальний', '1.5-спальний', 'полуторний'
  ]),
  product('MIVA-BED-200', 'Комплект постільної білизни — двоспальний', 1750, 'bed_set', '200', [
    'двоспальний', 'двохспальний', 'двоспальне'
  ]),
  product('MIVA-BED-EURO', 'Комплект постільної білизни — Євро', 1800, 'bed_set', 'euro', [
    'євро комплект', 'комплект євро', 'евро комплект'
  ]),
  product('MIVA-BED-EURO-2', 'Комплект постільної білизни — Євро двоспальний', 1850, 'bed_set', 'euro_2', [
    'євро двоспальний', 'євро двохспальний', 'евро двоспальний', 'євро-двоспальний'
  ]),
  product('MIVA-BED-FAMILY', 'Комплект постільної білизни — сімейний', 1950, 'bed_set', 'family', [
    'сімейний', 'семейний', 'сімейне'
  ]),
  product('MIVA-BED-CUSTOM', 'Комплект постільної білизни — індивідуальний розмір', 1, 'bed_set', 'custom', [
    'індивідуальний', 'індивідуальні розміри', 'нестандартний розмір', 'на замовлення'
  ]),

  product('MIVA-DUVET-145X220', 'Підковдра — 145×220 см', 800, 'duvet', '145x220'),
  product('MIVA-DUVET-175X220', 'Підковдра — 175×220 см', 900, 'duvet', '175x220'),
  product('MIVA-DUVET-200X220', 'Підковдра — 200×220 см', 1000, 'duvet', '200x220'),

  product('MIVA-PILLOWCASE-50X70', 'Наволочки — 50×70 см', 350, 'pillowcase', '50x70'),
  product('MIVA-PILLOWCASE-70X70', 'Наволочки — 70×70 см', 400, 'pillowcase', '70x70'),
  product('MIVA-PILLOWCASE-SINGLE-50X70', 'Наволочка (1 шт) — 50×70 см', 175, 'pillowcase_single', '50x70'),

  product('MIVA-SHEET-FITTED-80X200X20', 'Простирадло на резинці — 80×200×20 см', 250, 'fitted_sheet', '80x200x20'),
  product('MIVA-SHEET-FITTED-120X200X20', 'Простирадло на резинці — 120×200×20 см', 250, 'fitted_sheet', '120x200x20'),
  product('MIVA-SHEET-FITTED-140X200X20', 'Простирадло на резинці — 140×200×20 см', 250, 'fitted_sheet', '140x200x20'),
  product('MIVA-SHEET-FITTED-160X200X20', 'Простирадло на резинці — 160×200×20 см', 250, 'fitted_sheet', '160x200x20'),
  product('MIVA-SHEET-FITTED-160X200X30', 'Простирадло на резинці — 160×200×30 см', 450, 'fitted_sheet', '160x200x30'),
  product('MIVA-SHEET-FITTED-165X200X25', 'Простирадло на резинці — 165×200×25 см', 450, 'fitted_sheet', '165x200x25'),
  product('MIVA-SHEET-FITTED-180X200X20', 'Простирадло на резинці — 180×200×20 см', 450, 'fitted_sheet', '180x200x20'),
  product('MIVA-SHEET-FITTED-180X200X30', 'Простирадло на резинці — 180×200×30 см', 450, 'fitted_sheet', '180x200x30'),
  product('MIVA-SHEET-FITTED-200X200X20', 'Простирадло на резинці — 200×200×20 см', 450, 'fitted_sheet', '200x200x20'),
  product(
    'MIVA-SHEET-FITTED-CUSTOM',
    'Простирадло на резинці — індивідуальний розмір до 220×240×30 см',
    450,
    'fitted_sheet',
    'custom',
    ['резинка індивідуальний', 'простирадло на резинці на замовлення']
  ),

  product('MIVA-SHEET-FLAT-145X220', 'Простирадло — 145×220 см', 600, 'flat_sheet', '145x220'),
  product('MIVA-SHEET-FLAT-200X220', 'Простирадло — 200×220 см', 700, 'flat_sheet', '200x220'),
  product('MIVA-SHEET-FLAT-220X240', 'Простирадло — 220×240 см', 750, 'flat_sheet', '220x240')
]);

// Price tiers are catalog articles, not dimensions. Keep legacy SKUs for
// already signed fiscal plans; never use an arbitrary residual as a price.
export const BASE_FISCAL_CATALOG = 'base_v1';
// The old CUSTOM placeholder has no agreed price. Only a single quoted
// bundle, explicitly shown to the operator, can use the order's full amount.
export const INDIVIDUAL_SET = Object.freeze({
  sku: 'MIVA-BED-INDIVIDUAL', name: 'Комплект постільної білизни — індивідуальний розмір',
  unit: 'шт', group: 'Постіль'
});

export function quotedIndividualSet(summary, totalAmount) {
  if (typeof summary !== 'string' || summary.length > 1200) return null;
  const text = normalize(summary);
  const header = /^(?:1\s*(?:шт\.?\s*)?)?комплект(?: постільної білизни)?[ ,:-]+(?:індивідуальний|нестандартний) розмір(?=$|[\s,;:.-])/u;
  if (!header.test(text)) return null;
  const total = exactKopecks(totalAmount);
  if (!total || total <= 100 || total > 999999999) return null;
  const body = text.replace(header, '').replace(/^[\s,;:.-]+/u, '');
  const quote = body.match(/(?:^|[\s,;.])(?:загальна вартість|загальна сума|вартість комплекту|разом)\s*[:=-]?\s*([\d ]+(?:[.,]\d{1,2})?)\s*(?:грн|₴)\.?$/u);
  if (quote && exactKopecks(quote[1]) !== total) return null;
  // Only bedding components and sizes. Never treat a free-form extra,
  // another set, a separate price or a leftover balance as part of the set.
  const parts = body.slice(0, quote?.index ?? body.length).replace(/[ ,;.]+$/u, '');
  const component = /^(підковдра|додаткова підковдра|простирадло(?: на (?:резинці|гумці))?|наволочки|додаткова наволочка|додаткові наволочки)\s*[:,–-]?\s*(.*)$/u;
  const seen = new Set();
  for (const line of parts ? parts.split(/\s*;\s*/u) : []) {
    const match = line.match(component);
    if (!match) return null;
    const [, label, details] = match;
    const key = label.replace(/^простирадло.*/u, 'простирадло').replace(/^додатков[аі] наволочк[аи]$/u, 'extra-pillow');
    if (seen.has(key)) return null;
    seen.add(key);
    const count = details.match(/^(?:\(([1-9])\s*шт\.?\)|([1-9])\s*шт\.?)[ ,]+|[ ,]+(?:\(([1-9])\s*шт\.?\)|([1-9])\s*шт\.?)$/u);
    const quantity = count?.slice(1).find(Boolean);
    if (quantity && quantity !== (label.endsWith('наволочки') ? '2' : '1')) return null;
    const size = count ? details.replace(count[0], '') : details;
    if (!/^\d{2,3}\s*x\s*\d{2,3}(?:\s*x\s*\d{1,2})?(?:\s*см)?$/u.test(size)) return null;
  }
  return fiscalLine(INDIVIDUAL_SET, 1, total / 100);
}
const FITTED_TARIFFS = Object.freeze([250, 450].map(price =>
  product(`MIVA-SHEET-FITTED-TIER-${price}`, 'Простирадло на резинці', price, 'fitted_sheet_tariff', 'standard')));
const CATALOG_BY_SKU = new Map([...SOTA_PRODUCT_CATALOG, ...FITTED_TARIFFS].map(item => [item.sku, item]));

function normalize(value) {
  return cleanText(value, 2000)
    .toLocaleLowerCase('uk-UA')
    .replace(/[хx×*]/gu, 'x')
    .replace(/(\d)\s*[/\\]\s*(\d)/gu, '$1x$2')
    .replace(/[–—−]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

function fiscalLine(item, quantity = 1, unitPrice = item.price) {
  const safeQuantity = Number.isInteger(quantity) && quantity > 0 ? quantity : 1;
  const safeUnitPrice = Math.round(Number(unitPrice) * 100) / 100;
  return {
    sku: item.sku,
    name: item.name,
    quantity: safeQuantity,
    unit: item.unit,
    unitPrice: safeUnitPrice,
    totalAmount: Math.round(safeQuantity * safeUnitPrice * 100) / 100,
    group: item.group
  };
}

function findBy(kind, size) {
  return SOTA_PRODUCT_CATALOG.find((item) => item.kind === kind && item.size === size) || null;
}

function containsSize(text, size) {
  const parts = size.split('x');
  return new RegExp(`(?:^|\\D)${parts.map((part) => `${Number(part)}`).join('\\s*x\\s*')}(?:\\D|$)`, 'u').test(text);
}

function explicitQuantity(text, nounPattern) {
  const after = text.match(new RegExp(`${nounPattern}.{0,30}?(\\d+)\\s*(?:шт|од)(?:\\D|$)`, 'iu'));
  const before = text.match(new RegExp(`(?:^|\\D)(\\d+)\\s*(?:шт|од).{0,20}?${nounPattern}`, 'iu'));
  const quantity = Number(after?.[1] || before?.[1] || 1);
  return Number.isInteger(quantity) && quantity > 0 && quantity <= 99 ? quantity : 1;
}

// Included pillowcases are not additional sets. Never infer the count from
// the total, or pick one of two conflicting counts from screenshots.
function bedSetQuantity(text) {
  const counts = [];
  const labels = /(?:^|[\s,;])кількість\s*[:=]?\s*([1-9]\d?)(?=\s|[,;.]|$)/gu;
  for (const m of text.matchAll(labels)) counts.push(Number(m[1]));
  if ((text.match(/кількість/gu) ?? []).length !== counts.length ||
      /кількість\s*[:=]?\s*\d+\s*(?:або|[-/]|[.,]\d|x\s*\d)/u.test(text)) return null;
  const head = text.split(/наволоч|простирад|підковдр/u, 1)[0];
  for (const m of head.matchAll(ADD_ON_QUANTITY)) counts.push(Number(m[1]));
  for (const m of text.matchAll(/(?:^|[\s,;])(\d+)\s*комплект(?:и|ів)?(?=[\s,;.]|$)/gu)) counts.push(Number(m[1]));
  if (new Set(counts).size > 1 || counts.some(q => q < 1 || q > 99)) return null;
  return counts[0] ?? 1;
}

function findBedSet(text, totalAmount, hasAdditionalItem) {
  const sets = SOTA_PRODUCT_CATALOG.filter((item) => item.kind === 'bed_set');
  const ordered = [
    'MIVA-BED-FAMILY',
    'MIVA-BED-EURO-2',
    'MIVA-BED-150',
    'MIVA-BED-200',
    'MIVA-BED-EURO',
    'MIVA-BED-CUSTOM'
  ];
  for (const sku of ordered) {
    const item = CATALOG_BY_SKU.get(sku);
    if (item.aliases.some((alias) => text.includes(normalize(alias)))) return item;
  }
  // Telegram may put the standard size in its own clause, before the included pillowcases.
  if (/(?:^|[,;:\-])\s*(?:розмір\s*[:\-]?\s*)?(?:євро|евро)(?=\s*(?:[,;]|-?\s*\d+\s*(?:шт|од)(?:[.;,\s]|$)|$))/u.test(text)) {
    return CATALOG_BY_SKU.get('MIVA-BED-EURO');
  }

  if (/2\s*x\s*145\s*x\s*220/u.test(text) && containsSize(text, '220x240')) {
    return CATALOG_BY_SKU.get('MIVA-BED-FAMILY');
  }
  if (containsSize(text, '200x220') && containsSize(text, '220x240')) {
    return CATALOG_BY_SKU.get('MIVA-BED-EURO-2');
  }
  if (containsSize(text, '175x220')) return CATALOG_BY_SKU.get('MIVA-BED-200');
  if (containsSize(text, '145x220') && containsSize(text, '145x215')) {
    return CATALOG_BY_SKU.get('MIVA-BED-150');
  }

  const total = Math.round(Number(totalAmount) * 100) / 100;
  if (!hasAdditionalItem && Number.isFinite(total)) {
    const exactPrice = sets.find((item) => item.sku !== 'MIVA-BED-CUSTOM' && item.price === total);
    if (exactPrice) return exactPrice;
  }
  return null;
}

function findSizedProduct(text, kind) {
  const candidates = SOTA_PRODUCT_CATALOG
    .filter((item) => item.kind === kind && item.size !== 'custom')
    .sort((a, b) => b.size.length - a.size.length);
  return candidates.find((item) => containsSize(text, item.size)) || null;
}

function recognizedKinds(text) {
  return {
    bedSet: /комплект|однотон/u.test(text),
    fittedSheet: /резин|гумц/u.test(text),
    duvet: /підковдр|пододеяльник/u.test(text),
    pillowcase: /наволоч/u.test(text),
    flatSheet: /простирад/u.test(text) && !/резин|гумц/u.test(text)
  };
}

// Standard pillowcases described with the set are part of its price. Only an
// explicit add-on gets a separate fiscal line; never infer its price from a
// leftover amount or use the base set's pillowcase size for the add-on.
const ADD_ON_MARKER = /(?:^|[\s;,.])додатков(?:а|ої|у|е|ий|і|их|о)(?=\s)|(?:^|[\s;,.])(?:плюс|окремо)(?=\s+(?:наволоч|підковдр|простирад))|\s*\+\s*(?=наволоч|підковдр|простирад)/gu;
const ADD_ON_QUANTITY = /(?:^|[^\d.-])(\d+)\s*(?:шт|од)(?=[\s.,;)]|$)/gu;
const UNCERTAIN_QUANTITY = /[-\d][.,]\d+\s*(?:шт|од)|(?:^|[\s(])[-−]\d+\s*(?:шт|од)|\d+\s*(?:або|[-–])\s*\d+\s*(?:шт|од)|(?:^|[\s(])(?:0|[1-9]\d{2,})\s*(?:шт|од)/u;

function fittedTariffOptions(part) {
  const kinds = recognizedKinds(part);
  if (!kinds.fittedSheet || kinds.bedSet || kinds.duvet || kinds.pillowcase || kinds.flatSheet) return null;
  const counts = [...part.matchAll(ADD_ON_QUANTITY)].map(m => Number(m[1]));
  if (UNCERTAIN_QUANTITY.test(part) ||
      counts.length > 1 || counts.some(q => q < 1 || q > 99)) return { issue: 'quantity' };
  const prices = [...part.matchAll(/(?:ціна|доплата|по)\s*[:=+\-]?\s*(\d+(?:[.,]\d{1,2})?)\s*(?:грн|₴)/gu)]
    .map(m => exactKopecks(m[1].replace(',', '.')));
  const tiers = prices.length ? FITTED_TARIFFS.filter(t => prices.every(p => p === t.price * 100)) : FITTED_TARIFFS;
  return tiers.length ? { lines: tiers.map(item => fiscalLine(item, counts[0] ?? 1)) } : { issue: 'price' };
}

function resolveTariffLines(fixed, groups, totalAmount) {
  const total = exactKopecks(totalAmount);
  const fixedTotal = fixed.reduce((sum, item) => sum + exactKopecks(item.totalAmount), 0);
  if (total === null || total <= 0 || !Number.isSafeInteger(fixedTotal) || fixed.length + groups.length > 10) return null;
  let solution = null;
  let ambiguous = false;
  function visit(index, rest, lines) {
    if (ambiguous || rest < 0) return;
    if (index === groups.length) {
      if (rest === 0) {
        if (solution) ambiguous = true;
        else solution = [...fixed, ...lines];
      }
      return;
    }
    for (const option of groups[index]) visit(index + 1, rest - exactKopecks(option.totalAmount), [...lines, option]);
  }
  visit(0, total - fixedTotal, []);
  return ambiguous ? null : solution;
}

function findExplicitAddOn(part) {
  const kinds = recognizedKinds(part);
  const type = ['fittedSheet', 'duvet', 'pillowcase', 'flatSheet'].filter(kind => kinds[kind]);
  // A separator in a product name may not quietly turn another set or an
  // unknown product into one of the known additional articles.
  if (type.length !== 1 || kinds.bedSet || /\d[.,]\d+\s*(?:шт|од)/u.test(part)) return null;
  const counts = [...part.matchAll(ADD_ON_QUANTITY)].map(m => Number(m[1]));
  if (counts.length > 1 || counts.some(q => q < 1 || q > 99)) return null;
  let quantity = counts[0] ?? 1;
  let item;
  if (kinds.pillowcase) {
    if (!counts.length && /наволочки|наволочок/u.test(part)) return null;
    item = findSizedProduct(part, 'pillowcase_single');
    if (!item && quantity === 2) {
      // The catalog has a 70×70 pair, but does not yet have a verified
      // individually priced 70×70 article. Never invent that unit price.
      item = findSizedProduct(part, 'pillowcase');
      quantity = 1;
    }
  } else {
    const kind = kinds.fittedSheet ? 'fitted_sheet' : kinds.duvet ? 'duvet' : 'flat_sheet';
    item = findSizedProduct(part, kind);
  }
  if (!item) return null;
  const sizes = [...part.matchAll(/\d+\s*x\s*\d+(?:\s*x\s*\d+)?/gu)]
    .map(m => m[0].replace(/\s/gu, ''));
  if (sizes.length !== 1 || sizes[0] !== item.size) return null;
  return fiscalLine(item, quantity);
}

export function getCatalogProduct(sku) {
  return CATALOG_BY_SKU.get(cleanText(sku, 80)) || null;
}

export function matchOrderSummaryToCatalog(itemsSummary, totalAmount, { mode } = {}) {
  const useBaseGoods = mode === BASE_FISCAL_CATALOG;
  const source = cleanText(itemsSummary, 1200);
  const text = normalize(source);
  const [unmarkedBase, ...explicitExtras] = text.split(ADD_ON_MARKER);
  // A separately listed fitted sheet is a priced add-on to a named bedding set.
  // Keep the included pillowcase count and its dimensions out of that line.
  const [first, ...fittedExtras] = unmarkedBase.split(/;\s*(?=простирадло\s+на\s+(?:резинці|гумці)(?=[\s,.-]|$))/u);
  const separateFittedSheets = fittedExtras.length > 0 && recognizedKinds(first).bedSet;
  const baseText = separateFittedSheets ? first : unmarkedBase;
  const extras = separateFittedSheets ? [...fittedExtras, ...explicitExtras] : explicitExtras;
  const kinds = recognizedKinds(baseText);
  // The explicit product phrase belongs to the add-on only when it follows
  // a named base item (e.g. a fitted sheet sold on its own still works).
  const hasBase = Object.values(kinds).some(Boolean);
  const base = hasBase ? baseText : text;
  const baseKinds = hasBase ? kinds : recognizedKinds(text);
  const tariffGroups = [];
  let tariffIssue = useBaseGoods && UNCERTAIN_QUANTITY.test(text) ? 'quantity' : null;
  const extraLines = hasBase ? extras.flatMap(part => {
    const tariff = useBaseGoods && fittedTariffOptions(part);
    if (!tariff) return [findExplicitAddOn(part)];
    if (tariff.issue) tariffIssue ??= tariff.issue;
    else tariffGroups.push(tariff.lines);
    return [];
  }) : [];
  const unresolvedExtra = extraLines.some(line => !line);
  const matches = [];
  const warnings = [];

  let fittedSheet = null;
  if (baseKinds.fittedSheet) {
    if (useBaseGoods) {
      const sheetPart = baseKinds.bedSet ? base.match(/простирадло\s+на\s+(?:резинці|гумці)[^;]*/u)?.[0] : base;
      const tariff = sheetPart && fittedTariffOptions(sheetPart);
      if (!tariff || tariff.issue) tariffIssue ??= tariff?.issue ?? 'product';
      else tariffGroups.unshift(tariff.lines);
    } else {
      fittedSheet = findSizedProduct(base, 'fitted_sheet') || CATALOG_BY_SKU.get('MIVA-SHEET-FITTED-CUSTOM');
    }
  }

  if (baseKinds.bedSet) {
    const bedSet = findBedSet(base, totalAmount, useBaseGoods || baseKinds.fittedSheet || extras.length > 0);
    const quantity = useBaseGoods ? bedSetQuantity(base) : explicitQuantity(base, 'комплект');
    if (quantity === null) tariffIssue ??= 'quantity';
    else if (bedSet) matches.push(fiscalLine(bedSet, quantity));
  }

  if (fittedSheet) {
    matches.push(fiscalLine(fittedSheet, explicitQuantity(base, '(?:резин|гумц|простирад)')));
  }

  if (!baseKinds.bedSet && !baseKinds.fittedSheet) {
    if (baseKinds.duvet) {
      const item = findSizedProduct(base, 'duvet');
      if (item) matches.push(fiscalLine(item, explicitQuantity(base, '(?:підковдр|пододеяльник)')));
    } else if (baseKinds.pillowcase) {
      const single = /наволочка(?=[\s\-(),.;]|$)/u.test(base);
      const item = findSizedProduct(base, single ? 'pillowcase_single' : 'pillowcase');
      if (item) matches.push(fiscalLine(item, 1));
    } else if (baseKinds.flatSheet) {
      const item = findSizedProduct(base, 'flat_sheet');
      if (item) matches.push(fiscalLine(item, explicitQuantity(base, 'простирад')));
    }
  }

  const total = Math.round(Number(totalAmount) * 100) / 100;
  if (useBaseGoods) {
    const fixed = [...matches, ...extraLines.filter(Boolean)];
    const unrecognized = unresolvedExtra || (baseKinds.bedSet && !matches.some(i => i.sku.startsWith('MIVA-BED-'))) ||
      fixed.some(i => CATALOG_BY_SKU.get(i.sku)?.size === 'custom') || (!fixed.length && !tariffGroups.length && !tariffIssue);
    const items = !unrecognized && !tariffIssue ? resolveTariffLines(fixed, tariffGroups, totalAmount) : null;
    return { catalogVersion: BASE_FISCAL_CATALOG, status: items ? 'matched' : 'needs_review', items: items ?? [],
      issue: items ? null : tariffIssue ?? (unrecognized ? 'product' : 'price'), warnings: [] };
  }
  if (!matches.length || (baseKinds.bedSet && !matches.some(item => item.sku.startsWith('MIVA-BED-')))) {
    const fallback = CATALOG_BY_SKU.get('MIVA-BED-CUSTOM');
    warnings.push('Товар не вдалося однозначно зіставити з каталогом СОТА — потрібна перевірка менеджера.');
    return {
      catalogVersion: PRODUCT_CATALOG_VERSION,
      status: 'needs_review',
      items: [fiscalLine({
        ...fallback,
        name: source || fallback.name
      }, 1, total)],
      warnings
    };
  }

  matches.push(...extraLines.filter(Boolean));
  if (unresolvedExtra) warnings.push('Додатковий товар не вдалося однозначно зіставити з каталогом — потрібна перевірка менеджера.');
  let items = matches;
  let itemsTotal = Math.round(items.reduce((sum, item) => sum + item.totalAmount, 0) * 100) / 100;
  const customIndex = items.findIndex((item) =>
    item.sku === 'MIVA-BED-CUSTOM' || item.sku === 'MIVA-SHEET-FITTED-CUSTOM'
  );
  if (Number.isFinite(total) && total > 0 && itemsTotal !== total && customIndex >= 0) {
    const otherTotal = itemsTotal - items[customIndex].totalAmount;
    const customTotal = Math.round((total - otherTotal) * 100) / 100;
    if (customTotal > 0) {
      items = items.map((item, index) => index === customIndex
        ? { ...item, unitPrice: customTotal, totalAmount: customTotal }
        : item);
      itemsTotal = Math.round(items.reduce((sum, item) => sum + item.totalAmount, 0) * 100) / 100;
    }
  }

  const reconciled = Number.isFinite(total) && total > 0 && Math.abs(itemsTotal - total) <= 0.01;
  if (!reconciled) {
    warnings.push(
      `Сума розпізнаних товарів ${itemsTotal.toFixed(2)} грн не збігається із сумою замовлення ${total.toFixed(2)} грн.`
    );
  }

  return {
    catalogVersion: PRODUCT_CATALOG_VERSION,
    status: reconciled && !unresolvedExtra ? 'matched' : 'needs_review',
    items,
    warnings
  };
}
