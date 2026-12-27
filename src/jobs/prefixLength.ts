/**
 * Daily, under the lock `prefix-length` (R8a, amalit-registry#13): sizes the prefix of the prefix query so a prefix still covers about
 * 1,000 identity rows. 0 below 16,000 rows, one more for each 16-fold growth. It never shrinks: a server that has learned a length
 * keeps a valid one, and a shorter prefix always works.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { Job } from './runner.js';

/** The largest length at which a prefix still covers about 1,000 of `rows` ids: 16,000 rows give 1, 256,000 give 2, 4,096,000 give 3. */
export function prefixLengthFor(rows: number): number {
  let length = 0;
  for (let threshold = 16_000; rows >= threshold; threshold *= 16) length++;
  return length;
}

export function prefixLengthJob(db: PrismaClient): Job {
  return {
    name: 'prefix-length',
    everyMs: 86_400_000,
    lock: true,
    async run() {
      const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM identities`;
      await db.$executeRaw`UPDATE feed_state SET prefix_length = GREATEST(prefix_length, ${prefixLengthFor(Number(n))}::int) WHERE id = 1`;
    },
  };
}
