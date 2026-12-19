import assert from 'node:assert/strict';
import test from 'node:test';
import { handler } from '../netlify/functions/telegram-webhook.js';
import { kyivDay } from '../netlify/lib/fiscal-shift.js';
import { linkedOpeningMode } from '../netlify/lib/checkbox-delivery-linked.js';

const register = 'c3798eba-1e60-4570-9071-5a1a8956bb84';
const settings = {
  TELEGRAM_WEBHOOK_SECRET:'offline', TELEGRAM_BOT_TOKEN:'test-bot', TELEGRAM_OPERATOR_CHAT_IDS:'42,99',
  MIVA_MONOBANK_OPERATOR_CHAT_IDS:'42,99', NETLIFY_BLOBS_CONTEXT:undefined,
  CHECKBOX_LICENSE_KEY:'test-license', CHECKBOX_CASHIER_PIN:'1234',
  MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID:register, MIVA_CHECKBOX_LINKED_FISCAL_REGISTER:undefined,
  MIVA_CHECKBOX_LINKED_START_AT:'2026-01-01T00:00:00.000Z', MIVA_CHECKBOX_LINKED_AUTO_OPEN:'enabled',
  MIVA_CHECKBOX_LINKED_ADVANCE_MODE:'enabled', MIVA_CHECKBOX_DELIVERY_TAX_CODE:'8'
};

function fixture(t) {
  const saved = {...process.env};
  const restore = env => {
    for (const name of Object.keys(settings)) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  };
  restore(settings);
  t.after(()=>restore(saved));
  const logs = { messages:[],api:[],keys:[],unexpected:[], failStore:false, failShift:false };
  const missing = () => new Response(null,{status:404});
  t.mock.method(globalThis,'fetch',async (target,init={})=>{
    const url = new URL(target);
    const method = (init.method || 'GET').toUpperCase();
    const path = url.pathname;
    if (url.hostname === 'edge.invalid') {
      if (method === 'PUT' && path.includes('/updates/')) return new Response(null,{status:200});
      if (method === 'GET' && path.includes('/fiscal/')) return missing();
      if (method === 'GET' && url.searchParams.get('prefix') === 'orders/') return Response.json({blobs:[]});
    }
    if (url.hostname === 'api.netlify.com' && method === 'GET' && path.includes('/ops/')) {
      if (logs.failStore) return new Response(null,{status:403});
      logs.keys.push(path.split('/ops/')[1]);
      return Response.json({url:'https://signed.invalid'+path});
    }
    if (url.hostname === 'signed.invalid' && method === 'GET') return missing();
    if (url.hostname === 'api.telegram.org' && method === 'POST' &&
        /\/(sendMessage|editMessageText|answerCallbackQuery)$/.test(path)) {
      if (!path.endsWith('answerCallbackQuery')) logs.messages.push(JSON.parse(init.body));
      return Response.json({ok:true,result:{message_id:7}});
    }
    if (url.hostname === 'api.checkbox.ua') {
      logs.api.push(method+' '+path);
      if (method === 'GET' && path.endsWith('cash-registers/info')) return Response.json({id:register,is_test:false,has_shift:false});
      if (method === 'POST' && path.endsWith('cashier/signinPinCode')) return Response.json({access_token:'synthetic-cashier-token'});
      if (method === 'GET' && path.endsWith('cashier/shift')) return logs.failShift ? missing() : Response.json({
        id:'7691d783-57d5-4db4-bf9f-677b0569981d',status:'OPENED',opened_at:new Date().toISOString(),
        cash_register:{id:register,active:true}
      });
    }
    logs.unexpected.push(method+' '+url.hostname+path);
    throw Error('unexpected_request');
  });
  t.after(()=>assert.deepEqual(logs.unexpected,[]));
  let seq=700;
  logs.press = async (input,callback=false) => {
    const chat={id:42,type:'private'},from={id:42,is_bot:false};
    const payload=callback ? {callback_query:{id:'query',from,data:input,message:{chat,message_id:7}}}
      : {message:{chat,from,text:input,message_id:7}};
    const count=logs.messages.length;
    const result=await handler({httpMethod:'POST',headers:{'x-telegram-bot-api-secret-token':'offline',
      'x-nf-site-id':'f70335b2-44e1-4f20-8dbd-a5efbaacdfd9','x-nf-deploy-id':'test'},
      blobs:Buffer.from(JSON.stringify({url:'https://edge.invalid',token:'synthetic-token'})).toString('base64'),
      body:JSON.stringify({update_id:++seq,...payload})});
    assert.equal(result.statusCode,200);
    assert.equal(logs.messages.length,count+1);
    return logs.messages.at(-1);
  };
  return logs;
}

