/**
 * The sweep, every minute under the lock `sweep`: it deletes spent request ids (R4), and (R5a) the expired reservations of the
 * `handles` table and the spent windows of its final rows. A reserved word has no expiry, so neither handle step touches it.
 * Correctness does not depend on it: a request id is kept until its token can no longer pass (src/lib/authenticateServer.ts), and a
 * name whose window has passed is free again with or without the sweep (`takeNameRow`, `checkNames`).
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
      // A reservation whose window has passed, and its seal with it.
      await db.$executeRaw`DELETE FROM handles WHERE state IN ('reserved', 'pending') AND reservation_expires_at <= now()`;
      // A name that was committed (or committed and then renamed, R6) keeps the window columns the commit set, for
      // `COMMIT_WINDOW_SECONDS` (15 minutes at most, which is also its default); after that a row is `name` and `state` only.
      // `retired` is in it because a rename right after a commit leaves the three columns set.
      await db.$executeRaw`
        UPDATE handles SET reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL
        WHERE state IN ('active', 'retired') AND reservation_expires_at <= now()`;
    },
  };
}
