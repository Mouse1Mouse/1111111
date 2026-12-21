import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNovaPoshtaWarehouse } from '../netlify/lib/nova-poshta.js';

const options = { apiKey: 'offline', retryBaseDelayMs: 0, matchRecipientBranch: true };
const city = { Ref: 'city', DeliveryCity: 'ref1', MainDescription: 'Київ', Present: 'м. Київ, Київська обл.' };
const village = { Ref: 'village', DeliveryCity: 'ref2', MainDescription: 'Київ', Present: 'с. Київ, Миколаївська обл.' };
const branch = { Ref: '320-ref', Number: '320', SettlementRef: 'city', WarehouseStatus: 'Working' };

function setup(t, settlements, lookup) {
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { modelName, calledMethod, methodProperties: props } = JSON.parse(init.body);
    assert.equal(modelName, 'AddressGeneral');
    if (calledMethod === 'searchSettlements') return Response.json({ success: true, data: [{ Addresses: settlements }] });
    assert.equal(calledMethod, 'getWarehouses');
    return Response.json({ success: true, data: lookup(props) });
  });
}

test('recipient number distinguishes Kyiv from the village even when the village comes first', async t => {
  const calls = [];
  setup(t, [village, city], props => {
    calls.push([props.SettlementRef, props.WarehouseId]);
    return props.SettlementRef === 'city' ? [branch] : [];
  });
  assert.deepEqual(await resolveNovaPoshtaWarehouse('Киев', 'Відділення №320', options), branch);
  assert.deepEqual(calls, [['village','320'], ['city','320']]);
});

for (const [label, other] of [
  ['duplicate', [{ ...branch, SettlementRef: 'village' }]],
  ['mismatched reference', [branch]],
  ['missing data', null],
  ['failed lookup', new Error('offline')]
]) {
  test('recipient still has to choose: ' + label, async t => {
    setup(t, [city, village], props => {
      if (props.SettlementRef === 'city') return [branch];
      if (other instanceof Error) throw other;
      return other;
    });
    await assert.rejects(resolveNovaPoshtaWarehouse('Київ', '№320', options),
      e => e.message === 'nova_poshta_city_ambiguous' && e.settlements.length === 2);
  });
}

test('a city branch cannot override an explicit village, region or selected Ref', async t => {
  setup(t, [city, village], p => p.SettlementRef === 'city' ? [branch] : []);
  for (const name of ['с. Київ', 'Київ, Миколаївська область']) {
    await assert.rejects(resolveNovaPoshtaWarehouse(name, '320', options), /city_ambiguous/);
  }
  await assert.rejects(resolveNovaPoshtaWarehouse('Київ', '320', { ...options, settlementRef: 'village' }), /warehouse_not_found/);
});

test('wrong number is not replaced by a similar branch', async t => {
  setup(t, [city], () => [branch]);
  await assert.rejects(resolveNovaPoshtaWarehouse('Київ', '№32', options), /warehouse_not_found/);
});

test('a truncated list cannot prove that the branch uniquely identifies the city', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    success: true, data: [{ TotalCount: 3, Addresses: [city, village] }]
  }));
  await assert.rejects(resolveNovaPoshtaWarehouse('Київ', '320', options), /city_ambiguous/);
  assert.equal(request.mock.callCount(), 1);
});

test('Одесса normalizes to Одеса, not Нова Одеса', async t => {
  setup(t, [{ ...city, MainDescription: 'Одеса', Present: 'м. Одеса' },
    { ...village, MainDescription: 'Нова Одеса', Present: 'м. Нова Одеса' }], () => [branch]);
  assert.deepEqual(await resolveNovaPoshtaWarehouse('Одесса', '320', options), branch);
});

test('Кам’янське: normalize apostrophes in both the directory request and exact match', async t => {
  const place = { ...city, MainDescription: 'Камʼянське', Present: "м. Кам'янське, Дніпропетровська обл." };
  const office = { ...branch, Number: '5' };
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { calledMethod, methodProperties: props } = JSON.parse(init.body);
    if (calledMethod === 'searchSettlements') {
      assert.equal(props.CityName, "Кам'янське");
      return Response.json({ success: true, data: [{ Addresses: [place] }] });
    }
    assert.equal(calledMethod, 'getWarehouses');
    assert.equal(props.SettlementRef, 'city');
    assert.equal(props.WarehouseId, '5');
    return Response.json({ success: true, data: [office] });
  });
  for (const mark of ["'", '’', '‘', 'ʼ', 'ʻ', '`', '´', '＇']) {
    assert.deepEqual(await resolveNovaPoshtaWarehouse(
      'м. Кам' + mark + 'янське, Дніпропетровська обл.', 'Відділення №5', options), office);
  }
});

test('Кам’янське: same-name settlements still require a choice before using branch 5', async t => {
  const places = [
    { ...village, MainDescription: "Кам'янське", Present: "с. Кам'янське, Одеська обл." },
    { ...city, MainDescription: 'Кам’янське', Present: "м. Кам'янське, Дніпропетровська обл." }
  ];
  setup(t, places, p => [{ ...branch, Number: '5', SettlementRef: p.SettlementRef }]);
  await assert.rejects(resolveNovaPoshtaWarehouse('Кам’янське', '№5', options),
    e => e.message === 'nova_poshta_city_ambiguous' && e.settlements.length === 2);
  const selected = await resolveNovaPoshtaWarehouse('Кам’янське', '№5', { ...options, settlementRef: 'city' });
  assert.equal(selected.SettlementRef, 'city');
  assert.equal(selected.Number, '5');
});
