/**
 * U2 (R10): an identity id carries no trace of when it was made. 10,000 ids are made the way the batch makes them
 * (`mintIdentityBatch`, in creation order) and checked three ways:
 *
 * 1. No prefix sorts by creation order. For each prefix length 1 to 8, each id's prefix is read as a number and its rank
 *    correlation (Spearman, with ties given their average rank) with the creation index must stay below 0.05 in absolute
 *    value. Random ids give about +-0.01 (one in 100 for 10,000 ids), so 0.05 is five times that: a failure here is not noise.
 * 2. The 10,000 are distinct and each is 32 lower-case hex characters.
 * 3. The 16 bytes show no fixed bits: every one of the 128 bit positions is set in 45% to 55% of the ids (a UUID's version
 *    and variant bits, a flag or a type marker would show here).
 *
 * The statistic is a choice of R10, not of the plan. Each check is also run against ids built to break it, so a statistic
 * that stopped seeing order would fail the tests below.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mintIdentityBatch } from '../lib/mintIdentityBatch.js';
import { resetDb, testDb } from './db.js';

const N = 10_000;
const MAX_CORRELATION = 0.05;

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

/** Ranks of `values`, 1 to n, ties given the average of the ranks they span. */
function ranks(values: number[]): number[] {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const out = new Array<number>(values.length);
  for (let start = 0; start < order.length; ) {
    let end = start;
    while (end + 1 < order.length && order[end + 1]!.v === order[start]!.v) end++;
    const average = (start + end) / 2 + 1;
    for (let k = start; k <= end; k++) out[order[k]!.i] = average;
    start = end + 1;
  }
  return out;
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const meanA = a.reduce((s, x) => s + x, 0) / n;
  const meanB = b.reduce((s, x) => s + x, 0) / n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    cov += (a[i]! - meanA) * (b[i]! - meanB);
    varA += (a[i]! - meanA) ** 2;
    varB += (b[i]! - meanB) ** 2;
  }
  return cov / Math.sqrt(varA * varB);
}

/** The rank correlation between the creation index and the prefix of each length 1 to 8, in that order. */
export function prefixCorrelations(ids: string[]): number[] {
  const index = ids.map((_, i) => i);
  return Array.from({ length: 8 }, (_, k) => pearson(ranks(ids.map((id) => parseInt(id.slice(0, k + 1), 16))), ranks(index)));
}

/** For each of the 128 bit positions, the share of ids that have it set. */
export function bitShares(ids: string[]): number[] {
  const counts = new Array<number>(128).fill(0);
  for (const id of ids) {
    const bytes = Buffer.from(id, 'hex');
    for (let bit = 0; bit < 128; bit++) if ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1) counts[bit]!++;
  }
  return counts.map((c) => c / ids.length);
}

const random16 = () => randomBytes(16).toString('hex');
const counted = (i: number) => i.toString(16).padStart(8, '0') + randomBytes(12).toString('hex');

describe('the ids the batch makes', () => {
  it('no prefix sorts by creation order: the rank correlation of every prefix length 1 to 8 stays below 0.05', async () => {
    const ids = await mintIdentityBatch(testDb, N);
    expect(ids).toHaveLength(N);
    const correlations = prefixCorrelations(ids);
    expect(correlations).toHaveLength(8);
    for (const [k, r] of correlations.entries()) {
      // A prefix that is the same in every id has no correlation (NaN): that is a fixed prefix, and it fails here too.
      expect(Number.isFinite(r), `prefix length ${k + 1} is not the same in every id`).toBe(true);
      expect(Math.abs(r), `prefix length ${k + 1}`).toBeLessThan(MAX_CORRELATION);
    }
  });

  it('are all distinct, and each is 32 lower-case hex characters', async () => {
    const ids = await mintIdentityBatch(testDb, N);
    expect(new Set(ids).size).toBe(N);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('show no fixed bits: each of the 128 bit positions is set in 45% to 55% of the ids', async () => {
    const shares = bitShares(await mintIdentityBatch(testDb, N));
    expect(shares).toHaveLength(128);
    for (const [bit, share] of shares.entries()) {
      expect(share, `bit ${bit}`).toBeGreaterThan(0.45);
      expect(share, `bit ${bit}`).toBeLessThan(0.55);
    }
  });

  it('are the ids stored: the batch put them in the table, active, and nothing else', async () => {
    const ids = await mintIdentityBatch(testDb, 100);
    expect(await testDb.identity.count({ where: { id: { in: ids } } })).toBe(100);
    expect(await testDb.identity.count({ where: { id: { in: ids }, state: 'active' } })).toBe(100);
  });
});

describe('the statistics see what they are for (a check of the check)', () => {
  it('10,000 ids built as <8 hex of a counter><24 random hex> fail the correlation check', () => {
    const ids = Array.from({ length: N }, (_, i) => counted(i));
    const correlations = prefixCorrelations(ids);
    // The eight-character prefix is the counter itself: perfectly ordered. Shorter prefixes of an increasing counter are ordered too.
    expect(Math.abs(correlations[7]!)).toBeGreaterThan(0.99);
    expect(correlations.some((r) => Math.abs(r) >= MAX_CORRELATION)).toBe(true);
  });

  it('ids that fall with time (a counter downwards) fail it as well, in absolute value', () => {
    const ids = Array.from({ length: N }, (_, i) => counted(N - i));
    // The shortest prefixes are the same in every id here (a counter below 0x10000 starts with zeros): no correlation, left out.
    expect(Math.min(...prefixCorrelations(ids).filter(Number.isFinite))).toBeLessThan(-MAX_CORRELATION);
  });

  it('ids with a time in their first bytes (a millisecond clock) fail it', () => {
    const start = 1_800_000_000_000;
    const ids = Array.from({ length: N }, (_, i) => (start + i * 7).toString(16).padStart(12, '0').slice(-12) + randomBytes(10).toString('hex'));
    expect(prefixCorrelations(ids).some((r) => Math.abs(r) >= MAX_CORRELATION)).toBe(true);
  });

  it('ids that all start with the same character fail it (the correlation is undefined, and that is a failure)', () => {
    const ids = Array.from({ length: N }, () => `a${randomBytes(15).toString('hex')}0`);
    expect(prefixCorrelations(ids).every(Number.isFinite)).toBe(false);
  });

  it('random ids pass it, so the threshold is not a coin toss', () => {
    for (let round = 0; round < 5; round++) {
      const ids = Array.from({ length: N }, random16);
      expect(Math.max(...prefixCorrelations(ids).map(Math.abs))).toBeLessThan(MAX_CORRELATION);
    }
  });

  it('ids with a version nibble and variant bits fixed (UUID style) fail the bit check', () => {
    const ids = Array.from({ length: N }, () => {
      const b = randomBytes(16);
      b[6] = (b[6]! & 0x0f) | 0x40;
      b[8] = (b[8]! & 0x3f) | 0x80;
      return b.toString('hex');
    });
    const shares = bitShares(ids);
    expect(shares.some((s) => s <= 0.45 || s >= 0.55)).toBe(true);
  });

  it('random ids pass the bit check', () => {
    const shares = bitShares(Array.from({ length: N }, random16));
    for (const s of shares) {
      expect(s).toBeGreaterThan(0.45);
      expect(s).toBeLessThan(0.55);
    }
  });
});
