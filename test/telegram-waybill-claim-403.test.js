import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('real SDK + webhook: 403 with ETag cannot trigger a Nova Poshta POST', () => {
  // Isolate Netlify's retry timing and global environment in a subprocess.
  // All transport replies are synthetic and any unknown hostname is rejected.
  const script = `
    import { createOrder } from './netlify/lib/order-core.js';
    import { handler } from './netlify/functions/telegram-webhook.js';
    Object.assign(process.env, { TELEGRAM_WEBHOOK_SECRET:'synthetic-secret', TELEGRAM_BOT_TOKEN:'synthetic-bot',
      TELEGRAM_OPERATOR_CHAT_IDS:'42', NOVA_POSHTA_API_KEY:'synthetic-key' });
    const id = 'SYNTHETIC-ORDER';
    const order = createOrder({ id, customerName:'Synthetic customer', phone:'+380671111111',
      itemsSummary:'Synthetic item', totalAmount:1750, prepaymentAmount:0 }, { now:'2026-01-02T03:04:05.000Z' });
    const shipment = { recipientName:'Synthetic Customer', recipientPhone:'380671111111', recipientCityName:'Test',
      customerOrderNumber:'100', warehouseNumber:'1', totalAmount:1750, codAmount:1750, weight:2,
      dimensions:{length:44,width:34,height:5}, seatsAmount:1, description:'Synthetic 100', deliveryPayer:'Recipient',
      sender:{cityRef:'city',ref:'sender',addressRef:'address',contactRef:'contact',phone:'380671111111'} };
    const values = new Map([['orders/' + id + '.json',JSON.stringify(order)],
      ['sessions/42.json',JSON.stringify({mode:'confirm_nova_poshta_ttn',orderId:id,shipment})]]);
    let providerCalls=0, unexpected=0, claimCalls=0, warning=false;
    globalThis.fetch=async (input,opts={}) => {
      const url=new URL(String(input)), method=String(opts.method || 'get').toLowerCase();
      if (url.hostname==='fake-blobs.invalid') {
        const path=decodeURIComponent(url.pathname);
        const marker=['/actions/','/sessions/','/orders/','/updates/','/errors/'].find(x=>path.includes(x));
        if (!marker) { unexpected++; throw new Error('unexpected synthetic key'); }
        const key=path.slice(path.indexOf(marker)+1);
        if (method==='get') return values.has(key) ? new Response(values.get(key),{status:200,headers:{'content-type':'application/json',etag:'synthetic'}}) : new Response(null,{status:404});
        if (method==='put' && key==='actions/create-ttn/'+id+'.json') {
          claimCalls++;
          if (opts.redirect!=='error' || opts.headers['if-none-match']!=='*') { unexpected++; throw new Error('unsafe synthetic claim'); }
          return new Response(null,{status:403,headers:{etag:'misleading-error-etag'}});
        }
        if (method==='put') { values.set(key,String(opts.body)); return new Response(null,{status:200,headers:{etag:'synthetic'}}); }
        if (method==='delete') { values.delete(key); return new Response(null,{status:200}); }
        unexpected++; throw new Error('unexpected synthetic blob operation');
      }
      if (url.hostname==='api.telegram.org') {
        const payload=JSON.parse(opts.body);
        if ((payload.text || '').includes('Цей запит до Нової пошти не надіслано')) warning=true;
        return new Response(JSON.stringify({ok:true,result:{message_id:7}}),{status:200,headers:{'content-type':'application/json'}});
      }
      if (url.hostname==='api.novaposhta.ua') { providerCalls++; throw new Error('forbidden synthetic provider call'); }
      unexpected++; throw new Error('forbidden synthetic network');
    };
    const event={httpMethod:'POST',headers:{'x-telegram-bot-api-secret-token':'synthetic-secret',
      'x-nf-site-id':'synthetic-site','x-nf-deploy-id':'synthetic-deploy'},
      blobs:Buffer.from(JSON.stringify({url:'https://fake-blobs.invalid',token:'synthetic-token'})).toString('base64'),
      body:JSON.stringify({update_id:1001,callback_query:{id:'synthetic-callback',data:'np_create:'+id,
        message:{chat:{id:42},message_id:7}}})};
    const result=await handler(event);
    process.stdout.write(JSON.stringify({status:result.statusCode,providerCalls,unexpected,claimCalls,warning,
      savedClaim:values.has('actions/create-ttn/'+id+'.json')}));
  `;
  const childEnv = { ...process.env, NODE_ENV: 'test' };
  delete childEnv.NETLIFY_BLOBS_CONTEXT;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(), env: childEnv, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe']
  });
  const value = JSON.parse(output);
  assert.equal(value.status, 200);
  assert.equal(value.providerCalls, 0);
  assert.equal(value.unexpected, 0);
  assert.ok(value.claimCalls >= 1 && value.claimCalls <= 6);
  assert.equal(value.warning, true);
  assert.equal(value.savedClaim, false);
});
