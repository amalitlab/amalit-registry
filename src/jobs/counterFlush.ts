/** The claim counter's flush, every minute on each host, with no lock: each host adds its own counts. */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { ClaimCounter } from '../lib/claimCounter.js';
import type { Job } from './runner.js';

export function counterFlushJob(db: PrismaClient, counter: ClaimCounter): Job {
  return { name: 'counter-flush', everyMs: 60_000, lock: false, run: () => counter.flush(db) };
}
