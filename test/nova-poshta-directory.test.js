import assert from 'node:assert/strict';
import test from 'node:test';
import { handler } from '../netlify/functions/nova-poshta-directory.js';

test('Nova Poshta directory rejects unsupported requests', async () => {
  const getResponse = await handler({ httpMethod: 'GET', headers: {}, body: '' });
  assert.equal(getResponse.statusCode, 405);

  const invalidResponse = await handler({
    httpMethod: 'POST',
    headers: {},
    body: JSON.stringify({ action: 'warehouses', cityName: '' })
  });
  assert.equal(invalidResponse.statusCode, 400);
});

test('Nova Poshta directory searches cities without exposing the API key', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.NOVA_POSHTA_API_KEY;
  process.env.NOVA_POSHTA_API_KEY = 'server-test-key';
  const upstreamRequests = [];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    upstreamRequests.push(request);
    return {
      ok: true,
      status: 200,
      json: async () => request.apiKey ? ({
        success: true,
        data: [{
          Addresses: [{
            DeliveryCity: '11111111-1111-1111-1111-111111111111',
            Present: 'м. Київ, Київська обл.',
            Extra: 'hidden'
          }]
        }]
      }) : ({ success: true, data: [] })
    };
  };

  try {
    const result = await handler({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({ action: 'cities', query: ' Київ ' })
    });
    const body = JSON.parse(result.body);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(body, {
      ok: true,
      data: [{ Ref: '11111111-1111-1111-1111-111111111111', Description: 'м. Київ, Київська обл.' }]
    });
    assert.equal(upstreamRequests[0].apiKey, 'server-test-key');
    assert.equal(upstreamRequests[0].modelName, 'AddressGeneral');
    assert.equal(upstreamRequests[0].calledMethod, 'searchSettlements');
    assert.equal(upstreamRequests[0].methodProperties.CityName, 'Київ');
    assert.ok(upstreamRequests.slice(1).every((request) => request.apiKey === ''));
    assert.equal(result.body.includes('server-test-key'), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.NOVA_POSHTA_API_KEY;
    else process.env.NOVA_POSHTA_API_KEY = originalKey;
  }
});

test('Nova Poshta directory loads warehouses for a selected city label', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.NOVA_POSHTA_API_KEY;
  process.env.NOVA_POSHTA_API_KEY = 'server-test-key';
  const upstreamRequests = [];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    upstreamRequests.push(request);
    return {
      ok: true,
      status: 200,
      json: async () => request.calledMethod === 'searchSettlements'
        ? {
            success: true,
            data: [{
              Addresses: [{
                DeliveryCity: '11111111-1111-1111-1111-111111111111',
                MainDescription: 'Київ',
                Present: 'м. Київ, Київська обл.'
              }]
            }]
          }
        : {
            success: true,
            data: [{
              Ref: '22222222-2222-2222-2222-222222222222',
              Description: 'Відділення №1: вул. Пирогівський шлях, 135'
            }]
          }
    };
  };

  try {
    const result = await handler({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({ action: 'warehouses', cityName: 'м. Київ, Київська обл.' })
    });
    const body = JSON.parse(result.body);
    assert.equal(result.statusCode, 200);
    assert.equal(body.data.length, 1);
    assert.equal(upstreamRequests.length, 2);
    assert.equal(upstreamRequests[0].calledMethod, 'searchSettlements');
    assert.equal(upstreamRequests[1].calledMethod, 'getWarehouses');
    assert.equal(Object.hasOwn(upstreamRequests[1].methodProperties, 'CityName'), false);
    assert.equal(Object.hasOwn(upstreamRequests[1].methodProperties, 'SettlementRef'), false);
    assert.equal(
      upstreamRequests[1].methodProperties.CityRef,
      '11111111-1111-1111-1111-111111111111'
    );
    assert.equal(result.body.includes('server-test-key'), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.NOVA_POSHTA_API_KEY;
    else process.env.NOVA_POSHTA_API_KEY = originalKey;
  }
});

