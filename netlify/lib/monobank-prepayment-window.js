export const MONOBANK_PRECARD_LOOKBACK_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STATEMENT_SPAN_MS = 30 * DAY_MS;

/** Use the same inclusive bank-second limits when reading and applying evidence. */
export function monobankPrepaymentWindow(createdMs, verifiedMs) {
  if (!Number.isSafeInteger(createdMs) || !Number.isSafeInteger(verifiedMs) ||
      createdMs <= 0 || verifiedMs <= createdMs || verifiedMs - createdMs > MAX_STATEMENT_SPAN_MS) {
    return null;
  }
  const earliest = Math.max(createdMs - MONOBANK_PRECARD_LOOKBACK_DAYS * DAY_MS,
    verifiedMs - MAX_STATEMENT_SPAN_MS);
  const from = Math.max(1, Math.ceil(earliest / 1000));
  const to = Math.floor(verifiedMs / 1000);
  return from < to ? { from, to } : null;
}
