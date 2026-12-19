import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { change, digest, operators } from './ops-store.js';

export function allowed(id, env = process.env) {
  return !!env.MIVA_MONOBANK_OPERATOR_CHAT_IDS && operators(env).includes(id);
}
const mac = (key, value) => createHmac('sha256',key).update(value).digest();
function same(a,b) {
  return a.length === b.length && timingSafeEqual(a,b);
}

// Telegram Mini Apps: verify the entire original query before trusting user.
export function identify(raw, env, now) {
  if (!env.TELEGRAM_BOT_TOKEN || typeof raw !== 'string') return null;
  const query = new URLSearchParams(raw);
  if (new Set(query.keys()).size !== [...query.keys()].length) return null;
  const hash = query.get('hash');
  if (!/^[a-f0-9]{64}$/.test(hash)) return null;
  query.delete('hash');
  query.sort();
  const data = [...query].map(([key,value]) => key + '=' + value).join('\n');
  const secret = mac('WebAppData',env.TELEGRAM_BOT_TOKEN);
  if (!same(mac(secret,data),Buffer.from(hash,'hex'))) return null;
  const age = now - Number(query.get('auth_date')) * 1000;
  if (!Number.isFinite(age) || age < -30000 || age > 300000) return null;
  try {
    const user = JSON.parse(query.get('user'));
    if (!user?.is_bot && Number.isSafeInteger(user?.id) && allowed(String(user.id),env)) return String(user.id);
  } catch { /* malformed identity */ }
  return null;
}

// Keep browser and Mini App sessions separate. A browser cannot grant access.
export function session(id, via, env, now) {
  const expires = now + 3600000;
  const data = [id,via,expires].join('.');
  return { expires, token:data + '.' + mac(env.TELEGRAM_BOT_TOKEN,'miva-hub:v1:' + data).toString('hex') };
}
export function verify(token, env, now) {
  if (!env.TELEGRAM_BOT_TOKEN || typeof token !== 'string') return null;
  const [id,via,expires,hash,...rest] = token.split('.');
  if (rest.length || !['tg','web'].includes(via) || !allowed(id,env) || !/^\d{13}$/.test(expires)
      || Number(expires) <= now || !/^[a-f0-9]{64}$/.test(hash)) return null;
  const expected = mac(env.TELEGRAM_BOT_TOKEN,'miva-hub:v1:' + [id,via,expires].join('.'));
  return same(expected,Buffer.from(hash,'hex')) ? {id,via} : null;
}

const pairKey = id => 'ops/hub/pair/' + id;
export async function makeCode(store,id,now) {
  const code = randomBytes(16).toString('hex');
  const expires = now + 90000;
  await change(store,pairKey(id),() => ({ hash:digest(code),expires }));
  return {code,expires};
}

export async function redeem(store,code,env,now) {
  if (typeof code !== 'string' || !/^[a-f0-9]{32}$/.test(code)) return null;
  for (const id of operators(env)) {
    if (!allowed(id,env)) continue;
    const result = await change(store,pairKey(id),old =>
      old?.expires > now && old.hash === digest(code) ? {spent:true} : null);
    if (result.changed) return id;
  }
  return null;
}
