import { getStore } from '@netlify/blobs';
import { isIP } from 'node:net';
import { parseUniqueJson } from './parse-unique-json.js';

const STORE = 'miva-instagram-orders';
const PREFIX = 'actions/checkbox-delivery';
const NETLIFY_API = 'https://api.netlify.com';
const TTN = /^[0-9]{14}$/u;
const ORDER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/u;
const SITE_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ATTEMPT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ETAG = /^(?:"[A-Za-z0-9._:+/=-]{1,160}"|[A-Za-z0-9._:+/=-]{1,160})$/u;
const BEARER = /^[A-Za-z0-9._~+\/-]+={0,2}$/u;
const SIGNED_ACCEPT = 'application/json;type=signed-url';
const SIGNING_HEADERS = new Set(['authorization', 'accept', 'netlify-blobs-metadata']);
const SIGNED_HEADERS = new Set(['cache-control', 'if-match', 'if-none-match', 'x-amz-meta-user']);
const SIGNED_LIMIT = 8192;
const RECORD_LIMIT = 2048;
const key = (ttn) => `${PREFIX}/${ttn}.json`;
const outcome = (kind, extra = {}) => Object.freeze({ kind, ...extra });
const invalid = () => new Error('Checkbox Delivery journal unverified');
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const matches = (value, pattern) => typeof value === 'string' && !/\s/u.test(value) && pattern.test(value);

function isoTimestamp(value) {
  const ms = typeof value === 'string' && value.length === 24 ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 && new Date(ms).toISOString() === value ? ms : null;
}

function validateRecord(value, ttn) {
  if (!plain(value)) throw invalid();
  const { version, state, ttn: recordTtn, orderId, attemptId, startedAt, createdAt, projectId } = value;
  const started = isoTimestamp(startedAt);
  if (version !== 1 || recordTtn !== ttn || !matches(recordTtn, TTN) || !matches(orderId, ORDER) ||
      !matches(attemptId, ATTEMPT) || started === null) throw invalid();
  const base = { version, state, ttn, orderId, attemptId, startedAt };
  if (state === 'unknown' && Object.keys(value).length === Object.keys(base).length) return Object.freeze(base);
  const created = isoTimestamp(createdAt);
  if (state === 'created' && Object.keys(value).length === Object.keys(base).length + 2 && matches(projectId, UUID) &&
      created !== null && created >= started) return Object.freeze({ ...base, projectId, createdAt });
  throw invalid();
}

function runtimeIdentity(event) {
  const siteID = event?.headers?.['x-nf-site-id'];
  const blobs = event?.blobs;
  if (!matches(siteID, SITE_ID) || typeof blobs !== 'string' || blobs.length > 16384 ||
      !matches(blobs, /^[A-Za-z0-9+/]+={0,2}$/u)) throw invalid();
  const binary = Buffer.from(blobs, 'base64');
  if (binary.toString('base64').replace(/=+$/u, '') !== blobs.replace(/=+$/u, '')) throw invalid();
  const runtime = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(binary));
  if (!plain(runtime) || !matches(runtime.token, BEARER) || runtime.token.length > 8192) throw invalid();
  // Use only the platform-injected site and bearer. The runtime default edge
  // can be cached; explicit identity selects the documented signed API path.
  return { siteID, token: runtime.token };
}

function signedUrl(body) {
  const parsed = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (!plain(parsed) || typeof parsed.url !== 'string' || parsed.url.length > SIGNED_LIMIT ||
      /[\u0000-\u0020\u007f]/u.test(parsed.url)) throw invalid();
  const target = new URL(parsed.url);
  if (target.protocol !== 'https:' || target.username || target.password || target.port || target.hash ||
      !target.hostname.includes('.') || target.hostname.endsWith('.') ||
      isIP(target.hostname.replace(/[\[\]]/gu, '')) ||
      /(?:^|\.)(?:localhost|local|internal|intranet|onion|invalid|test)$/iu.test(target.hostname)) throw invalid();
  return target.href;
}

function stopBody(response) {
  try { if (response?.body && !response.body.locked) void Promise.resolve(response.body.cancel()).catch(() => {}); } catch {}
}

