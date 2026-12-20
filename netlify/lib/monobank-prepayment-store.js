import { getStore } from '@netlify/blobs';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { exactKopecks } from './exact-kopecks.js';
import { parseUniqueJson } from './parse-unique-json.js';

const STORE = 'miva-instagram-orders';
const NAMESPACE = 'prepayments/monobank/v1';
const ORDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const ID = /^[A-Za-z0-9_+/-][A-Za-z0-9_.:/+=-]{0,119}$/;
const REVIEWER = /^[0-9]{1,20}$/;
const CANDIDATE_ACTOR = /^[1-9][0-9]{0,19}$/;
const CANDIDATE_NONCE = /^[A-Za-z0-9_-]{22}$/;
export const MONOBANK_CANDIDATE_TTL_MS = 5 * 60 * 1000;
const ETAG = /^(?:"[A-Za-z0-9._:+/=-]{1,160}"|[A-Za-z0-9._:+/=-]{1,160})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MAX_BYTES = 256 * 1024;
const MAX_SIGNED_RESPONSE = 16 * 1024;
const NETLIFY_API = 'https://api.netlify.com';
const SITE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RUNTIME_BEARER = /^[A-Za-z0-9._~+\/-]+={0,2}$/;
const SIGNED_ACCEPT = 'application/json;type=signed-url';
const SIGNING_HEADERS = new Set(['authorization', 'accept', 'netlify-blobs-metadata']);
const SIGNED_HEADERS = new Set(['cache-control', 'if-match', 'if-none-match', 'x-amz-meta-user']);
const invalid = () => new Error('Monobank prepayment storage unverified');
const simple = (kind) => Object.freeze({ kind });
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const key = (v, pattern) => typeof v === 'string' && v.length <= 162 && !/\s/.test(v) && pattern.test(v);
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const orderKey = (id) => `orders/${id}.json`;
const sideKey = (id) => `${NAMESPACE}/orders/${id}.json`;
const creditKey = (hash) => `${NAMESPACE}/credits/${hash}.json`;
const candidateKey = (id, actor) => `${NAMESPACE}/candidates/${id}-${actor}.json`;
const cardCandidateKey = (id, actor) => `${NAMESPACE}/card-candidates/${id}-${actor}.json`;

function timestamp(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString().replace('.000Z', 'Z') === v.replace('.000Z', 'Z') ? ms : null;
}

function checkedEvidence(e, orderId) {
  if (!plain(e)) throw invalid();
  const { orderId: id, accountId, transactionId, amountKopecks, currency, direction, status, source,
    confirmed, receivedAt, verifiedAt, reviewedBy } = e;
  const received = timestamp(receivedAt);
  const verified = timestamp(verifiedAt);
  if (id !== orderId || !key(accountId, ID) || !key(transactionId, ID) ||
      !key(reviewedBy, REVIEWER) || !Number.isSafeInteger(amountKopecks) || amountKopecks <= 0 ||
      currency !== 'UAH' || direction !== 'credit' || status !== 'completed' || source !== 'monobank_iban' ||
      confirmed !== true || received === null || verified === null || verified < received) throw invalid();
  return Object.freeze({ orderId, accountId, transactionId, amountKopecks, currency, direction, status,
    source, confirmed, receivedAt, verifiedAt, reviewedBy });
}

function canonicalTimestamp(value) {
  const parsed = timestamp(value);
  return parsed !== null && parsed > 0 && new Date(parsed).toISOString() === value ? parsed : null;
}

function checkedCandidate(input, card) {
  if (!plain(input) || (card && Object.hasOwn(input, 'pilotStartedAt'))) return null;
  const { orderId, reviewedBy, nonce, pilotStartedAt, createdAt, expectedEtag, accountId,
    transactionId, amountKopecks, receivedAt } = input;
  const opened = canonicalTimestamp(pilotStartedAt);
  const created = canonicalTimestamp(createdAt);
  const received = canonicalTimestamp(receivedAt);
  if (!key(orderId, ORDER) || !key(reviewedBy, CANDIDATE_ACTOR) || !key(nonce, CANDIDATE_NONCE) ||
      !key(expectedEtag, ETAG) || !key(accountId, ID) || accountId === '0' || !key(transactionId, ID) ||
      !Number.isSafeInteger(amountKopecks) || amountKopecks <= 0 || created === null ||
      (!card && (opened === null || created < opened)) ||
      received === null || received > created || received % 1000 !== 0) return null;
  return Object.freeze({ orderId, reviewedBy, nonce, ...(card ? {} : { pilotStartedAt }), createdAt, expectedEtag, accountId,
    transactionId, amountKopecks, receivedAt });
}

