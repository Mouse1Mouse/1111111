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

test('the primary directory retains the existing CityRef, SettlementRef and CityName warehouse lookup', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.novaposhta.ua');
    const body = JSON.parse(init.body);
    if (body.calledMethod === 'searchSettlements') return result([{ Addresses: [{ Ref: 'settlement-ref', DeliveryCity: 'delivery-city-ref', MainDescription: 'Липове', Present: 'с. Липове' }] }]);
    assert.equal(body.calledMethod, 'getWarehouses');
    assert.equal(body.methodProperties.CityRef, 'delivery-city-ref');
    assert.equal(body.methodProperties.SettlementRef, 'settlement-ref');
    assert.equal(body.methodProperties.CityName, 'Липове');
    return result([warehouse]);
  };
  try {
    assert.equal((await listNovaPoshtaWarehouses('Липове', options))[0].Ref, warehouse.Ref);
    assert.equal((await resolveNovaPoshtaWarehouse('Липове', 'Відділення №1', options)).Ref, warehouse.Ref);
  } finally { globalThis.fetch = original; }
});
