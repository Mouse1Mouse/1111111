import test from 'node:test';
import assert from 'node:assert/strict';
import { listNovaPoshtaWarehouses, resolveNovaPoshtaWarehouse } from '../netlify/lib/nova-poshta.js';

const options = { apiKey: 'synthetic-key', retryBaseDelayMs: 0, settlementRef: 'settlement-ref' };
const warehouse = { Ref: 'synthetic-warehouse', Number: '1', Description: 'Відділення №1', WarehouseStatus: 'Working' };
const result = (data) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

test('operator-selected getSettlements-only village looks up warehouses by SettlementRef without a fabricated CityRef or CityName', async () => {
  const original = globalThis.fetch;
  const lookups = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.novaposhta.ua');
    const body = JSON.parse(init.body);
    assert.equal(body.modelName, 'AddressGeneral');
    if (body.calledMethod === 'searchSettlements') return result([{ Addresses: [] }]);
    if (body.calledMethod === 'getSettlements') return result([{ Ref: 'settlement-ref', Description: 'Липове', SettlementTypeDescription: 'село' }]);
    assert.equal(body.calledMethod, 'getWarehouses');
    lookups.push(body.methodProperties);
    assert.equal(body.methodProperties.SettlementRef, 'settlement-ref');
    assert.equal(Object.hasOwn(body.methodProperties, 'CityRef'), false);
    assert.equal(Object.hasOwn(body.methodProperties, 'CityName'), false);
    return result([warehouse]);
  };
  try {
    assert.equal((await listNovaPoshtaWarehouses('Липове', options))[0].Ref, warehouse.Ref);
    assert.equal((await resolveNovaPoshtaWarehouse('Липове', 'Відділення №1', options)).Ref, warehouse.Ref);
    assert.equal(lookups.length, 2);
  } finally { globalThis.fetch = original; }
});

test('Vasylkiv No. 3 is found by a single locator even when the provider returns no rows for combined locators', async () => {
  const original = globalThis.fetch;
  const vasylkiv = { Ref: 'np-vasylkiv-3', Number: '3',
    Description: 'Відділення №3: мікрорайон Військове містечко, 11, буд. 5а', WarehouseStatus: 'Working' };
  const searches = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.novaposhta.ua');
    const body = JSON.parse(init.body);
    if (body.calledMethod === 'searchSettlements') return result([{ Addresses: [
      { Ref: 'vasylkiv-kyiv', DeliveryCity: 'delivery-city-ref', MainDescription: 'Васильків', Present: 'м. Васильків, Обухівський р-н, Київська обл.' },
      { Ref: 'vasylkiv-cherkasy', DeliveryCity: 'other-delivery-city', MainDescription: 'Васильків', Present: 'с. Васильків, Черкаська обл.' }
    ] }]);
    assert.equal(body.calledMethod, 'getWarehouses');
    searches.push(body.methodProperties);
    const { SettlementRef, CityRef, CityName } = body.methodProperties;
    return result(SettlementRef === 'vasylkiv-kyiv' && CityRef === undefined && CityName === undefined ? [vasylkiv] : []);
  };
  try {
    const chosen = { ...options, settlementRef: 'vasylkiv-kyiv' };
    assert.deepEqual(await listNovaPoshtaWarehouses('Васильків', chosen), [vasylkiv]);
    assert.deepEqual(await resolveNovaPoshtaWarehouse('Васильків', 'Відділення №3', chosen), vasylkiv);
    assert.equal(searches.length, 2);
    assert.equal(searches[1].WarehouseId, '3');
    await assert.rejects(resolveNovaPoshtaWarehouse('Васильків', 'Відділення №3', { ...options, settlementRef: '' }),
      /nova_poshta_city_ambiguous/);
    assert.equal(searches.length, 2);
  } finally { globalThis.fetch = original; }
});