function financialIdentity(order, id, amountKopecks) {
  if (!plain(order) || order.id !== id || timestamp(order.createdAt) === null) throw invalid();
  const total = exactKopecks(order.totalAmount);
  const advance = exactKopecks(order.prepaymentAmount);
  const cod = exactKopecks(order.codAmount);
  if (total === null || total <= 0 || advance !== amountKopecks || advance <= 0 || cod === null ||
      BigInt(advance) + BigInt(cod) !== BigInt(total)) throw invalid();
  const identity = [order.source, order.customerOrderNumber, order.customerName, order.phone, order.instagramHandle];
  if (identity.some(v => v != null && (typeof v !== 'string' || v.length > 200))) throw invalid();
  // Only the hash is retained in the sidecar. A same-price change of buyer
  // does not inherit payment evidence, but adding a TTN or updating status can.
  return digest(['monobank-order-v1', id, order.createdAt, total, advance, cod, identity]);
}

function claimRecord(id, evidence, basis, attemptId) {
  return { version: 1, attemptId, orderId: id, basis,
    credit: digest(['monobank-credit-v1', evidence.accountId, evidence.transactionId]),
    observation: digest(['monobank-evidence-v1', evidence]) };
}

function stopBody(response) {
  try { if (response?.body && !response.body.locked) void Promise.resolve(response.body.cancel()).catch(() => {}); } catch {}
}

function readLambdaIdentity(event) {
  // Read only platform-injected metadata from the original function event.
  // Unlike connectLambda, explicit identity selects the SDK's API path with
  // strong consistency, without altering the legacy store's environment.
  const { headers, blobs } = event ?? {};
  const siteID = headers?.['x-nf-site-id'];
  if (!key(siteID, SITE_ID) || typeof blobs !== 'string' || blobs.length > 16 * 1024 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(blobs)) throw invalid();
  const bytes = Buffer.from(blobs, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== blobs.replace(/=+$/, '')) throw invalid();
  const context = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!plain(context) || typeof context.token !== 'string' || context.token.length > 8192 ||
      /\s/.test(context.token) || !RUNTIME_BEARER.test(context.token)) throw invalid();
  const edge = typeof context.url === 'string' && new URL(context.url);
  if (!edge || edge.protocol !== 'https:' || edge.username || edge.password) throw invalid();
  return { siteID, token: context.token };
}

function verifiedSignedUrl(body) {
  const data = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (!plain(data) || typeof data.url !== 'string' || data.url.length > 8192 || /[\u0000-\u0020\u007f]/.test(data.url)) {
    throw invalid();
  }
  const url = new URL(data.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !url.hostname.includes('.') || url.hostname.endsWith('.') || isIP(url.hostname.replace(/[\[\]]/g, '')) ||
      /(?:^|\.)(?:localhost|local|internal|intranet|onion|invalid|test)$/i.test(url.hostname)) throw invalid();
  return url.href;
}

/** Use the installed SDK, but do not let an HTTP error become modified=true
 * for its 10.7.x conditional PUT implementation. Reject redirects and latch
 * transport errors so SDK automatic retries cannot hit the network again. */