test('uses the explicitly selected city ref for duplicate names and rejects an unknown ref', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.NOVA_POSHTA_API_KEY;
  process.env.NOVA_POSHTA_API_KEY = 'server-test-key';
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    return {
      ok: true, status: 200,
      json: async () => request.calledMethod === 'searchSettlements'
        ? { success: true, data: [{ Addresses: [
          { Ref: 'first-settlement', DeliveryCity: 'first-city', MainDescription: 'Березівка', Present: 'с. Березівка, Сарненський р-н' },
          { Ref: 'second-settlement', DeliveryCity: 'second-city', MainDescription: 'Березівка', Present: 'с. Березівка, Рівненський р-н' }
        ] }] }
        : { success: true, data: [{ Ref: 'branch', Description: 'Відділення №1' }] }
    };
  };
  try {
    const result = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({
      action: 'warehouses', cityName: 'с. Березівка, Рівненський р-н', cityRef: 'second-city'
    }) });
    assert.equal(result.statusCode, 200);
    assert.equal(Object.hasOwn(requests[1].methodProperties, 'CityRef'), false);
    assert.equal(requests[1].methodProperties.SettlementRef, 'second-settlement');

    const beforeInvalid = requests.length;
    const invalid = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({
      action: 'warehouses', cityName: 'с. Березівка, Рівненський р-н', cityRef: 'unknown-city'
    }) });
    assert.equal(invalid.statusCode, 502);
    assert.equal(JSON.parse(invalid.body).reason, 'nova_poshta_city_not_found');
    assert.equal(requests.length, beforeInvalid + 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.NOVA_POSHTA_API_KEY;
    else process.env.NOVA_POSHTA_API_KEY = originalKey;
  }
});

test('distinguishes settlement refs sharing one DeliveryCity and rejects ambiguous legacy refs', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.NOVA_POSHTA_API_KEY;
  process.env.NOVA_POSHTA_API_KEY = 'server-test-key';
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    return {
      ok: true, status: 200,
      json: async () => request.calledMethod === 'searchSettlements'
        ? { success: true, data: [{ Addresses: [
          { Ref: 'novi-tereshky-settlement', DeliveryCity: 'shared-city', MainDescription: 'Нові Терешки', Present: 'с. Нові Терешки, Полтавська обл.' },
          { Ref: 'tereshky-settlement', DeliveryCity: 'shared-city', MainDescription: 'Терешки', Present: 'с. Терешки, Полтавська обл.' }
        ] }] }
        : { success: true, data: [{ Ref: 'branch', Description: 'Відділення №1' }] }
    };
  };
  try {
    const cities = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({
      action: 'cities', query: 'Терешки'
    }) });
    assert.deepEqual(JSON.parse(cities.body).data.map((item) => item.Ref), [
      'novi-tereshky-settlement', 'tereshky-settlement'
    ]);
    const chosen = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({
      action: 'warehouses', cityName: 'с. Терешки, Полтавська обл.', cityRef: 'tereshky-settlement'
    }) });
    assert.equal(chosen.statusCode, 200);
    const warehouseRequest = requests.find((item) => item.calledMethod === 'getWarehouses');
    assert.equal(Object.hasOwn(warehouseRequest.methodProperties, 'CityRef'), false);
    assert.equal(warehouseRequest.methodProperties.SettlementRef, 'tereshky-settlement');
    assert.equal(Object.hasOwn(warehouseRequest.methodProperties, 'CityName'), false);

    const beforeLegacy = requests.length;
    const legacy = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({
      action: 'warehouses', cityName: 'с. Терешки, Полтавська обл.', cityRef: 'shared-city'
    }) });
    assert.equal(legacy.statusCode, 502);
    assert.equal(JSON.parse(legacy.body).reason, 'nova_poshta_city_ambiguous');
    assert.equal(requests.length, beforeLegacy + 1);
    assert.equal(requests.at(-1).calledMethod, 'searchSettlements');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.NOVA_POSHTA_API_KEY;
    else process.env.NOVA_POSHTA_API_KEY = originalKey;
  }
});

test('Nova Poshta directory resolves a high-numbered post locker exactly', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.NOVA_POSHTA_API_KEY;
  process.env.NOVA_POSHTA_API_KEY = 'server-test-key';
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    const data = request.calledMethod === 'searchSettlements'
      ? [{
          Addresses: [{
            DeliveryCity: 'kyiv-city-ref',
            MainDescription: 'Київ',
            Present: 'м. Київ, Київська обл.'
          }]
        }]
      : request.methodProperties.WarehouseId === '26693'
        ? [{
            Ref: 'locker-ref',
            Number: '26693',
            Description: 'Поштомат №26693: вул. Тестова, 1',
            WarehouseStatus: 'Working',
            DenyToSelect: '0'
          }]
        : [];
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, data, errors: [], warnings: [] })
    };
  };

  try {
    const result = await handler({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({
        action: 'warehouse',
        cityName: 'Київ',
        query: 'Поштомат 26693'
      })
    });
    const body = JSON.parse(result.body);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(body.data, [{
      Ref: 'locker-ref',
      Description: 'Поштомат №26693: вул. Тестова, 1'
    }]);
    assert.equal(result.body.includes('server-test-key'), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.NOVA_POSHTA_API_KEY;
    else process.env.NOVA_POSHTA_API_KEY = originalKey;
  }
});
