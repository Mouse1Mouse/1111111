// Pure decimal conversion for future receipt drafts. It does not read or
// mutate orders and never rounds a fractional kopeck or an unsafe integer.
export function exactKopecks(value) {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      (typeof value === 'number' && !Number.isFinite(value))) return null;
  const raw = String(value);
  if (raw.length > 64) return null;
  // Currency is allowed only as a trailing label. If spaces group digits,
  // every group after the first must contain exactly three digits: never turn
  // malformed `1 5` or `1грн2` into a different legitimate amount.
  const body = raw.trim().replace(/[ \u00a0\u202f]*грн$/iu, '').trim();
  if (!/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d{1,2})?$/.test(body)) return null;
  const normalized = body.replace(/[ \u00a0\u202f]/g, '').replace(',', '.');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!match || match[1].length > 16) return null;
  const kopecks = BigInt(match[1]) * 100n + BigInt((match[2] || '').padEnd(2, '0') || '0');
  if (kopecks > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(kopecks);
}