function createScope(storeFactory, fetchImpl, timeoutMs, uncachedEdgeURL, lambdaEvent) {
  const lambda = !uncachedEdgeURL && lambdaEvent !== undefined ? readLambdaIdentity(lambdaEvent) : null;
  const uncachedOrigin = uncachedEdgeURL ? new URL(uncachedEdgeURL).origin : null;
  let failed = false;
  let operation;
  const failedResponse = () => new Response(null, { status: 412 });
  const guardedFetch = async (input, init = {}) => {
    if (failed) return failedResponse();
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timer; let reader; let response;
    try {
      const method = String(init.method || 'GET').toUpperCase();
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (url.protocol !== 'https:' || url.username || url.password || !['GET', 'PUT'].includes(method) ||
          init.signal?.aborted || typeof fetchImpl !== 'function') throw invalid();
      let signing = false;
      if (uncachedOrigin && url.origin !== uncachedOrigin) throw invalid();
      if (lambda) {
        const headers = new Headers(init.headers);
        if (!operation || operation.method !== method || operation.finished) throw invalid();
        signing = !operation.requested;
        const supported = signing ? SIGNING_HEADERS : SIGNED_HEADERS;
        if ([...headers.keys()].some(name => !supported.has(name))) throw invalid();
        if (signing) {
          const route = `/api/v1/blobs/${lambda.siteID}/site:${STORE}/${operation.path}`;
          if (url.origin !== NETLIFY_API || url.pathname !== route || url.search || url.hash || init.body != null ||
              headers.get('authorization') !== `Bearer ${lambda.token}` || headers.get('accept') !== SIGNED_ACCEPT) throw invalid();
          operation.requested = true;
        } else {
          if (!operation.signedUrl || url.href !== operation.signedUrl) throw invalid();
          if (method === 'PUT') {
            if (init.body !== operation.text || headers.get('if-match') !== (operation.condition.onlyIfMatch ?? null) ||
                headers.get('if-none-match') !== (operation.condition.onlyIfNew ? '*' : null)) throw invalid();
          } else if (init.body != null) throw invalid();
          // A signed URL is used exactly once, with its original method; SDK
          // retries of the same URL are not allowed to hit the network.
          operation.finished = true;
        }
      }
      init.signal?.addEventListener('abort', abort, { once: true });
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(invalid()); }, timeoutMs);
      });
      const pending = Promise.resolve().then(() => fetchImpl(input,
        { ...init, credentials: 'omit', redirect: 'error', signal: controller.signal }));
      void pending.then(late => { if (controller.signal.aborted) stopBody(late); }, () => {});
      response = await Promise.race([pending, deadline]);
      const expectedStatus = signing ? [200] : method === 'GET' ? [200, 404] : [200, 201, 204, 412];
      if (controller.signal.aborted || response?.redirected || !expectedStatus.includes(response?.status)) {
        throw invalid();
      }
      if (signing && !response.body) throw invalid();
      if (response.status === 404 || response.status === 412 || !response.body) {
        stopBody(response);
        return new Response(null, { status: response.status, headers: response.headers });
      }
      const limit = signing ? MAX_SIGNED_RESPONSE : MAX_BYTES;
      const declared = response.headers.get('content-length');
      if (declared != null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw invalid();
      reader = response.body.getReader();
      const parts = []; let size = 0;
      while (true) {
        const part = await Promise.race([reader.read(), deadline]);
        if (part.done) break;
        if (controller.signal.aborted || !(part.value instanceof Uint8Array) || parts.length >= 1024) throw invalid();
        size += part.value.byteLength;
        if (size > limit) throw invalid();
        parts.push(part.value);
      }
      const bytes = Buffer.concat(parts, size);
      if (signing) operation.signedUrl = verifiedSignedUrl(bytes);
      return new Response(bytes, { status: response.status, headers: response.headers });
    } catch {
      failed = true;
      controller.abort();
      return failedResponse();
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', abort);
      if (reader) {
        try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
        try { reader.releaseLock(); } catch {}
      } else if (failed) stopBody(response);
    }
  };
  const store = storeFactory({ name: STORE, consistency: 'strong', fetch: guardedFetch,
    ...(lambda ? { ...lambda, apiURL: NETLIFY_API } : {}), ...(uncachedEdgeURL ? { uncachedEdgeURL } : {}) });
  async function runOperation(path, method, perform, details = {}) {
    if (!lambda) return perform();
    if (failed || operation) throw invalid();
    operation = { path, method, ...details };
    try {
      const result = await perform();
      if (failed || !operation.finished) throw invalid();
      return result;
    } finally { operation = undefined; }
  }
  async function get(path) {
    const r = await runOperation(path, 'GET', () => store.getWithMetadata(path, { type: 'text', consistency: 'strong' }));
    if (failed) throw invalid();
    if (r === null) return null;
    if (!r || !key(r.etag, ETAG) || typeof r.data !== 'string' || Buffer.byteLength(r.data) > MAX_BYTES) throw invalid();
    const data = parseUniqueJson(r.data);
    if (!plain(data)) throw invalid();
    return { data, text: r.data, etag: r.etag };
  }
  async function put(path, data, condition) {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > MAX_BYTES) throw invalid();
    // setJSON in the installed SDK drops conditional options. Check the
    // status-filtered acknowledgement, then strongly read exact written bytes.
    const ack = await runOperation(path, 'PUT', () =>
      store.set(path, text, { ...condition, metadata: { contentType: 'application/json' } }), { text, condition });
    if (failed) throw invalid();
    if (ack?.modified === false) return null;
    if (ack?.modified !== true || !key(ack.etag, ETAG)) throw invalid();
    const readBack = await get(path);
    if (!readBack || readBack.etag !== ack.etag || readBack.text !== text) throw invalid();
    return readBack;
  }
  return { get, put };
}

