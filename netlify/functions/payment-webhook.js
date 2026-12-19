import crypto from 'node:crypto';
import { connectOrderStore } from '../lib/order-store.js';
import { applyPayment } from '../lib/site-orders.js';
import { db, operators, sendOnce } from '../lib/ops-store.js';
import { telegramClient } from '../lib/telegram-client.js';

let cachedPublicKey = null;

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(body)
  };
}

async function getMonobankPublicKey(token) {
  if (cachedPublicKey) return cachedPublicKey;

  const keyResponse = await fetch('https://api.monobank.ua/api/merchant/pubkey', {
    headers: { 'X-Token': token }
  });

  if (!keyResponse.ok) {
    throw new Error('Unable to load Monobank public key');
  }

  const data = await keyResponse.json();
  if (!data.key) {
    throw new Error('Monobank public key is missing');
  }

  cachedPublicKey = Buffer.from(data.key, 'base64').toString('utf8');
  return cachedPublicKey;
}

async function verifySignature(body, signature, token) {
  if (!body || !signature) return false;

  const publicKey = await getMonobankPublicKey(token);
  const verifier = crypto.createVerify('SHA256');
  verifier.update(body, 'utf8');
  verifier.end();
  return verifier.verify(publicKey, Buffer.from(signature, 'base64'));
}

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return response(405, { error: 'Method not allowed' });
  }

  const monobankToken = process.env.MONOBANK_TOKEN;
  if (!monobankToken) {
    console.error('MONOBANK_TOKEN is not configured');
    return response(500, { error: 'Webhook is not configured' });
  }

  try {
    const signature = event.headers?.['x-sign'] || event.headers?.['X-Sign'];
    const isAuthentic = await verifySignature(event.body, signature, monobankToken);

    if (!isAuthentic) {
      console.warn('Rejected Monobank webhook with invalid signature');
      return response(401, { error: 'Invalid signature' });
    }

    const webhookData = JSON.parse(event.body || '{}');
    const { invoiceId, status, reference, modifiedDate } = webhookData;

    if (!invoiceId || !status) {
      return response(400, { error: 'Invalid webhook payload' });
    }

    if (/^MIVA-\d{13}-[a-f0-9]{10,20}$/.test(reference) && modifiedDate) {
      connectOrderStore(event);
      const store = db(event);
      const order = await applyPayment(store, webhookData);
      if (!order) return response(503, { error: 'Invoice not matched' });
      const label = { success: '✅ Оплату підтверджено', reversed: '↩️ Платіж повернено',
        review: '⚠️ Сума відрізняється, звірте платіж', failure: '⚠️ Оплата не пройшла' }[order.status];
      if (label) {
        const bot = telegramClient(process.env.TELEGRAM_BOT_TOKEN);
        await Promise.all(operators().map(chat => sendOnce(store, bot, chat,
          'payment:' + invoiceId + ':' + order.status,
          label + ' · сайт · ' + order.id + '\nЗамовлення: ' + order.totalAmount + ' грн',
          { reply_markup: { inline_keyboard: [[{ text: 'Відкрити', callback_data: 'ops:' + order.id }]] } })));
      }
    }
    return response(200, { received: true });
  } catch (error) {
    console.error('Monobank webhook processing failed');
    return response(500, { error: 'Webhook processing failed' });
  }
};
