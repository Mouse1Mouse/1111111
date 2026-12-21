import { connectOrderStore } from '../lib/order-store.js';
import { db } from '../lib/ops-store.js';
import { watchSubmission } from '../lib/site-order-watch.js';

export async function handler(event) {
  if (process.env.CONTEXT && process.env.CONTEXT !== 'production') return { statusCode: 204, body: '' };
  try {
    connectOrderStore(event);
    const queued = await watchSubmission(db(event), JSON.parse(event.body).payload);
    if (!queued) console.warn('site_form_watch_ignored');
    return { statusCode: 204, body: '' };
  } catch {
    console.error('site_form_watch_unavailable');
    return { statusCode: 500, body: 'Unable to track form' };
  }
}
