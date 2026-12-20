// Private reporting only: catalog prices and fiscal items are never derived from costs.
// Approved amounts in kopecks, not unrounded metre price × consumption.
const from = '2026-12-20';
const sewing = 55000;
const sets = new Map([
  ['MIVA-BED-150',    { name:'Півтораспальний', metres:6.1, fabric:45000 }],
  ['MIVA-BED-200',    { name:'Двоспальний', metres:7.3, fabric:53500 }],
  ['MIVA-BED-EURO',   { name:'Євро', metres:7.8, fabric:57000 }],
  ['MIVA-BED-EURO-2', { name:'Євро двоспальний', metres:8.1, fabric:59500 }],
  ['MIVA-BED-FAMILY', { name:'Сімейний', metres:10, fabric:73000 }]
]);

export function unitRate(rates, sku, day) {
  const history = rates?.[sku] || {};
  const date = Object.keys(history).filter(d => d <= day).sort().at(-1);
  const set = sets.get(sku);
  // A dated /cost takes precedence from the same day. Preserve earlier history.
  if (set && day >= from && (!date || date < from)) return { fabric:set.fabric, sewing };
  const rate = history[date];
  return [rate?.fabric, rate?.sewing].every(v => Number.isSafeInteger(v) && v >= 0) ? rate : null;
}

export function setCostGuide(rates, day) {
  if (day < from) return null;
  const items = [];
  for (const [sku,{name,metres}] of sets) {
    const rate = unitRate(rates,sku,day);
    if (rate) items.push({name, metres, fabric:rate.fabric, sewing:rate.sewing});
  }
  return { metrePrice:7300, items };
}