// 10.7.x set() reports modified:true for every non-412 conditional response.
// Validate the transport itself, never follow redirects, and latch ambiguity so
// the SDK cannot retry a network operation after an uncertain result.
function makeIo({ ttn, fetchImpl, storeFactory, lambdaEvent, timeoutMs }) {
  const runtime = runtimeIdentity(lambdaEvent);
  const path = key(ttn);
  const signingPath = `${NETLIFY_API}/api/v1/blobs/${runtime.siteID}/site:${STORE}/${path}`;
  const limitAt = performance.now() + timeoutMs;
  let op; let failed = false;
  const sentinel = () => new Response(null, { status: 412 });
  const guardedFetch = async (target, init = {}) => {
    if (failed) return sentinel();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const inherited = init.signal;
    let response; let reader; let timer;
    try {
      const remaining = limitAt - performance.now();
      if (remaining <= 0 || !op || op.stage > 1 || inherited?.aborted) throw invalid();
      const url = new URL(typeof target === 'string' ? target : target?.url);
      const method = String(init.method || 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      const signing = op.stage === 0;
      const supported = signing ? SIGNING_HEADERS : SIGNED_HEADERS;
      if (method !== op.method || [...headers.keys()].some(name => !supported.has(name))) throw invalid();
      if (signing) {
        if (url.href !== signingPath || headers.get('authorization') !== `Bearer ${runtime.token}` ||
            headers.get('accept') !== SIGNED_ACCEPT || init.body != null) throw invalid();
      } else {
        if (url.href !== op.signedUrl || init.body !== op.text ||
            headers.get('if-none-match') !== (op.onlyIfNew ? '*' : null) ||
            headers.get('if-match') !== (op.onlyIfMatch ?? null)) throw invalid();
      }
      op.stage += 1;
      inherited?.addEventListener('abort', abort, { once: true });
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(invalid()); }, Math.ceil(remaining));
      });
      const pending = Promise.resolve().then(() =>
        fetchImpl(target, { ...init, credentials: 'omit', redirect: 'error', signal: controller.signal }));
      void pending.then(late => { if (controller.signal.aborted) stopBody(late); }, () => {});
      response = await Promise.race([pending, deadline]);
      const expected = signing ? [200] : method === 'GET' ? [200, 404] : [200, 201, 204, 412];
      if (controller.signal.aborted || response?.redirected || !expected.includes(response?.status)) throw invalid();
      if (!signing) op.status = response.status;
      if (!signing && (method === 'PUT' || response.status === 404)) {
        stopBody(response);
        return new Response(null, { status: response.status, headers: response.headers });
      }
      const limit = signing ? SIGNED_LIMIT : RECORD_LIMIT;
      const declared = response.headers.get('content-length');
      if (!response.body || (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit))) throw invalid();
      reader = response.body.getReader();
      const parts = []; let size = 0;
      while (true) {
        const chunk = await Promise.race([reader.read(), deadline]);
        if (chunk.done) break;
        if (controller.signal.aborted || !(chunk.value instanceof Uint8Array) || parts.length >= 128) throw invalid();
        size += chunk.value.byteLength;
        if (size > limit) throw invalid();
        parts.push(chunk.value);
      }
      const body = Buffer.concat(parts, size);
      if (signing) op.signedUrl = signedUrl(body);
      return new Response(body, { status: response.status, headers: response.headers });
    } catch {
      failed = true;
      controller.abort();
      return sentinel();
    } finally {
      clearTimeout(timer);
      inherited?.removeEventListener('abort', abort);
      if (reader) {
        try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
        try { reader.releaseLock(); } catch {}
      } else if (failed) stopBody(response);
    }
  };
  const store = storeFactory({ name: STORE, consistency: 'strong', fetch: guardedFetch, ...runtime, apiURL: NETLIFY_API });
  async function run(method, args, request) {
    if (failed || op || performance.now() >= limitAt) throw invalid();
    op = { stage: 0, method, ...args };
    try {
      const result = await request();
      if (failed || op.stage !== 2 || !op.status) throw invalid();
      return { result, status: op.status };
    } finally {
      op = undefined;
    }
  }
  async function get() {
    const { result, status } = await run('GET', {}, () => store.getWithMetadata(path, { type: 'text', consistency: 'strong' }));
    if (status === 404 && result === null) return null;
    if (status !== 200 || !matches(result?.etag, ETAG) || typeof result.data !== 'string' ||
        Buffer.byteLength(result.data) > RECORD_LIMIT) throw invalid();
    return { record: validateRecord(parseUniqueJson(result.data), ttn), etag: result.etag, text: result.data };
  }
  async function put(record, condition) {
    const text = JSON.stringify(record);
    const { result, status } = await run('PUT', { text, ...condition }, () =>
      store.set(path, text, { ...condition, metadata: { contentType: 'application/json' } }));
    if (status === 412 && result?.modified === false) return null;
    if (status === 412 || result?.modified !== true || !matches(result.etag, ETAG)) throw invalid();
    const readBack = await get();
    if (!readBack || readBack.etag !== result.etag || readBack.text !== text) throw invalid();
    return readBack.etag;
  }
  return { get, put };
}

/**
 * An unknown record is written and verified BEFORE any request reaches
 * Checkbox. Neither a timeout nor a lost response permits another attempt.
 * The journal cannot release a claim, expire it, issue a receipt, or send SMS.
 */
export function createCheckboxDeliveryAttemptStore({ lambdaEvent, fetchImpl = globalThis.fetch,
  storeFactory = getStore, timeoutMs = 4000 } = {}) {
  function io(ttn) {
    if (!matches(ttn, TTN) || typeof fetchImpl !== 'function' || typeof storeFactory !== 'function' ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw invalid();
    return makeIo({ ttn, fetchImpl, storeFactory, lambdaEvent, timeoutMs });
  }
  return Object.freeze({
    async claim(input = {}) {
      try {
        const { ttn, orderId, attemptId, startedAt } = input;
        const record = validateRecord({ version: 1, state: 'unknown', ttn, orderId, attemptId, startedAt }, ttn);
        const etag = await io(ttn).put(record, { onlyIfNew: true });
        return etag ? outcome('claimed', { etag }) : outcome('already_claimed');
      } catch {
        return outcome('claim_unverified');
      }
    },
    async read(ttn) {
      try {
        const value = await io(ttn).get();
        return value ? outcome('record', { record: value.record }) : outcome('absent');
      } catch {
        return outcome('unverified');
      }
    },
    async confirmCreated(input = {}) {
      try {
        const { ttn, orderId, attemptId, etag, projectId, createdAt } = input;
        if (!matches(orderId, ORDER) || !matches(attemptId, ATTEMPT) || !matches(etag, ETAG) ||
            !matches(projectId, UUID) || isoTimestamp(createdAt) === null) throw invalid();
        const scope = io(ttn);
        const current = await scope.get();
        if (current?.record?.state !== 'unknown' || current.etag !== etag ||
            current.record.orderId !== orderId || current.record.attemptId !== attemptId) throw invalid();
        const record = validateRecord({ ...current.record, state: 'created', projectId, createdAt }, ttn);
        if (!await scope.put(record, { onlyIfMatch: etag })) throw invalid();
        return outcome('created', { record });
      } catch {
        return outcome('unverified');
      }
    }
  });
}
