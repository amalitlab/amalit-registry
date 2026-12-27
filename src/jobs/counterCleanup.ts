/** Daily, under the lock `counter-cleanup`: deletes the `server_counters` rows of days more than 90 days ago (UTC). */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { Job } from './runner.js';

export const COUNTER_KEPT_DAYS = 90;

export function counterCleanupJob(db: PrismaClient): Job {
  return {
    name: 'counter-cleanup',
    everyMs: 86_400_000,
    lock: true,
    async run() {
      await db.$executeRaw`DELETE FROM server_counters WHERE day < (now() AT TIME ZONE 'UTC')::date - ${COUNTER_KEPT_DAYS}::int`;
    },
  };
}
