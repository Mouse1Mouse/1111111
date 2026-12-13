import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { handler } from '../netlify/functions/telegram-webhook.js';
import { applyVerifiedMonobankCredit, createOrder } from '../netlify/lib/order-core.js';
import { createMonobankPrepaymentStore } from '../netlify/lib/monobank-prepayment-store.js';

const ORDER_A = 'MIVA-MONO-TEST-A';
const ORDER_B = 'MIVA-MONO-TEST-B';
const BANK_ACCOUNT = 'synthetic/account=';
const FOP_IBAN = 'UA599999990000000000000000001';
const FOP_IBAN_FINGERPRINT = `sha256:${createHash('sha256').update(FOP_IBAN, 'ascii').digest('hex')}`;
const BANK_TOKEN = 'synthetic-bank-statement-token';
const BANK_REF = 'synthetic-receipt-number';
const BANK_ID = '+synthetic/transaction=';
const SITE_ID = 'f70335b2-44e1-4f20-8dbd-a5efbaacdfd9';
const SITE_BLOBS_TOKEN = 'synthetic-blob-token';

test('operator links a specific bank credit to one card; subsequent reads recover the link without contacting the bank', async () => {
  const settings = { TELEGRAM_OPERATOR_CHAT_IDS: '42,99', TELEGRAM_CHAT_IDS: undefined,
    MIVA_MONOBANK_OPERATOR_CHAT_ID: undefined, MIVA_MONOBANK_OPERATOR_CHAT_IDS: undefined,
    TELEGRAM_BOT_TOKEN: 'synthetic-bot-token',
    TELEGRAM_WEBHOOK_SECRET: 'synthetic-webhook-secret', MIVA_MONOBANK_PREPAYMENT: 'enabled',
    MIVA_MONOBANK_PILOT: undefined,
    MONOBANK_STATEMENT_TOKEN: BANK_TOKEN, MONOBANK_STATEMENT_ACCOUNT_ID: undefined,
    MONOBANK_STATEMENT_FOP_IBAN: FOP_IBAN_FINGERPRINT,
    MONOBANK_TOKEN: 'synthetic-merchant-token', MIVA_MONOBANK_BLOBS_UNCACHED_URL: undefined,
    NETLIFY_BLOBS_CONTEXT: undefined };
  const before = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  const originalFetch = globalThis.fetch;
  const now = Math.floor(Date.now() / 1000);
  const cardCreated = now - 300;
  const creditReceived = cardCreated - 60;
  const order = (id) => createOrder({ id, customerName: `Synthetic ${id}`, itemsSummary: 'Комплект євро',
    phone: '+380671111111', totalAmount: 1800, prepaymentAmount: 200 },
  { now: new Date(cardCreated * 1000).toISOString() });
  const orderKey = (id) => `orders/${id}.json`;
  const records = new Map([ORDER_A, ORDER_B].map((id) => [orderKey(id),
    { data: JSON.stringify(order(id)), etag: `initial-${id}` }]));
  const messages = [];
  const calls = [];
  let version = 0;
  let updateId = 100;
  let bankAmount = 20000;
  let onStatement = () => {};
  const privateChat = { id: 42, type: 'private' };
  const operator = { id: 42, is_bot: false };
  const evt = (payload) => ({ httpMethod: 'POST', headers: {
    'x-telegram-bot-api-secret-token': 'synthetic-webhook-secret',
    'x-nf-site-id': SITE_ID, 'x-nf-deploy-id': 'synthetic-deploy' },
  blobs: Buffer.from(JSON.stringify({ url: 'https://fake-blobs.invalid', token: SITE_BLOBS_TOKEN })).toString('base64'),
  body: JSON.stringify({ update_id: ++updateId, ...payload }) });
  const say = async (text, chat = privateChat, from = operator) => {
    assert.equal((await handler(evt({ message: { text, chat, from, message_id: 7 } }))).statusCode, 200);
    return messages.at(-1);
  };
  const bankCalls = () => calls.filter(({ kind }) => kind === 'bank').length;
  const accountCalls = () => calls.filter(({ kind }) => kind === 'account').length;
  const orderWrites = () => calls.filter(({ kind, key }) => kind === 'put' && key.startsWith('orders/')).length;

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(options.headers);
    const method = options.method?.toUpperCase() ?? 'GET';
    if (url.hostname === 'api.netlify.com') {
      calls.push({ kind: 'storage_route' });
      const prefix = `/api/v1/blobs/${SITE_ID}/site:miva-instagram-orders/`;
      assert.ok(decodeURIComponent(url.pathname).startsWith(prefix));
      assert.equal(headers.get('authorization'), `Bearer ${SITE_BLOBS_TOKEN}`);
      assert.equal(headers.get('accept'), 'application/json;type=signed-url');
      assert.equal(headers.get('if-none-match'), null);
      assert.equal(headers.get('if-match'), null);
      assert.equal(options.body, undefined);
      return Response.json({ url: `https://blob-storage.example.com${url.pathname}?sig=synthetic` });
    }
    if (url.hostname === 'fake-blobs.invalid' || url.hostname === 'blob-storage.example.com') {
      const path = decodeURIComponent(url.pathname);
      const marker = /\/(orders|updates|prepayments)\//u.exec(path);
      assert.ok(marker, `Unexpected storage ${path}`);
      const key = path.slice(marker.index + 1);
      const current = records.get(key);
      if (key.startsWith('prepayments/')) assert.equal(url.hostname, 'blob-storage.example.com');
      if (url.hostname === 'blob-storage.example.com') assert.equal(headers.get('authorization'), null);
      if (method === 'GET') return current ? new Response(current.data, { status: 200,
        headers: { 'content-type': 'application/json', etag: current.etag } }) : new Response(null, { status: 404 });
      assert.equal(method, 'PUT');
      calls.push({ kind: 'put', key });
      if (key.startsWith('prepayments/')) {
        assert.equal(options.redirect, 'error');
        assert.ok(headers.has('if-match') || headers.get('if-none-match') === '*');
      }
      if ((headers.get('if-none-match') === '*' && current) ||
          (headers.has('if-match') && headers.get('if-match') !== current?.etag)) return new Response(null, { status: 412 });
      const etag = `revision-${++version}`;
      records.set(key, { data: String(options.body), etag });
      return new Response(null, { status: 200, headers: { etag } });
    }
    if (url.hostname === 'api.monobank.ua') {
      assert.equal(method, 'GET');
      assert.equal(headers.get('x-token'), BANK_TOKEN);
      assert.equal(options.redirect, 'error');
      if (url.pathname === '/personal/client-info') {
        calls.push({ kind: 'account' });
        return Response.json({ accounts: [{ id: 'personal-account', type: 'black', currencyCode: 980 }],
          managedClients: [{ accounts: [{ id: BANK_ACCOUNT, type: 'fop', currencyCode: 980, iban: FOP_IBAN }] }] });
      }
      assert.match(url.pathname, /^\/personal\/statement\/synthetic%2Faccount%3D\/\d+\/\d+$/u);
      assert.equal(Number(url.pathname.split('/').at(-2)), cardCreated - 3 * 24 * 60 * 60);
      calls.push({ kind: 'bank' });
      onStatement();
      return Response.json([{ id: BANK_ID, receiptId: BANK_REF, time: creditReceived, hold: false,
        amount: bankAmount, operationAmount: bankAmount, currencyCode: 980, counterName: 'synthetic private bank detail' }]);
    }
    if (url.hostname === 'api.telegram.org') {
      const operation = url.pathname.split('/').at(-1);
      assert.ok(['sendMessage', 'answerCallbackQuery'].includes(operation));
      if (operation === 'sendMessage') messages.push(JSON.parse(options.body));
      return Response.json({ ok: true, result: { message_id: 7 } });
    }
    assert.fail(`Forbidden network destination: ${url.hostname}`);
  };

  try {
    // The safe pilot checks one existing card and client-info, never the
    // statement, the binding journal, or a fiscal provider.
    process.env.MIVA_MONOBANK_PREPAYMENT = 'check';
    delete process.env.TELEGRAM_OPERATOR_CHAT_IDS;
    process.env.TELEGRAM_CHAT_IDS = '42,99';
    assert.match((await say(`/mono_status ${ORDER_A}`)).text, /Ваш Telegram ID: <code>42<\/code>/u);
    assert.match((await say('/mono_status', { id: 99, type: 'private' }, { id: 99, is_bot: false })).text,
      /Ваш Telegram ID: <code>99<\/code>/u);
    assert.doesNotMatch((await say(`/mono_status ${ORDER_A}`, { id: 99, type: 'group' },
      { id: 99, is_bot: false })).text, /Ваш Telegram ID/u);
    assert.doesNotMatch((await say(`/mono_status ${ORDER_A}`, privateChat, { id: 99, is_bot: false })).text,
      /Ваш Telegram ID/u);
    process.env.TELEGRAM_CHAT_IDS = '42,-99';
    assert.match((await say(`/mono_status ${ORDER_A}`)).text, /лише в приватному/u);
    process.env.TELEGRAM_CHAT_IDS = '42,42';
    process.env.TELEGRAM_OPERATOR_CHAT_IDS = '';
    assert.match((await say(`/mono_status ${ORDER_A}`)).text, /лише в приватному/u);
    delete process.env.TELEGRAM_OPERATOR_CHAT_IDS;
    assert.equal(accountCalls(), 0);
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /ще не підключено/u);

    for (const invalid of ['', '42,99', ' 42', '+42', '-42', '042']) {
      process.env.MIVA_MONOBANK_OPERATOR_CHAT_ID = invalid;
      assert.match((await say(`/mono_status ${ORDER_A}`)).text, /Ваш Telegram ID: <code>42<\/code>/u);
    }
    process.env.TELEGRAM_CHAT_IDS = '42,99';
    process.env.MIVA_MONOBANK_OPERATOR_CHAT_ID = '77';
    const sentBeforeUnauthorised = messages.length;
    await say(`/mono_status ${ORDER_A}`, { id: 77, type: 'private' }, { id: 77, is_bot: false });
    assert.equal(messages.length, sentBeforeUnauthorised, 'a singular setting must not widen the webhook allowlist');
    process.env.MIVA_MONOBANK_OPERATOR_CHAT_ID = '99';
    assert.match((await say(`/mono_status ${ORDER_A}`)).text, /Ваш Telegram ID: <code>42<\/code>/u);
    assert.equal(accountCalls(), 0);
    assert.equal(bankCalls(), 0);
    assert.ok(calls.every(({ kind, key }) => kind === 'put' && key.startsWith('updates/')),
      'permission failures do not reach strong storage or bank');

    process.env.MIVA_MONOBANK_OPERATOR_CHAT_ID = '42';
    const absent = await say('/mono_status MISSING-CARD');
    assert.match(absent.text, /Сховище: картку не знайдено/u);
    assert.match(absent.text, /Рахунок ФОП не перевіряли/u);
    assert.equal(accountCalls(), 0);
    const checked = await say(`/mono_status ${ORDER_A}`);
    assert.match(checked.text, /Сховище: актуальну картку прочитано/u);
    assert.match(checked.text, /Monobank підтвердив гривневий рахунок/u);
    assert.match(checked.text, /Виписку не запитували, чеків не створювали/u);
    assert.equal(accountCalls(), 1);
    assert.equal(bankCalls(), 0);
    assert.ok(calls.filter(({ kind }) => kind === 'put').every(({ key }) => key.startsWith('updates/')));
    calls.length = 0;

    // Both named operators retain the normal private-chat and webhook checks.
    process.env.TELEGRAM_CHAT_IDS = '42,99,77,-99';
    const askAs = (id, type = 'private', sender = id, isBot = false) =>
      say(`/mono_status ${ORDER_A}`, { id, type }, { id: sender, is_bot: isBot });
    for (const invalid of ['', '42', '42,42', '42,99,77', '42,-99', '42,+99', '42,099', '42, 99', '42,99\n']) {
      process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS = invalid;
      assert.match((await askAs(42)).text, /цей чат ще не має окремого доступу/iu);
    }
    assert.equal(accountCalls(), 0, 'malformed pair must block even the configured singular operator');

    process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS = '42,99';
    assert.match((await askAs(77)).text, /цей чат ще не має окремого доступу/iu);
    for (const result of [await askAs(-99, 'group', 99), await askAs(42, 'private', 99),
      await askAs(99, 'private', 99, true)]) {
      assert.match(result.text, /лише в приватному/u);
      assert.doesNotMatch(result.text, /Ваш Telegram ID/u);
    }
    process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS = '42,88';
    const sentBeforeOutsidePair = messages.length;
    await askAs(88);
    assert.equal(messages.length, sentBeforeOutsidePair, 'the pair must never widen the webhook allowlist');
    assert.equal(accountCalls(), 0);

    process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS = '42,99';
    for (const id of [42, 99]) {
      const { chat_id, text } = await askAs(id);
      assert.equal(String(chat_id), String(id));
      assert.match(text, /Сховище: актуальну картку прочитано/u);
      assert.match(text, /Monobank підтвердив гривневий рахунок/u);
      assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`, { id, type: 'private' },
        { id, is_bot: false })).text, /ще не підключено/u);
    }
    assert.equal(accountCalls(), 2);
    assert.equal(bankCalls(), 0, 'check mode must not read the statement for either operator');
    assert.equal(orderWrites(), 0);
    delete process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS;
    calls.length = 0;

    process.env.MIVA_MONOBANK_PREPAYMENT = 'enabled';
    process.env.TELEGRAM_OPERATOR_CHAT_IDS = '42,99';

    const wrongPrivatelyAllowed = await say(`/mono_status ${ORDER_A}`, { id: 99, type: 'private' },
      { id: 99, is_bot: false });
    assert.match(wrongPrivatelyAllowed.text, /лише в приватному/u);
    assert.doesNotMatch(wrongPrivatelyAllowed.text, /Ваш Telegram ID/u);
    assert.equal(accountCalls(), 0);

    const card = await say(`/order ${ORDER_A}`);
    assert.ok(card.reply_markup.inline_keyboard.flat().some(({ callback_data }) => callback_data === `mono_verify:${ORDER_A}`));
    await handler(evt({ callback_query: { id: 'synthetic', from: operator, data: `mono_verify:${ORDER_A}`,
      message: { chat: privateChat, message_id: 7 } } }));
    assert.match(messages.at(-1).text, /Звірте платника й призначення/u);
    assert.match(messages.at(-1).text, /до 3 діб до створення картки/u);
    assert.equal(bankCalls(), 0);

    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`, { id: 99, type: 'group' })).text, /лише в приватному/u);
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`, privateChat, { id: 777, is_bot: false })).text, /лише в приватному/u);
    assert.equal(bankCalls(), 0);

    process.env.MONOBANK_STATEMENT_TOKEN = process.env.MONOBANK_TOKEN;
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /ще не підключено/u);
    assert.equal(bankCalls(), 0);
    process.env.MONOBANK_STATEMENT_TOKEN = BANK_TOKEN;
    assert.equal(accountCalls(), 0);

    process.env.MONOBANK_STATEMENT_ACCOUNT_ID = 'wrong-opaque-id';
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /Налаштування рахунку ФОП не збігаються/u);
    assert.equal(accountCalls(), 1);
    assert.equal(bankCalls(), 0);
    delete process.env.MONOBANK_STATEMENT_ACCOUNT_ID;

    bankAmount = 19999;
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /не збігається/u);
    assert.equal([...records.keys()].filter((key) => key.startsWith('prepayments/')).length, 0);
    bankAmount = 20000;

    // Keep diagnostic mode and permit only the selected real-test card for one hour.
    process.env.MIVA_MONOBANK_PREPAYMENT = 'check';
    const activePilot = `${ORDER_A}@${new Date(Date.now() - 1000).toISOString()}`;
    const expiredPilot = `${ORDER_A}@${new Date(Date.now() - 60 * 60 * 1000 - 1000).toISOString()}`;
    const beforePilotAccounts = accountCalls();
    const beforePilotStatements = bankCalls();
    for (const invalid of ['', `${ORDER_A}@tomorrow`, `${activePilot}@extra`, expiredPilot,
      `${ORDER_A}@${new Date(Date.now() + 60 * 1000).toISOString()}`]) {
      process.env.MIVA_MONOBANK_PILOT = invalid;
      assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /ще не підключено/u);
    }
    process.env.MIVA_MONOBANK_PILOT = activePilot;
    assert.match((await say(`/mono ${ORDER_B} ${BANK_REF}`)).text, /ще не підключено/u);
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`, { id: 99, type: 'group' })).text, /лише в приватному/u);
    assert.equal(accountCalls(), beforePilotAccounts);
    assert.equal(bankCalls(), beforePilotStatements);

    onStatement = () => { process.env.MIVA_MONOBANK_PILOT = expiredPilot; };
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /Час тестової звірки минув\. Платіж не прив’язували/u);
    assert.equal([...records.keys()].filter((key) => key.startsWith('prepayments/')).length, 0);
    onStatement = () => {};
    calls.length = 0;
    process.env.MIVA_MONOBANK_PILOT = activePilot;

    const bound = await say(`/mono ${ORDER_A} ${BANK_REF}`);
    assert.match(bound.text, /Платіж звірено й прив’язано/u);
    assert.match(bound.text, /Чеки не створювалися/u);
    assert.match(bound.text, /можна додати ТТН/u);
    assert.equal(orderWrites(), 0);
    assert.equal(JSON.parse(records.get(orderKey(ORDER_A)).data).prepaymentTransactionId, '');
    let payments = bankCalls();
    assert.match((await say(`/mono ${ORDER_A} unknown-reference`)).text, /Новий номер не перевіряли/u);
    process.env.MIVA_MONOBANK_PILOT = expiredPilot;
    assert.match((await say(`/order ${ORDER_A}`)).text, /звірено з випискою/u);
    assert.doesNotMatch((await say(`/order ${ORDER_A}`, { id: 99, type: 'group' })).text, /звірено з випискою/u);
    assert.match((await say(`/mono ${ORDER_A} ${BANK_REF}`)).text, /ще не підключено/u);
    assert.equal(bankCalls(), payments);
    assert.equal(accountCalls(), 1);

    process.env.MIVA_MONOBANK_PREPAYMENT = 'enabled';
    assert.match((await say(`/mono ${ORDER_B} ${BANK_ID}`)).text, /уже використано/u);
    assert.equal(bankCalls(), ++payments);
    assert.doesNotMatch((await say(`/order ${ORDER_B}`)).text, /звірено з випискою/u);
    assert.equal([...records.keys()].filter((key) => key.includes('/credits/')).length, 1);
    assert.equal([...records.keys()].filter((key) => key.includes('/orders/') && key.startsWith('prepayments/')).length, 1);
    // An ordinary full-card write must not erase the binding. The same row
    // can acquire a TTN without re-reading or re-crediting the bank operation.
    const shipped = JSON.parse(records.get(orderKey(ORDER_A)).data);
    shipped.ttn = '20450000000000';
    records.set(orderKey(ORDER_A), { data: JSON.stringify(shipped), etag: 'after-shipping' });
    const refreshed = await say(`/order ${ORDER_A}`);
    assert.match(refreshed.text, /звірено з випискою/u);
    assert.match(refreshed.text, /ТТН: 20450000000000/u);
    assert.equal(bankCalls(), payments);
    const binding = await createMonobankPrepaymentStore({
      lambdaEvent: evt({}),
      applyVerifiedCredit: applyVerifiedMonobankCredit
    }).readVerifiedMonobankPrepayment(ORDER_A, shipped);
    assert.equal(binding.kind, 'bound');
    assert.equal(binding.order.prepaymentReceivedAt, new Date(creditReceived * 1000).toISOString());
    const payload = JSON.stringify(messages);
    for (const secret of [BANK_ID, BANK_REF, BANK_TOKEN, SITE_BLOBS_TOKEN, 'synthetic private bank detail',
      BANK_ACCOUNT, FOP_IBAN, FOP_IBAN_FINGERPRINT]) {
      assert.ok(!payload.includes(secret));
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
