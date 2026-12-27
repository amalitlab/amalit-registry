import { describe, expect, it } from 'vitest';
import { HALF_N, isLowS } from './tokens.js';

/** A 64 byte signature segment with the given S (R is any 32 bytes). */
const segmentWith = (s: bigint): string =>
  Buffer.concat([Buffer.alloc(32, 7), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]).toString('base64url');

describe('isLowS: the one bound, for receipts and for change tokens', () => {
  it('S = n/2 (rounded down) is low; one above it is not; one below it is', () => {
    expect(isLowS(segmentWith(HALF_N))).toBe(true);
    expect(isLowS(segmentWith(HALF_N - 1n))).toBe(true);
    expect(isLowS(segmentWith(HALF_N + 1n))).toBe(false);
  });

  it('is the bound of P-256: n is 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', () => {
    expect(HALF_N).toBe(0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n / 2n);
  });
});