test('report keyboard, date command, repeat click and nested callbacks all use the signed order store',async t=>{
  const f=fixture(t);
  const report=await f.press('📊 Звіт і контроль');
  assert.match(report.text,new RegExp('MIVA · '+kyivDay()));
  assert.ok(f.keys.includes('day/'+kyivDay()));
  assert.equal((await f.press('📊 Звіт і контроль')).text,report.text);
  assert.match((await f.press('/report 2026-01-02')).text,/MIVA · 2026-01-02/);
  assert.match((await f.press('/report 2026-02-31')).text,/Дата:/);
  const rows=report.reply_markup.inline_keyboard;
  assert.equal(rows[2][0].web_app.url,'https://miva.com.ua/hub/');
  assert.deepEqual((await f.press('/hub')).reply_markup.inline_keyboard, [rows[2]]);
  assert.match((await f.press(rows[0][1].callback_data,true)).text,/Потребують уваги/);
  assert.match((await f.press(rows[0][0].callback_data,true)).text,/Сайт \+ Instagram/);
  assert.match((await f.press(rows[1][0].callback_data,true)).text,/Собівартість/);
  assert.deepEqual(f.api,[]);
});

test('operator receives a safe response on a storage failure',async t=>{
  const f=fixture(t);
  f.failStore=true;
  const reply=await f.press('📊 Звіт і контроль');
  assert.match(reply.text,/Не вдалося.*\/report/);
  assert.doesNotMatch(reply.text,/token|403|blobs/);
});

test('cash panel and refresh read the real shift independently of the manual record and never write a shift',async t=>{
  const f=fixture(t);
  const result=await f.press('🧾 Каса і Z-звіт');
  assert.match(result.text,/Зміна в Checkbox: <b>відкрита/);
  assert.match(result.text,/Ручний облік у боті: <b>закрита/);
  assert.doesNotMatch(JSON.stringify(result),/cash_open_prepare|ще вимкнене/);
  f.failShift=true;
  const refresh=await f.press(result.reply_markup.inline_keyboard[0][0].callback_data,true);
  assert.match(refresh.text,/Зміна в Checkbox: <b>не вдалося перевірити/);
  const calls=['GET /api/v1/cash-registers/info','POST /api/v1/cashier/signinPinCode','GET /api/v1/cashier/shift'];
  assert.deepEqual(f.api,[...calls,...calls]);
});

test('the opening mode respects configuration, advance pause and Kyiv close window',()=>{
  const noon=Date.parse('2026-01-02T10:00Z');
  assert.equal(linkedOpeningMode(settings,noon),'automatic');
  assert.equal(linkedOpeningMode(settings,Date.parse('2026-01-02T21:40Z')),'night');
  assert.equal(linkedOpeningMode({...settings,MIVA_CHECKBOX_LINKED_ADVANCE_MODE:''},noon),'paused');
  assert.equal(linkedOpeningMode({...settings,MIVA_CHECKBOX_LINKED_AUTO_OPEN:''},noon),'manual');
  assert.equal(linkedOpeningMode({...settings,CHECKBOX_LICENSE_KEY:''},noon),'unavailable');
});
