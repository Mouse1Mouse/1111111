import test from 'node:test';
import assert from 'node:assert/strict';
import { searchNovaPoshtaSettlements, resolveNovaPoshtaSettlement } from '../netlify/lib/nova-poshta.js';

const options = { apiKey: 'synthetic-key', retryBaseDelayMs: 0 };
const similar = { Ref: 'similar-ref', DeliveryCity: 'similar-city', MainDescription: 'Липовець', Present: 'м. Липовець, Вінницька обл.' };
const village = { Ref: 'village-ref', DeliveryCity: 'village-city', MainDescription: 'Липове', Present: 'с. Липове, Полтавська обл.' };
const sameName = { Ref: 'other-village-ref', DeliveryCity: 'village-city', MainDescription: 'Липове', Present: 'с. Липове, Сумська обл.' };
const searchResult = (addresses) => ({ ok: true, status: 200, json: async () => ({ success: true, data: [{ Addresses: addresses }] }) });
const getResult = (rows) => ({ ok: true, status: 200, json: async () => ({ success: true, data: rows }) });

// Every fetch below is synthetic: unexpected hosts or requests fail closed.
async function withFakeDirectory(handler, run) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.novaposhta.ua');
    const body = JSON.parse(init.body);
    assert.equal(body.modelName, 'AddressGeneral');
    assert.ok(['searchSettlements', 'getSettlements'].includes(body.calledMethod));
    requests.push(body);
    return handler(body, requests);
  };
  try { await run(requests); } finally { globalThis.fetch = original; }
}

test('a similar primary result does not hide an exact village in public search', async () => {
  await withFakeDirectory((body) => searchResult(body.apiKey ? [similar] : [village]), async (requests) => {
    const results = await searchNovaPoshtaSettlements('село Липове', options);
    assert.ok(results.some((item) => item.Ref === village.Ref));
    assert.ok(results.some((item) => item.Ref === similar.Ref));
    assert.equal(requests[0].calledMethod, 'searchSettlements');
    assert.equal(requests[1].calledMethod, 'searchSettlements');
    assert.equal(requests[1].apiKey, '');
  });
});

test('a similar primary result does not hide an exact village in getSettlements', async () => {
  await withFakeDirectory((body) => body.calledMethod === 'getSettlements'
    ? getResult([{ Ref: village.Ref, Description: 'Липове', SettlementTypeDescription: 'с.', AreaDescription: 'Полтавська' }])
    : searchResult(body.apiKey ? [similar] : []), async (requests) => {
    await assert.rejects(() => resolveNovaPoshtaSettlement('село Липове', options), (error) =>
      error.message === 'nova_poshta_city_ambiguous' &&
      error.settlements.length === 1 && error.settlements[0].Ref === village.Ref);
    assert.deepEqual(requests.map((request) => request.calledMethod), ['searchSettlements', 'searchSettlements', 'getSettlements']);
    requests.length = 0;
    const result = await resolveNovaPoshtaSettlement('село Липове', { ...options, settlementRef: village.Ref });
    assert.equal(result.Ref, village.Ref);
    assert.deepEqual(requests.map((request) => request.calledMethod), ['searchSettlements', 'searchSettlements', 'getSettlements']);
  });
});

test('fallback results are deduplicated by settlement Ref, not DeliveryCity', async () => {
  await withFakeDirectory((body) => searchResult(body.apiKey ? [similar] : [similar, village, sameName]), async () => {
    const results = await searchNovaPoshtaSettlements('Липове', options);
    assert.equal(results.filter((item) => item.Ref === similar.Ref).length, 1);
    assert.ok(results.some((item) => item.Ref === village.Ref));
    assert.ok(results.some((item) => item.Ref === sameName.Ref));
    await assert.rejects(() => resolveNovaPoshtaSettlement('Липове', options), (error) =>
      error.message === 'nova_poshta_city_ambiguous' &&
      error.settlements.length === 2 &&
      new Set(error.settlements.map((item) => item.Ref)).size === 2);
  });
});

test('a failed fallback keeps partial results and still requires operator confirmation', async () => {
  await withFakeDirectory((body) => body.apiKey ? searchResult([similar])
    : { ok: false, status: 500, json: async () => ({ success: false, data: [], errors: ['synthetic failure'] }) }, async () => {
    const results = await searchNovaPoshtaSettlements('Липове', options);
    assert.deepEqual(results.map((item) => item.Ref), [similar.Ref]);
    await assert.rejects(() => resolveNovaPoshtaSettlement('Липове', options), (error) =>
      error.message === 'nova_poshta_city_ambiguous' && error.settlements.length === 1 &&
      error.settlements[0].Ref === similar.Ref);
  });
});

test('a failed getSettlements lookup preserves partial results from both earlier searches', async () => {
  const alternate = { Ref: 'second-similar', DeliveryCity: 'second-city', MainDescription: 'Липовецьке', Present: 'с. Липовецьке, Львівська обл.' };
  await withFakeDirectory((body) => body.calledMethod === 'getSettlements'
    ? { ok: false, status: 500, json: async () => ({ success: false, data: [], errors: ['synthetic failure'] }) }
    : searchResult(body.apiKey ? [similar] : [alternate]), async () => {
    const results = await searchNovaPoshtaSettlements('Липове', options);
    assert.deepEqual(new Set(results.map((item) => item.Ref)), new Set([similar.Ref, alternate.Ref]));
  });
});
