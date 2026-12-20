// Private reporting only: catalog prices and fiscal items are never derived from costs.
// Approved amounts in kopecks, not unrounded metre price × consumption.
const from = '2026-12-20';
// "sewing" is the existing storage/API key for the whole non-fabric portion.
// The breakdown is informational only, never a second set of deductions.
const nonFabric = 55000;
const components = [
  ['Пошиття',10000], ['Розкрій',4000], ['Пакування',8000], ['Менеджер',4000],
  ['Матеріали пакування',6000], ['Податок і Checkbox',9000],
  ['Комунальні та доставка',8000], ['Інші витрати',5000]
].map(([name,amount])=>({name,amount}));
const listed = components.reduce((sum,part)=>sum+part.amount,0);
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
  if (set && day >= from && (!date || date < from)) return { fabric:set.fabric, sewing:nonFabric };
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
  return { metrePrice:7300, items, included:{nonFabric,components,listed,difference:nonFabric-listed} };
}
