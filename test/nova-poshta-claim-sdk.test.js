import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('installed Netlify SDK cannot convert failed conditional writes into TTN claims', () => {
  // A subprocess sets NODE_ENV before the SDK initializes its retry delay.
  // All responses are synthetic; the injected fetch never contacts a network.
  const script = `
    import { getStore } from '@netlify/blobs';
    import { createWaybillClaim } from './netlify/lib/nova-poshta-claim.js';
    const outputs = [];
    for (const [status, etag] of [[200,'synthetic'],[200,''],[412,''],[403,'synthetic'],[500,'synthetic'],[202,'synthetic'],[302,'synthetic'],['timeout','']]) {
      let calls = 0, malformed = 0;
      const fetchImpl = async (input, options) => {
        calls++;
        if (new URL(String(input)).hostname !== 'synthetic.invalid' || String(options.method).toLowerCase() !== 'put' ||
            options.headers['if-none-match'] !== '*' || options.redirect !== 'error') {
          malformed++; throw new Error('unexpected synthetic request');
        }
        if (status === 'timeout') return new Promise(() => {});
        return new Response(null, {status, headers: etag ? {etag} : {}});
      };
      const storeFactory = opts => getStore({...opts, siteID:'synthetic-site', token:'synthetic-token', edgeURL:'https://synthetic.invalid'});
      const result = await createWaybillClaim({fetchImpl, storeFactory, timeoutMs: 5})('SYNTHETIC-ORDER');
      outputs.push({status, etag: Boolean(etag), kind: result.kind, calls, malformed});
    }
    let lateCancelled = false, lateCalls = 0;
    const lateFetch = async () => {
      lateCalls++;
      await new Promise(resolve => setTimeout(resolve, 25));
      const body = new ReadableStream({ cancel() { lateCancelled = true; } });
      return new Response(body, { status: 200, headers: { etag: 'synthetic' } });
    };
    const storeFactory = opts => getStore({...opts, siteID:'synthetic-site', token:'synthetic-token', edgeURL:'https://synthetic.invalid'});
    const lateResult = await createWaybillClaim({fetchImpl: lateFetch, storeFactory, timeoutMs: 5})('SYNTHETIC-ORDER');
    await new Promise(resolve => setTimeout(resolve, 40));
    process.stdout.write(JSON.stringify({ outputs, late: { kind: lateResult.kind, calls: lateCalls, cancelled: lateCancelled } }));
  `;
  const childEnv = { ...process.env, NODE_ENV: 'test' };
  delete childEnv.NETLIFY_BLOBS_CONTEXT;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(), env: childEnv, encoding: 'utf8', timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const { outputs: rows, late } = JSON.parse(output);
  assert.deepEqual(rows.map(x => x.kind), ['claimed', 'claim_unverified', 'already_claimed',
    'claim_unverified', 'claim_unverified', 'claim_unverified', 'claim_unverified', 'claim_unverified'], JSON.stringify(rows));
  assert.ok(rows.every(x => x.calls === 1 && x.malformed === 0), JSON.stringify(rows));
  assert.deepEqual(late, {kind: 'claim_unverified', calls: 1, cancelled: true});
});

test('SDK signed URL preflight is guarded before the conditional PUT', async () => {
  const { getStore } = await import('@netlify/blobs');
  const { createWaybillClaim } = await import('../netlify/lib/nova-poshta-claim.js');
  for (const preflightStatus of [200, 403]) {
    const calls = [];
    const fetchImpl = async (input, options) => {
      const host = new URL(String(input)).hostname;
      calls.push({ host, method: options.method, redirect: options.redirect,
        condition: options.headers['if-none-match'] });
      if (host === 'synthetic.invalid') {
        return preflightStatus === 200
          ? Response.json({ url: 'https://storage.synthetic.invalid/signed' })
          : new Response(null, {status: 403, headers: {etag: 'synthetic'}});
      }
      if (host === 'storage.synthetic.invalid') return new Response(null, {status: 200, headers: {etag: 'synthetic'}});
      throw new Error('unexpected synthetic host');
    };
    const storeFactory = opts => getStore({...opts, siteID:'synthetic-site', token:'synthetic-token', apiURL:'https://synthetic.invalid'});
    const result = await createWaybillClaim({fetchImpl, storeFactory, timeoutMs: 100})('SYNTHETIC-ORDER');
    assert.equal(result.kind, preflightStatus === 200 ? 'claimed' : 'claim_unverified');
    assert.equal(calls.length, preflightStatus === 200 ? 2 : 1);
    assert.ok(calls.every(call => call.method.toLowerCase() === 'put' && call.redirect === 'error'));
    if (preflightStatus === 200) assert.equal(calls[1].condition, '*');
  }
});