function matchingClaim(actual, expected) {
  return plain(actual) && Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([k, v]) => actual[k] === v);
}

/** Internal storage only. `applyVerifiedCredit` is the trusted pure order
 * transition and the caller independently verifies the bank credit. This code
 * calls only Netlify Blobs, never Monobank, Checkbox, or any message provider.
 * It introduces no release, auto-retry, or expiry of payment claims. Only
 * uncommitted candidate previews expire. Delete/restore of journal keys
 * outside this module, multi-store writers and bypasses remain unsafe.
 */
export function createMonobankPrepaymentStore({ fetchImpl = globalThis.fetch, storeFactory = getStore,
  applyVerifiedCredit, timeoutMs = 4000, uncachedEdgeURL, lambdaEvent } = {}) {
  if (typeof fetchImpl !== 'function' || typeof storeFactory !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw invalid();
  if (uncachedEdgeURL !== undefined) {
    // Must be the trusted host-provisioned strong Netlify edge, not any URL
    // obtained from an incoming operator/bank request. Legacy connectLambda
    // omits this field; never silently treat its ordinary edge as uncached.
    try {
      if (typeof uncachedEdgeURL !== 'string' || uncachedEdgeURL.length > 400) throw invalid();
      const url = new URL(uncachedEdgeURL);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw invalid();
    } catch { throw invalid(); }
  }
  const scope = () => createScope(storeFactory, fetchImpl, timeoutMs, uncachedEdgeURL, lambdaEvent);
  const isOrder = (record, id) => record?.data.id === id;
  function apply(order, e, basis) {
    if (typeof applyVerifiedCredit !== 'function') throw invalid();
    const updated = applyVerifiedCredit(structuredClone(order), e);
    if (financialIdentity(updated, e.orderId, e.amountKopecks) !== basis ||
        updated.prepaymentTransactionId !== e.transactionId || updated.prepaymentReceivedAt !== e.receivedAt ||
        exactKopecks(updated.prepaymentReceivedAmount) !== e.amountKopecks ||
        digest(checkedEvidence(updated.monobankPrepaymentEvidence, e.orderId)) !== digest(e)) throw invalid();
    return updated;
  }
  async function saveCandidate(input, card) {
    try {
      const candidate = checkedCandidate(input, card);
      if (!candidate) return simple('candidate_unavailable');
      const { orderId, reviewedBy, createdAt } = candidate;
      const path = (card ? cardCandidateKey : candidateKey)(orderId, reviewedBy);
      const io = scope();
      const current = await io.get(path);
      if (current) {
        const previous = checkedCandidate(current.data, card);
        // A delayed lookup cannot displace a newer preview, and a malformed
        // slot is never silently overwritten or used for confirmation.
        if (!previous || !matchingClaim(current.data, previous) || previous.orderId !== orderId ||
            previous.reviewedBy !== reviewedBy || canonicalTimestamp(previous.createdAt) >= canonicalTimestamp(createdAt)) {
          return simple('candidate_unavailable');
        }
      }
      const written = await io.put(path, candidate, current ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
      return simple(written ? 'saved' : 'candidate_unavailable');
    } catch { return simple('store_unverified'); }
  }
  async function readCandidate(input, card) {
    try {
      if (!plain(input) || (card && Object.hasOwn(input, 'pilotStartedAt'))) return simple('candidate_unavailable');
      const { orderId, reviewedBy, nonce, pilotStartedAt, now } = input;
      const opened = canonicalTimestamp(pilotStartedAt);
      const currentTime = canonicalTimestamp(now);
      if (!key(orderId, ORDER) || !key(reviewedBy, CANDIDATE_ACTOR) || !key(nonce, CANDIDATE_NONCE) ||
          currentTime === null || (!card && (opened === null || currentTime < opened))) {
        return simple('candidate_unavailable');
      }
      const found = await scope().get((card ? cardCandidateKey : candidateKey)(orderId, reviewedBy));
      const candidate = checkedCandidate(found?.data, card);
      if (!candidate || !matchingClaim(found.data, candidate) || candidate.orderId !== orderId ||
          candidate.reviewedBy !== reviewedBy || candidate.nonce !== nonce ||
          (!card && candidate.pilotStartedAt !== pilotStartedAt)) return simple('candidate_unavailable');
      const age = currentTime - canonicalTimestamp(candidate.createdAt);
      return age >= 0 && age < MONOBANK_CANDIDATE_TTL_MS
        ? Object.freeze({ kind: 'candidate', candidate }) : simple('candidate_unavailable');
    } catch { return simple('store_unverified'); }
  }
  return Object.freeze({
    async readOrder(id) {
      try {
        if (!key(id, ORDER)) return simple('invalid_order');
        const found = await scope().get(orderKey(id));
        if (!found) return simple('order_not_found');
        if (!isOrder(found, id)) throw invalid();
        return Object.freeze({ kind: 'found', order: found.data, etag: found.etag });
      } catch { return simple('store_unverified'); }
    },
    // Shared strong-order transport; this path does not call the bank or
    // alter statement bindings. Preserve a new carrier result only against
    // the exact canonical card that was approved before the carrier POST.
    async saveNewCheckboxWaybill({ order, expectedEtag } = {}) {
      try {
        const id = order?.id;
        const marker = order?.checkboxDeliveryIntent;
        const label = order?.novaPoshtaLabel;
        if (label !== undefined && (!plain(label) || label.ttn !== order.ttn || Object.keys(label).length !== 2 ||
            typeof label.text !== 'string' || !label.text.trim() || label.text.length > 36)) return simple('invalid_order');
        if (!key(id, ORDER) || !key(expectedEtag, ETAG) || !key(order.ttn, /^\d{14}$/u) ||
            !key(order.novaPoshtaRef, /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/u) ||
            canonicalTimestamp(order.novaPoshtaCreatedAt) === null || order.source !== 'instagram' ||
            order.prepaymentSource !== 'monobank_iban' || order.status !== 'awaiting_novapay' ||
            !order.prepaymentReceivedAt || exactKopecks(order.prepaymentReceivedAmount ?? order.prepaymentAmount) !==
            exactKopecks(order.prepaymentAmount) || order.monobankPrepaymentEvidence ||
            (marker && (marker.version !== 2 || marker.state !== 'linked_hold' || marker.orderId !== id ||
              marker.ttn !== order.ttn || marker.preparedAt !== order.novaPoshtaCreatedAt))) return simple('invalid_order');
        const io = scope();
        const before = await io.get(orderKey(id));
        if (!isOrder(before, id) || before.etag !== expectedEtag || before.data.ttn ||
            before.data.checkboxDeliveryIntent || before.data.receiptNumber || before.data.fiscalReceipt ||
            before.data.novaPayReceivedAt || before.data.closedAt || before.data.cancelledAt) return simple('order_revision_conflict');
        const allowed = new Set(['ttn', 'novaPoshtaRef', 'novaPoshtaDeliveryCost', 'novaPoshtaEstimatedDeliveryDate',
          'novaPoshtaCreatedAt', 'novaPoshtaLabel', 'checkboxDeliveryIntent', 'prepaymentReceivedAt', 'prepaymentReceivedAmount',
          'prepaymentTransactionId', 'updatedAt', 'status']);
        const keys = new Set([...Object.keys(before.data), ...Object.keys(order)]);
        if ([...keys].some(k => !allowed.has(k) && digest(before.data[k] ?? null) !== digest(order[k] ?? null))) return simple('invalid_order');
        if (!await io.put(orderKey(id), order, { onlyIfMatch: expectedEtag })) return simple('order_revision_conflict');
        return simple('saved');
      } catch { return simple('store_unverified'); }
    },
    saveMonobankCandidate: input => saveCandidate(input, false),
    readMonobankCandidate: input => readCandidate(input, false),
    saveMonobankCardCandidate: input => saveCandidate(input, true),
    readMonobankCardCandidate: input => readCandidate(input, true),
    async bindVerifiedMonobankPrepayment(input) {
      try {
        if (!plain(input)) return simple('invalid_binding');
        const { orderId: id, expectedEtag, evidence } = input;
        if (!key(id, ORDER) || !key(expectedEtag, ETAG)) return simple('invalid_binding');
        let e;
        try { e = checkedEvidence(evidence, id); } catch { return simple('invalid_binding'); }
        const io = scope();
        const start = await io.get(orderKey(id));
        if (!start) return simple('order_not_found');
        if (!isOrder(start, id) || start.etag !== expectedEtag) return simple('order_revision_conflict');
        let basis;
        try { basis = financialIdentity(start.data, id, e.amountKopecks); apply(start.data, e, basis); }
        catch { return simple('invalid_binding'); }
        if (await io.get(sideKey(id))) return simple('order_already_claimed');
        const claim = claimRecord(id, e, basis, randomUUID());
        if (!await io.put(creditKey(claim.credit), claim, { onlyIfNew: true })) return simple('credit_already_claimed');
        const pending = { claim, evidence: e, state: 'pending', orderEtag: expectedEtag };
        const reserved = await io.put(sideKey(id), pending, { onlyIfNew: true });
        if (!reserved) return simple('order_already_claimed');
        const beforeCommit = await io.get(orderKey(id));
        if (!isOrder(beforeCommit, id) || beforeCommit.etag !== expectedEtag || beforeCommit.text !== start.text) {
          return simple('order_revision_conflict');
        }
        if (!await io.put(sideKey(id), { ...pending, state: 'bound' }, { onlyIfMatch: reserved.etag })) {
          return simple('binding_conflict');
        }
        const final = await io.get(orderKey(id));
        if (!isOrder(final, id) || final.etag !== expectedEtag || final.text !== start.text) {
          return simple('order_revision_conflict');
        }
        return Object.freeze({ kind: 'bound', order: apply(final.data, e, basis) });
      } catch { return simple('store_unverified'); }
    },
    async readVerifiedMonobankPrepayment(id, currentOrder) {
      try {
        if (!key(id, ORDER)) return simple('invalid_order');
        const io = scope();
        const side = await io.get(sideKey(id));
        if (!side) return simple('not_bound');
        if (side.data.state !== 'bound' || !key(side.data.orderEtag, ETAG) ||
            !key(side.data.claim?.attemptId, UUID) || !key(side.data.claim?.basis, DIGEST)) return simple('binding_conflict');
        const e = checkedEvidence(side.data.evidence, id);
        const before = await io.get(orderKey(id));
        if (!isOrder(before, id)) return simple('binding_conflict');
        let basis;
        try {
          basis = financialIdentity(before.data, id, e.amountKopecks);
          if (currentOrder && financialIdentity(currentOrder, id, e.amountKopecks) !== basis) return simple('binding_conflict');
        } catch { return simple('binding_conflict'); }
        const claim = claimRecord(id, e, basis, side.data.claim.attemptId);
        if (!matchingClaim(side.data.claim, claim)) return simple('binding_conflict');
        const credit = await io.get(creditKey(claim.credit));
        if (!matchingClaim(credit?.data, claim)) return simple('binding_conflict');
        const after = await io.get(orderKey(id));
        if (!isOrder(after, id) || before.etag !== after.etag || before.text !== after.text) return simple('order_revision_conflict');
        try { return Object.freeze({ kind: 'bound', order: apply(after.data, e, basis) }); }
        catch { return simple('binding_conflict'); }
      } catch { return simple('store_unverified'); }
    }
  });
}
