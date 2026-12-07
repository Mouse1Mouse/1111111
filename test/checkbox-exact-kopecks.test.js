import test from 'node:test';
import assert from 'node:assert/strict';
import { exactKopecks } from '../netlify/lib/exact-kopecks.js';

test('decimal hryvnia values become integer kopecks without float rounding', () => {
  for (const [value, expected] of [['1,15 грн', 115], ['1 750.01', 175001], ['1\u00a0750,01 грн', 175001],
    [0, 0], [200, 20000], ['0.01', 1], ['90071992547409.90', 9007199254740990],
    ['90071992547409.91', Number.MAX_SAFE_INTEGER]]) assert.equal(exactKopecks(value), expected);
});

test('fractional kopecks, oversized, malformed and non-scalar values are rejected', () => {
  for (const value of ['0.001', '90071992547409.92', '-0.01', '1e3', '1.2.3', '1грн2', '1 5', '12грн34', '17грн50', '',
    null, undefined, {}, [], true, Infinity, NaN, '9'.repeat(100)]) assert.equal(exactKopecks(value), null);
});
