/**
 * `reserveName` (R5a): holds a name for a person who is signing up. The reservation is a SECRET, not a row naming a server: the
 * registry stores only the SHA-256 of the token (B5, U13), and the token is returned once, here.
 *
 * One atomic statement ({@link takeNameRow}). A taken name loses on the primary key; an expired `reserved` or `pending` row is taken
 * over in the same statement, so a name whose window has passed is free again with or without the sweep: correctness does not
 * depend on the sweep. The window is the database's clock (`now()`), never the process's.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { isPlatformReservedName, mayClaimPlatformName } from './platformNames.js';
import { isTemporaryName, validateRootName } from './validateRootName.js';

/**
 * Writes `name` as a `reserved` row, or takes over an expired `reserved` or `pending` row (clearing its seal), in ONE statement.
 * `reservationHash` and `ttlSeconds` are both set (a reservation) or both null (a reserved word); the table's own check holds them
 * to that. Returns the row's `reservation_expires_at` (null for a word) when the row is ours, and `null` when the name is claimed
 * (any other row, or a live window).
 *
 * The one copy of the statement: `reserveName` and the operator's `name-reserve` both come here, so what "free" means cannot drift.
 * Do not split it into "look, then insert": the 50-way test fails on anything but this one statement.
 */
export async function takeNameRow(
  db: Prisma.TransactionClient,
  name: string,
  reservationHash: Buffer | null,
  ttlSeconds: number | null,
): Promise<{ expiresAt: Date | null } | null> {
  const rows = await db.$queryRaw<{ reservation_expires_at: Date | null }[]>`
    INSERT INTO handles (name, state, reservation_hash, reservation_expires_at)
    VALUES (
      ${name}, 'reserved', ${reservationHash},
      CASE WHEN ${ttlSeconds}::double precision IS NULL THEN NULL ELSE now() + make_interval(secs => ${ttlSeconds}::double precision) END
    )
    ON CONFLICT (name) DO UPDATE
      SET state = 'reserved', reservation_hash = EXCLUDED.reservation_hash,
          reservation_expires_at = EXCLUDED.reservation_expires_at, confirm_seal = NULL
      WHERE handles.state IN ('reserved', 'pending')
        AND handles.reservation_expires_at IS NOT NULL
        AND handles.reservation_expires_at <= now()
    RETURNING reservation_expires_at`;
  const row = rows[0];
  return row ? { expiresAt: row.reservation_expires_at } : null;
}

/**
 * `NAME_INVALID` for an invalid name; `NAME_TAKEN` for a reserved word, a `tmp-` name, a platform name ({@link isPlatformReservedName}) or a
 * claimed one (all alike). A platform name passes only for the server the operator names (`isPlatformServer`), and only `hadronmemory.com`
 * and `amalit.ai` ({@link mayClaimPlatformName}); the confirm judges it again.
 */
export async function reserveName(
  db: Prisma.TransactionClient,
  name: string,
  ttlSeconds: number,
  isPlatformServer = false,
): Promise<{ reservation: string; expiresAt: Date }> {
  const verdict = validateRootName(name);
  if (verdict === 'invalid') throw new RegistryError('NAME_INVALID');
  if (verdict === 'reserved' || isTemporaryName(name)) throw new RegistryError('NAME_TAKEN');
  if (isPlatformReservedName(name) && !mayClaimPlatformName(name, isPlatformServer)) throw new RegistryError('NAME_TAKEN');
  const token = randomBytes(32);
  const taken = await takeNameRow(db, name, createHash('sha256').update(token).digest(), ttlSeconds);
  if (!taken?.expiresAt) throw new RegistryError('NAME_TAKEN');
  return { reservation: token.toString('base64url'), expiresAt: taken.expiresAt };
}
