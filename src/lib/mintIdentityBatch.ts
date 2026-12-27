/**
 * `mintIdentityBatch` (R5b, U3): makes `size` identity ids ahead of time and inserts them, active, in a transaction of its OWN. The
 * ids exist before any name claims one, and the insert shares no transaction, no statement and no moment with a handle's confirm: no
 * row order and no write-ahead log pairs a handle with an id (U1, U3, U13). Each id is 16 random bytes in lower-case hex (U2: it
 * encodes no time). A failed insert returns nothing and leaves nothing: all or none.
 */
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '../generated/prisma/index.js';

export const BATCH_SIZE = 256;

export async function mintIdentityBatch(db: PrismaClient, size: number = BATCH_SIZE): Promise<string[]> {
  if (!Number.isInteger(size) || size < 1 || size > 10_000) throw new RangeError('size');
  const ids = Array.from({ length: size }, () => randomBytes(16).toString('hex'));
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT INTO identities (id) SELECT unnest(${ids}::text[])`;
  });
  return ids;
}
