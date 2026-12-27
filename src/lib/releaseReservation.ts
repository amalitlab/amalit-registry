/**
 * `releaseReservation` (R5a): gives a reserved name back. The token is a bearer secret: whoever presents it releases it, and the
 * registry stores only its hash. It frees a `reserved` or `pending` name; after the commit a name is final, so an `active` or a
 * `retired` row is never deleted here. It does not say whether a row was found: an unknown token, a token that was released and a
 * token of a name that is now final all end the same.
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '../generated/prisma/index.js';

/** A reservation token as `reserveName` makes it: 32 bytes, base64url, 43 characters. */
export const RESERVATION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export async function releaseReservation(db: Prisma.TransactionClient, reservation: string): Promise<void> {
  if (!RESERVATION_TOKEN.test(reservation)) return;
  const hash = createHash('sha256').update(Buffer.from(reservation, 'base64url')).digest();
  await db.$executeRaw`DELETE FROM handles WHERE reservation_hash = ${hash} AND state IN ('reserved', 'pending')`;
}
