/**
 * `commitName` (R5b): the server reports that its local transaction committed. The `pending` name becomes `active` and the server
 * gets its receipt, the one sealed at the confirm. After the commit a name is final; a repeat inside the window (the answer was lost)
 * returns the same receipt, byte for byte, from any host.
 *
 * The seal is OPENED FIRST, then the row is updated: a name whose seal does not open must not become final with no receipt for
 * anybody (it could never be renamed). A `pending` row with a damaged seal answers `INTERNAL` and STAYS `pending`, so it is freed when
 * its window passes. The receipt is returned only when this call changed a row, or when the row was already `active` (a repeat).
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { RESERVATION_TOKEN } from './releaseReservation.js';
import { openSeal } from './seal.js';

export interface CommitDeps {
  db: Prisma.TransactionClient;
  commitWindowSeconds: number;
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
  const { receipt } = openSeal(token, row.name, row.confirm_seal);

  // 2. Pending: ONE conditional update. Active already: a repeat, nothing to write.
  if (row.state === 'pending') {
    const done = await deps.db.$queryRaw<{ name: string }[]>`
      UPDATE handles
      SET state = 'active', reservation_expires_at = now() + make_interval(secs => ${deps.commitWindowSeconds}::double precision)
      WHERE reservation_hash = ${hash} AND state = 'pending' AND reservation_expires_at > now()
      RETURNING name`;
    if (!done[0]) {
      // Not updated: another call committed it first (a repeat), or the window passed.
      const now = (await readFinal(deps.db, hash, 'active'))[0];
      if (!now) throw new RegistryError('RESERVATION_NOT_FOUND');
    }
  }
  return { receipt };
}
