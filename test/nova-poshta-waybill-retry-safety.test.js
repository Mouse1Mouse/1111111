import test from 'node:test';
import assert from 'node:assert/strict';
import { novaPoshtaCall, createNovaPoshtaWaybill } from '../netlify/lib/nova-poshta.js';

const options = { apiKey: 'synthetic-key', retryBaseDelayMs: 0 };
const shipment = { recipientName: 'Synthetic Customer', recipientPhone: '380671111111', recipientCityName: 'Test',
  customerOrderNumber: '100', warehouseNumber: '1', totalAmount: 1750, codAmount: 0, weight: 2,
  dimensions: { length: 44, width: 34, height: 5 }, seatsAmount: 1,
  description: 'Synthetic 100', deliveryPayer: 'Recipient',
  sender: { cityRef: 'city', ref: 'sender', addressRef: 'address', contactRef: 'contact', phone: '380671111111' } };

test('an uncertain waybill write is never repeated on rate limits, server errors, redirects, or network failure', async () => {
  const previous = globalThis.fetch;
  const rejected = (errors = []) => ({ success: false, data: [], errors, warnings: [] });
  const scenarios = [
    { status: 429, body: rejected(['Too many requests']) },
    { status: 200, body: rejected(['Too many requests']) },
    { status: 500, body: rejected(['Description is not valid']) },
    { status: 307, body: rejected(['redirect']) },
    { status: 200, body: { success: false, errors: ['Description is not valid'] } },
    { throws: new TypeError('synthetic timeout after possible send') }
  ];
  try {
    for (const scenario of scenarios) {
      let calls = 0;
      globalThis.fetch = async (url, request) => {
        calls++;
        assert.equal(new URL(String(url)).hostname, 'api.novaposhta.ua');
        assert.equal(request.redirect, 'error');
        assert.equal(JSON.parse(request.body).calledMethod, 'save');
        if (scenario.throws) throw scenario.throws;
        return { ok: scenario.status === 200, status: scenario.status, json: async () => scenario.body };
      };
      await assert.rejects(() => novaPoshtaCall('InternetDocumentGeneral', 'save', {}, options));
      assert.equal(calls, 1, JSON.stringify(scenario));
    }
  } finally { globalThis.fetch = previous; }
});

test('description rejection does not trigger a fallback write', async () => {
  const previous = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (_url, request) => {
    calls++;
    assert.equal(request.redirect, 'error');
    return { ok: true, status: 200, json: async () => ({ success: false, data: [], errors: ['Description is not valid'], warnings: [] }) };
  };
  try {
    await assert.rejects(() => createNovaPoshtaWaybill(shipment, options));
    assert.equal(calls, 1);
  } finally { globalThis.fetch = previous; }
});

test('successful waybill write is sent exactly once and returns the carrier number', async () => {
  const previous = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (_url, request) => {
    calls++;
    assert.equal(request.redirect, 'error');
    return { ok: true, status: 200, json: async () => ({ success: true, data: [{ IntDocNumber: '20450000000001', Ref: 'synthetic-ref' }], errors: [], warnings: [] }) };
  };
  try {
    const result = await createNovaPoshtaWaybill(shipment, options);
    assert.equal(result.ttn, '20450000000001');
    assert.equal(calls, 1);
  } finally { globalThis.fetch = previous; }
});
