import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveNovaPoshtaSettlement } from '../netlify/lib/nova-poshta.js';

const options = { apiKey: 'synthetic-key', retryBaseDelayMs: 0 };
const similar = { Ref: 'similar', DeliveryCity: 'similar-city', MainDescription: 'Липовець', Present: 'м. Липовець' };
const exact = { Ref: 'exact', DeliveryCity: 'exact-city', MainDescription: 'Липове', Present: 'с. Липове, Сумська обл.' };
const answer = (rows) => ({ ok: true, status: 200, json: async () => ({ success: true, data: [{ Addresses: rows }] }) });

test('a sole exact supplemental match requires confirmation even when a later lookup fails', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.novaposhta.ua');
    const body = JSON.parse(init.body);
    if (body.calledMethod === 'getSettlements') return { ok: false, status: 500, json: async () => ({ success: false, errors: ['synthetic'] }) };
    return answer(body.apiKey ? [similar] : [exact]);
  };
  try {
    await assert.rejects(() => resolveNovaPoshtaSettlement('Липове', options), (error) =>
      error.message === 'nova_poshta_city_ambiguous' && error.settlements.length === 1 && error.settlements[0].Ref === 'exact');
    const chosen = await resolveNovaPoshtaSettlement('Липове', { ...options, settlementRef: 'exact' });
    assert.equal(chosen.Ref, 'exact');
  } finally { globalThis.fetch = original; }
});

test('partial primary results limit supplemental work to four seconds', async () => {
  const original = globalThis.fetch;
  const realNow = Date.now;
  let fakeNow = realNow();
  let calls = 0;
  Date.now = () => fakeNow;
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.novaposhta.ua');
    const body = JSON.parse(init.body);
    calls += 1;
    if (!body.apiKey) fakeNow += 5000;
    return answer(body.apiKey ? [similar] : [exact]);
  };
  try {
    await assert.rejects(() => resolveNovaPoshtaSettlement('Липове', options), (error) =>
      error.message === 'nova_poshta_city_ambiguous' && error.settlements[0].Ref === 'exact');
    assert.equal(calls, 2, 'the second fallback cannot start after the supplemental deadline');
  } finally { globalThis.fetch = original; Date.now = realNow; }
});
