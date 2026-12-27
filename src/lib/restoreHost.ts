/**
 * The host's restore state, as a script can see it (R12a, amalit-registry#118, BLIND P2): a host started with `RESTORE_STATE=true`
 * holds the session advisory lock `restore-state` for as long as it runs (`startRestoreHold`, called at boot), and a put-back script
 * refuses unless some host holds it (`restoreHostHolds`). So a script is not fooled by the operator's own shell: if no host is in the
 * restore state (forgotten, or restarted without it) the lock is not held and the script refuses. The lock is released when the host
 * stops or its connection drops, which closes the check in the safe direction.
 *
 * What it does not see: a SECOND host that runs in the normal state while another is in the restore state. The runbook starts every
 * host with the setting; one lock cannot say that all hosts did.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { Config } from '../config.js';
import { holdLock, lockKey, type HeldLock } from './withLock.js';
import { log } from './log.js';

export const RESTORE_LOCK = 'restore-state';

export function holdRestoreState(databaseUrl?: string): Promise<HeldLock> {
  return holdLock(RESTORE_LOCK, databaseUrl === undefined ? {} : { databaseUrl });
}

/** True while a session on THIS database holds the restore-state lock (advisory locks are per database, but `pg_locks` lists the cluster). */
export async function restoreHostHolds(db: PrismaClient): Promise<boolean> {
  const key = BigInt(lockKey(RESTORE_LOCK));
  const classid = Number(key >> 32n) >>> 0;
  const objid = Number(key & 0xffffffffn) >>> 0;
  const rows = await db.$queryRaw<{ held: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = ${classid}::oid AND objid = ${objid}::oid
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS held`;
  return rows[0]?.held === true;
}

/** The entry point's call: holds the lock when the configuration is the restore state, and returns what releases it; null otherwise. */
export async function startRestoreHold(config: Config): Promise<HeldLock | null> {
  if (!config.restoreState) return null;
  const held = await holdRestoreState(config.databaseUrl);
  held.onLost(() => log.warn('restore.state_lock_lost'));
  return held;
}
