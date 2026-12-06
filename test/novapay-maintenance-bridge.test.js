import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as scheduledHandler } from '../netlify/functions/novapay-monitor.js';
import { handler as backgroundHandler } from '../netlify/functions/novapay-monitor-background.js';

test('maintenance bridge exports are no-ops before any event or network access', async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const messages = [];
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('Any network request is forbidden in this test');
  };
  console.info = (...args) => messages.push(args.join(' '));
  console.warn = (...args) => messages.push(args.join(' '));
  const inaccessibleEvent = new Proxy({}, {
    get() { throw new Error('A maintenance handler must not read the event'); }
  });

  try {
    for (const [handler, marker] of [
      [scheduledHandler, 'NovaPay maintenance bridge: scheduler paused'],
      [backgroundHandler, 'NovaPay maintenance bridge: background paused']
    ]) {
      const result = await handler(inaccessibleEvent);
      assert.equal(result.statusCode, 200);
      assert.deepEqual(JSON.parse(result.body), { ok: true, skipped: 'maintenance_bridge' });
      assert.equal(messages.pop(), marker);
    }
    assert.equal(fetchCalls, 0);
    assert.deepEqual(messages, []);
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    console.warn = originalWarn;
  }
});
