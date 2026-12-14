import { getStore } from '@netlify/blobs';

// Narrow protective boundary for automatic TTN creation. @netlify/blobs
// 10.7.x can report modified=true on non-412 HTTP errors. Do not let the SDK
// see such a response as a successful conditional write. A returned claim
// still does not prove carrier state, cross-system idempotency, or safety of a
// future retry after an unknown provider result.
const STORE = 'miva-instagram-orders';
const ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const failure = () => Object.freeze({ kind: 'claim_unverified' });

export function createWaybillClaim({ fetchImpl, storeFactory = getStore, timeoutMs = 4000,
  namespace = 'create-ttn' } = {}) {
  return async function claimWaybill(orderId) {
    if (typeof orderId !== 'string' || !ID.test(orderId) || (fetchImpl !== undefined && typeof fetchImpl !== 'function') ||
        !['create-ttn', 'checkbox-linked-open-shift'].includes(namespace) ||
        typeof storeFactory !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) return failure();
    let failureObserved = false;
    const strictFetch = async (input, init = {}) => {
      // Once any request is uncertain, later calls from the SDK must not reach
      // the network or turn the same operation into a fresh attempt.
      if (failureObserved) return new Response(null, { status: 412 });
      const controller = new AbortController(); let timer;
      const inherited = init.signal;
      const onAbort = () => controller.abort();
      try {
        if (inherited?.aborted) throw new Error('Blob claim unavailable');
        inherited?.addEventListener('abort', onAbort, { once: true });
        const currentFetch = fetchImpl ?? globalThis.fetch;
        if (typeof currentFetch !== 'function') throw new Error('Blob claim unavailable');
        // Never follow a redirect with an SDK bearer token. A timeout can
        // leave a conditional write committed, so it remains unverified.
        const pending = Promise.resolve().then(() => currentFetch(input,
          { ...init, redirect: 'error', signal: controller.signal }));
        void pending.then((late) => {
          if (controller.signal.aborted) {
            try { if (late?.body && !late.body.locked) void Promise.resolve(late.body.cancel()).catch(() => {}); } catch {}
          }
        }, () => {});
        const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
        const response = await Promise.race([pending, timeout]);
        // 412 is the documented conditional-write conflict. Any other error
        // or unexpected success status cannot confirm a durable claim.
        if (!response || !Number.isInteger(response.status) || ![200, 201, 204, 412].includes(response.status)) {
          failureObserved = true;
          controller.abort();
          try { if (response?.body && !response.body.locked) void Promise.resolve(response.body.cancel()).catch(() => {}); } catch {}
          return new Response(null, { status: 412 });
        }
        return response;
      } catch {
        failureObserved = true;
        // The SDK retries thrown errors up to six times. A local sentinel
        // stops those retries; the outer function checks the flag and never
        // mistakes it for a genuine precondition conflict.
        return new Response(null, { status: 412 });
      } finally {
        clearTimeout(timer);
        inherited?.removeEventListener('abort', onAbort);
      }
    };
    try {
      const store = storeFactory({ name: STORE, fetch: strictFetch });
      const value = { state: 'processing', startedAt: new Date().toISOString() };
      const result = await store.set(`actions/${namespace}/${orderId}.json`, JSON.stringify(value), {
        onlyIfNew: true, metadata: { contentType: 'application/json' }
      });
      if (failureObserved) return failure();
      if (result?.modified === false) return Object.freeze({ kind: 'already_claimed' });
      if (result?.modified !== true || typeof result.etag !== 'string' || !result.etag.trim()) return failure();
      return Object.freeze({ kind: 'claimed' });
    } catch { return failure(); }
  };
}

export const claimWaybillAction = createWaybillClaim();
// Reuse the same bounded conditional-write transport. Separate namespace and
// register/day identity; an ambiguous open never releases this claim.
export const claimLinkedShiftOpen = createWaybillClaim({ namespace: 'checkbox-linked-open-shift', timeoutMs: 1800 });
