import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeStore } from './fixtures/fake-ops-store.js';
import { setCostGuide, unitRate } from '../netlify/lib/set-costs.js';
import { periodLedger } from '../netlify/lib/hub-ledger.js';
import { makeReport } from '../netlify/lib/ops-report.js';
import { getCatalogProduct } from '../netlify/lib/product-catalog.js';

const day='2026-12-20';
const skus=['150','200','EURO','EURO-2','FAMILY'].map(code=>'MIVA-BED-'+code);
test('standard sets: agreed costs, not unrounded linear metres or sale prices',()=>{
  const guide=setCostGuide(null,day);
  assert.equal(guide.metrePrice,7300);
  assert.deepEqual(guide.included.components.map(c=>c.amount),[10000,4000,8000,4000,6000,9000,8000,5000]);
  assert.equal(guide.included.listed,54000);
  assert.equal(guide.included.difference,1000);
  assert.equal(guide.included.nonFabric,55000);
  assert.deepEqual(guide.items.map(i=>i.metres),[6.1,7.3,7.8,8.1,10]);
  assert.deepEqual(skus.map(sku=>getCatalogProduct(sku).price),[1650,1750,1800,1850,1950]);
  assert.deepEqual(skus.map(sku=>unitRate({},sku,day)),[450,535,570,595,730].map(uah=>({fabric:100*uah,sewing:55000})));
  assert.equal(unitRate({},'MIVA-BED-CUSTOM',day),null);
  assert.equal(unitRate({},skus[0],'2026-12-19'),null);
});
test('date-specific overrides retain old costs and allow future changes',()=>{
  const old={fabric:10000,sewing:20000},next={fabric:80000,sewing:50000};
  const rates={[skus[0]]:{'2026-12-01':old,'2026-12-21':next}};
  assert.deepEqual(unitRate(rates,skus[0],'2026-12-19'),old);
  assert.equal(unitRate(rates,skus[0],day).fabric,45000);
  assert.deepEqual(unitRate(rates,skus[0],'2026-12-21'),next);
  rates[skus[0]][day]=next;
  assert.deepEqual(unitRate(rates,skus[0],day),next);
});
test('Hub and Telegram use the same set costs on order date, once per unit',async()=>{
  const store=fakeStore(), stamp=day+'T12:00:00Z',expenses={ads:0,packaging:0,extra:0};
  const lines=skus.map(sku=>({sku,quantity:2,unitPrice:getCatalogProduct(sku).price}));
  const order={id:'synthetic',createdAt:'2026-12-19T22:15:00Z',ops:{receivedAt:stamp},lines,totalAmount:18000};
  await store.setJSON('ops/events/'+day,{entries:{synthetic:order}});
  await store.setJSON('ops/expenses/'+day,expenses);
  await store.setJSON('ops/problems',{start:day,lastCheck:stamp});
  const hub=await periodLedger(store,day,1,Date.parse(stamp));
  assert.equal(hub.fabric,576000);
  assert.equal(hub.sewing,550000);
  assert.equal(hub.profit,674000);
  assert.match(makeReport([order],day,{},expenses),/Собівартість: 11260\.00 грн\nРезультат за внесеними витратами: 6740\.00 грн/);
});

test('one standard set includes packaging once; advertising is extra',async()=>{
  const store=fakeStore(),stamp=day+'T10:00:00Z',expenses={ads:30000,packaging:0,extra:0};
  const order={id:'example',createdAt:stamp,totalAmount:1650,ops:{receivedAt:stamp},
    lines:[{sku:skus[0],quantity:1,unitPrice:1650}]};
  await store.setJSON('ops/events/'+day,{entries:{example:order}});
  await store.setJSON('ops/expenses/'+day,expenses);
  await store.setJSON('ops/problems',{start:day,lastCheck:stamp});
  const hub=await periodLedger(store,day,1,Date.parse(stamp));
  assert.equal(hub.products[0].cost,100000);
  assert.equal(hub.profit,35000);
  assert.match(makeReport([order],day,{},expenses),/Собівартість: 1000\.00 грн\nРезультат за внесеними витратами: 350\.00 грн/);
});
