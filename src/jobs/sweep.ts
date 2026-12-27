/**
 * The sweep, every minute under the lock `sweep`. In R4 it deletes spent request ids; R5a adds the handle steps.
 * Correctness does not depend on it: a row is kept until its token can no longer pass (src/lib/authenticateServer.ts).
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { Job } from './runner.js';

export function sweepJob(db: PrismaClient): Job {
  return {
    name: 'sweep',
    everyMs: 60_000,
    lock: true,
    async run() {
      await db.$executeRaw`DELETE FROM request_ids WHERE expires_at <= now()`;
    },
  };
}
