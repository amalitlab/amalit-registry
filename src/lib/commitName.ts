/**
 * `commitName` (R5b): the server reports that its local transaction committed. The `pending` name becomes `active` and the server
 * gets its receipt, the one sealed at the confirm. After the commit a name is final; a repeat inside the window (the answer was lost)
 * returns the same receipt, byte for byte, from any host.
 *
 * The seal is OPENED FIRST, then the row is updated: a name whose seal does not open must not become final with no receipt for
 * anybody (it could never be renamed). A `pending` row with a damaged seal answers `INTERNAL` and STAYS `pending`, so it is freed when
 * its window passes. The receipt is returned only when this call changed a row, or when the row was already `active` (a repeat).
 *
 * R6 (a rename): a seal that carries `retire` makes the commit ONE transaction at the default isolation level (read committed, never
 * SERIALIZABLE: the loser of a race must answer `RECEIPT_STALE`, not a serialization error). First the new name goes `pending` to `active`,
 * then the old name goes `active` to `retired` with its window columns cleared (a retired row is `name` and `state` only). If the second
 * statement changes no row, the old name was retired already, by another rename that committed first: the transaction rolls back, the new
 * name is freed in a statement of its own (or it would stay blocked until its window ended) and the answer is `RECEIPT_STALE`. Of two
 * renames from one receipt, the row lock on the old name lets exactly one through. A repeat inside the window (the new row is already
 * `active`) returns the same receipt and does not look at the old name again.
 */
import { createHash } from 'node:crypto';
import { decodeProtectedHeader } from 'jose';
import type { Prisma, PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { RESERVATION_TOKEN } from './releaseReservation.js';
import { openSeal } from './seal.js';

export interface CommitDeps {
  /** A rename needs `$transaction`, so it needs the client, not a transaction of the caller's. */
  db: Prisma.TransactionClient | PrismaClient;
  commitWindowSeconds: number;
}

/** Thrown inside a rename's transaction to roll it back: the old name was no longer `active`. */
class OldNameNotActive extends Error {}

const activate = (db: Prisma.TransactionClient, hash: Buffer, windowSeconds: number) =>
  db.$queryRaw<{ name: string }[]>`
    UPDATE handles
    SET state = 'active', reservation_expires_at = now() + make_interval(secs => ${windowSeconds}::double precision)
    WHERE reservation_hash = ${hash} AND state = 'pending' AND reservation_expires_at > now()
    RETURNING name`;

/** The new name `active` and the old one `retired` together, or neither. `undefined`: the new name did not change (a repeat won, or its window passed). */
async function activateAndRetire(deps: CommitDeps, hash: Buffer, retire: string): Promise<{ name: string }[] | undefined> {
  if (!('$transaction' in deps.db)) throw new RegistryError('INTERNAL');
  try {
    return await deps.db.$transaction(async (tx) => {
      const done = await activate(tx, hash, deps.commitWindowSeconds);
      if (!done[0]) return undefined;
      const retired = await tx.$queryRaw<{ name: string }[]>`
        UPDATE handles
        SET state = 'retired', reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL
        WHERE name = ${retire} AND state = 'active'
        RETURNING name`;
      if (!retired[0]) throw new OldNameNotActive();
      return done;
    });
  } catch (err) {
    if (!(err instanceof OldNameNotActive)) throw err;
    // Rolled back: the new name is `pending` again. Free it now.
    await deps.db.$executeRaw`DELETE FROM handles WHERE reservation_hash = ${hash} AND state = 'pending'`;
    throw new RegistryError('RECEIPT_STALE');
  }
}

/** The `kid` of a compact receipt's header, or null. The registry signed it: the header is read, not verified. */
function receiptKid(receipt: string): string | null {
  try {
    const kid = decodeProtectedHeader(receipt).kid;
    return typeof kid === 'string' ? kid : null;
  } catch {
    return null;
  }
}

interface Row {
  name: string;
  state: string;
  confirm_seal: Uint8Array | null;
}

const readFinal = (db: Prisma.TransactionClient, hash: Buffer, states: 'pending' | 'active' | 'both') =>
  db.$queryRaw<Row[]>`
    SELECT name, state::text AS state, confirm_seal FROM handles
    WHERE reservation_hash = ${hash} AND reservation_expires_at > now()
      AND state::text = ANY(${states === 'both' ? ['pending', 'active'] : [states]}::text[])`;

export async function commitName(deps: CommitDeps, input: { reservation: string }): Promise<{ receipt: string }> {
  if (!RESERVATION_TOKEN.test(input.reservation)) throw new RegistryError('BAD_REQUEST');
  const token = Buffer.from(input.reservation, 'base64url');
  const hash = createHash('sha256').update(token).digest();

  // 1. The row, and its seal opened BEFORE anything is written.
  const row = (await readFinal(deps.db, hash, 'both'))[0];
  if (!row?.confirm_seal) throw new RegistryError('RESERVATION_NOT_FOUND');
  const { receipt, retire } = openSeal(token, row.name, row.confirm_seal);

  // 1b. R14a (Riana's P2-3, Victor's FIT 1): a pending seal whose receipt key is `reissue_only`, `revoked` or not in the table was signed under an
  // exposed key (or before a reissue opened). Handing it out would give the server a dead receipt for a name that is then `active`, which it could
  // not rename or link; the name is freed instead and the claim fails and is retried under the new key. A `verify_only` key (a routine rotation)
  // still checks past signatures, so its seal commits: the same rule as `guardSignerState`. (`reissue-open` frees every pending name too; this
  // covers a confirm that signed under the old key just before it and wrote its row just after.) An empty table: nothing to compare.
  if (row.state === 'pending') {
    const kid = receiptKid(receipt);
    // One query for both facts (Bruno's P3): how many keys the table holds, and the state of this receipt's key.
    const [{ keys, state }] = await deps.db.$queryRaw<{ keys: bigint; state: string | null }[]>`
      SELECT (SELECT count(*) FROM registry_keys) AS keys,
             (SELECT state::text FROM registry_keys WHERE kid = ${kid}) AS state`;
    if (keys > 0n && state !== 'current' && state !== 'verify_only') {
      await deps.db.$executeRaw`DELETE FROM handles WHERE reservation_hash = ${hash} AND state = 'pending'`;
      throw new RegistryError('RESERVATION_NOT_FOUND');
    }
  }

  // 2. Pending: ONE conditional update (a rename: that and the retire of the old name, in one transaction). Active already: a repeat, nothing to write.
  if (row.state === 'pending') {
    const done = retire === undefined ? await activate(deps.db, hash, deps.commitWindowSeconds) : await activateAndRetire(deps, hash, retire);
    if (!done?.[0]) {
      // Not updated: another call committed it first (a repeat), or the window passed.
      const now = (await readFinal(deps.db, hash, 'active'))[0];
      if (!now) throw new RegistryError('RESERVATION_NOT_FOUND');
    }
  }
  return { receipt };
}
