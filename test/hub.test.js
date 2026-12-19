import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { serveHub } from '../netlify/functions/miva-hub.js';
import { indexOrder, stateKey, webKey } from '../netlify/lib/ops-store.js';
import { fakeStore } from './fixtures/fake-ops-store.js';

const env = { TELEGRAM_BOT_TOKEN:'test-only',TELEGRAM_OPERATOR_CHAT_IDS:'42,99,53',MIVA_MONOBANK_OPERATOR_CHAT_IDS:'42,99' };
const now=Date.now();
function signed(id=42,stamp=now) {
  const values = {user:JSON.stringify({id,first_name:'Тест'}),query_id:'test',auth_date:String(Math.floor(stamp/1000))};
  const data = Object.keys(values).sort().map(key=>key+'='+values[key]).join('\n');
  const secret=createHmac('sha256','WebAppData').update(env.TELEGRAM_BOT_TOKEN).digest();
  return new URLSearchParams({...values,hash:createHmac('sha256',secret).update(data).digest('hex')}).toString();
}
function fixture(){
  const store=fakeStore();
  const post=async(body,time=now,config=env)=>{
    const res=await serveHub({httpMethod:'POST',headers:{'content-type':'application/json',origin:'https://miva.com.ua'},
      body:JSON.stringify(body)},config,()=>store,time);
    assert.match(res.headers['Cache-Control'],/no-store/);
    return {status:res.statusCode,...JSON.parse(res.body)};
  };
  return {store,post};
}
test('Hub requires a signed recent Telegram operator identity and rechecks access',async()=>{
  const {post}=fixture();
  for(const init of [signed(53),signed(42,now-305000),signed(42,now+60000),signed()+'&user=42',signed().replace('test','other')]){
    assert.equal((await post({action:'login',init})).status,401);
  }
  const {token}=await post({action:'login',init:signed(99)});
  assert.equal((await post({action:'list',token})).status,200);
  assert.equal((await post({action:'list',token:token+'1'})).status,401);
  assert.equal((await post({action:'list',token},now+3600001)).status,401);
  assert.equal((await post({action:'list',token},now,{...env,MIVA_MONOBANK_OPERATOR_CHAT_IDS:undefined})).status,401);
  assert.equal((await post({action:'list'})).status,401);
});

test('Single-use browser pairing: concurrent redemption, expiry and no re-delegation',async()=>{
  const {post}=fixture();
  const {token}=await post({action:'login',init:signed()});
  const {code}=await post({action:'pair',token});
  const tries=await Promise.all([1,2].map(()=>post({action:'redeem',code})));
  assert.deepEqual(tries.map(x=>x.status).sort(),[200,401]);
  const web=tries.find(x=>x.status===200).token;
  assert.equal((await post({action:'pair',token:web})).status,400);
  const next=await post({action:'pair',token});
  assert.equal((await post({action:'redeem',code:next.code},now+91000)).status,401);
});
test('Hub lists both sources, reads confirmed facts only, never writes to the order store',async()=>{
  const {store,post}=fixture();
  const {token}=await post({action:'login',init:signed()});
  const base={createdAt:new Date(now).toISOString(),customerName:'Тест',phone:'0501234567',totalAmount:1800,
    email:'private@example.com',payment:{secret:'private'},comments:'private'};
  const ig={...base,id:'MIVA-IG-12345678',ttn:'20000000000001',prepaymentAmount:200,codAmount:1600};
  const site={...base,id:'MIVA-1234567890123-1234567890',source:'site',status:'success'};
  await store.setJSON('orders/'+ig.id+'.json',ig);
  await store.setJSON(stateKey(ig.id),{project:'waiting',advance:'11111111-2222-3333-4444-555555555555'});
  await store.setJSON(webKey(site.id),site);
  await indexOrder(store,site);
  await indexOrder(store,ig);
  store.setJSON=()=>assert.fail('write');
  const {ids}=await post({action:'list',token});
  assert.deepEqual(ids.sort(),[site.id,ig.id]);
  const res=await post({action:'cards',token,ids});
  assert.doesNotMatch(JSON.stringify(res),/private/);
  const item=res.rows.find(x=>x.id===ig.id);
  assert.equal(item.first.length,36);
  assert.equal(item.final,'');
  assert.equal(item.cod,1600);
  assert.equal((await post({action:'history',token,phone:base.phone})).ids.length,2);
  assert.equal((await post({action:'cards',token,ids:['../ops/problems']})).status,400);
});
