import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeStore } from './fixtures/fake-ops-store.js';
import { serveHub } from '../netlify/functions/miva-hub.js';
import { trackShipments } from '../netlify/lib/hub-tracking.js';
import { session } from '../netlify/lib/hub-auth.js';
import { stateKey } from '../netlify/lib/ops-store.js';

const now=Date.parse('2026-12-20T09:00:00Z');
const env={TELEGRAM_OPERATOR_CHAT_IDS:'11,22',MIVA_MONOBANK_OPERATOR_CHAT_IDS:'11,22',TELEGRAM_BOT_TOKEN:'test-only',NOVA_POSHTA_API_KEY:' synthetic '};
const older={id:'MIVA-IG-261201-A00001',createdAt:'2026-12-01T10:00:00Z',ttn:'20000000004347',source:'instagram'};
const current={id:'MIVA-IG-261219-A00002',createdAt:'2026-12-19T10:00:00Z',ttn:'20000000000002'};
test('Hub finds transit before audit start and outside the selected week without accounting writes', async t=>{
  const store=fakeStore();
  await store.setJSON('ops/problems',{start:'2026-12-19',entries:{}});
  await store.setJSON('ops/shipments',{entries:{[older.id]:older,[current.id]:current}});
  await store.setJSON(stateKey(older.id),{project:'waiting'});
  store.setJSON=()=>assert.fail('read-only');
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://api.novaposhta.ua/v2.0/json/');
    const body=JSON.parse(options.body);
    assert.equal(body.calledMethod,'getStatusDocuments');
    assert.equal(body.apiKey,'synthetic');
    assert.equal(body.methodProperties.Documents.length,2);
    return Response.json({success:true,data:[
      {Number:Number(older.ttn),StatusCode:5},
      {Number:current.ttn,StatusCode:'7'},
      {Number:'20000000009999',StatusCode:'9'}
    ]});
  });
  const result=await serveHub({httpMethod:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({action:'list',days:7,...session('11','tg',env,now)})},env,()=>store,now);
  const {ids,tracking}=JSON.parse(result.body);
  assert.deepEqual(ids,[older.id,current.id]);
  assert.equal(tracking.missing,0);
  assert.deepEqual(tracking.updates.map(x=>[x.carrier,x.pickup]),[['transit',false],['transit',true]]);
  assert.deepEqual(await store.get(stateKey(older.id)),{project:'waiting'});
});
test('a failed tracking batch is not zero shipments; cancelled, completed and expired numbers are skipped', async()=>{
  const rows=[older,{...current,cancelled:true},{...older,id:'MIVA-IG-261201-A00003',createdAt:'2026-10-01'},
    {...current,id:'MIVA-IG-261219-A00004'}];
  const result=await trackShipments(null,rows,{completed:{[rows[3].id]:'2026-12-19'}},env,now,async()=>{throw new Error('offline')});
  assert.equal(result.missing,1);
  assert.deepEqual(result.include,[older.id]);
  assert.equal(result.updates[0].carrier,'');
});
test('tracking handles partial replies',async()=>{
  const result=await trackShipments(null,[older,current],null,env,now,async()=>new Map([[current.ttn,{status:'received',code:'9'}]]));
  assert.equal(result.missing,1);
  assert.deepEqual(result.include,[older.id]);
  assert.equal(result.updates[1].carrier,'received');
});

test('a deleted TTN, a missing number and an offline carrier are distinct in Hub',async()=>{
  const third={...current,id:'MIVA-IG-261219-A00005',ttn:'20000000000005'};
  const result=await trackShipments(null,[older,current,third],null,env,now,async()=>new Map([
    [older.ttn,{status:'unavailable',code:'2'}],[current.ttn,{status:'unavailable',code:'3'}]
  ]));
  assert.deepEqual(result.updates.map(x=>x.carrier),['deleted','not_found','']);
  assert.equal(result.missing,1);
  assert.deepEqual(result.include,[third.id]);
});

test('archive lookup requires an operator and only sends the saved TTN to the carrier',async t=>{
  const store=fakeStore();
  await store.setJSON('orders/'+older.id+'.json',older);
  store.setJSON=()=>assert.fail('read-only');
  const request=(auth={})=>serveHub({httpMethod:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({action:'track',id:older.id,ttn:current.ttn,...auth})},env,()=>store,now);
  const lookup=t.mock.method(globalThis,'fetch',async(url,options)=>{
    const body=JSON.parse(options.body);
    assert.equal(body.calledMethod,'getStatusDocuments');
    assert.deepEqual(body.methodProperties.Documents,[{DocumentNumber:older.ttn}]);
    return Response.json({success:true,data:[{DocumentNumber:older.ttn,StatusCode:' 6 '}]});
  });
  assert.equal((await request()).statusCode,401);
  assert.equal(lookup.mock.callCount(),0);
  const result=await request(session('11','tg',env,now));
  assert.equal(result.statusCode,200);
  assert.deepEqual(JSON.parse(result.body),{id:older.id,ttn:older.ttn,carrier:'transit',pickup:false,carrierAt:new Date(now).toISOString()});
  assert.equal(lookup.mock.callCount(),1);
});
