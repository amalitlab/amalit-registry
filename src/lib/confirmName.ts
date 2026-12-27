/**
 * `confirmName` (R5b): the server's LAST step inside its own local transaction. The reserved name becomes `pending` and the server
 * learns the identity id; the receipt is signed and sealed here but leaves the registry only at the commit ({@link commitName}).
 *
 * U3: confirm writes ONLY `handles`. The id comes out of the process's pool in memory ({@link IdentityPool}); no statement here
 * touches `identities`, so nothing pairs the name's row with the id's. U13: it does not write `server_counters` either; the day's
 * claim limit counted this claim when the name was RESERVED (D-2026-12-25-009 as amended, plan revision 10), so a confirm adds nothing.
 *
 * ONE atomic update takes the row from `reserved` to `pending` and sets its window to the commit window from now, whatever was left of
 * the reservation's hour. Only the FIRST seal is written: a repeat, or a confirm that lost a race to another host, opens that seal and
 * answers the same id (the id this call took from its pool in the second case is left unused). The receipt's holder is the server of
 * the first confirm. A repeat with the other `kind` is `BAD_REQUEST`: it must not hand an identity id to an org claim, or none to a user
 * claim. A seal that does not open answers `INTERNAL` and changes nothing.
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { RESERVATION_TOKEN } from './releaseReservation.js';
import { sealReceipt, openSeal } from './seal.js';
import { signReceipt } from './receipt.js';
import type { DigestSigner } from './signer.js';

export interface ConfirmDeps {
  db: Prisma.TransactionClient;
  signer: DigestSigner;
  /** The registry's public address: the receipt's `iss`. */
  issuer: string;
  pool: { take(): Promise<string> };
  commitWindowSeconds: number;
}

export interface ConfirmInput {
  reservation: string;
  kind: 'user' | 'org';
  caller: { serverId: string; kid: string };
}

interface Row {
  name: string;
  state: string;
  confirm_seal: Uint8Array | null;
  reservation_expires_at: Date;
}

/** The row of a reservation whose window has not passed, by the hash of its token. */
export async function readReservation(db: Prisma.TransactionClient, hash: Buffer): Promise<Row | undefined> {
  const rows = await db.$queryRaw<Row[]>`
    SELECT name, state::text AS state, confirm_seal, reservation_expires_at
    FROM handles WHERE reservation_hash = ${hash} AND reservation_expires_at > now()`;
  return rows[0];
}

/** The kind and id a sealed receipt carries (the registry signed it: its payload is read, not verified). `INTERNAL` if it is not one. */
function claimsOf(receipt: string): { kind: 'user' | 'org'; sub?: string } {
  try {
    const part = receipt.split('.')[1];
    const claims = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as { kind?: unknown; sub?: unknown };
    if (claims.kind === 'org' && claims.sub === undefined) return { kind: 'org' };
    if (claims.kind === 'user' && typeof claims.sub === 'string' && /^[0-9a-f]{32}$/.test(claims.sub)) return { kind: 'user', sub: claims.sub };
  } catch {
    // falls through
  }
  throw new RegistryError('INTERNAL');
}

function repeatOf(row: Row, token: Buffer, kind: 'user' | 'org'): { id?: string; commitBy: Date } {
  if (!row.confirm_seal || (row.state !== 'pending' && row.state !== 'active')) throw new RegistryError('RESERVATION_NOT_FOUND');
  const claims = claimsOf(openSeal(token, row.name, row.confirm_seal).receipt);
  if (claims.kind !== kind) throw new RegistryError('BAD_REQUEST');
  return claims.sub === undefined ? { commitBy: row.reservation_expires_at } : { id: claims.sub, commitBy: row.reservation_expires_at };
}

export async function confirmName(deps: ConfirmDeps, input: ConfirmInput): Promise<{ id?: string; commitBy: Date }> {
  if (!RESERVATION_TOKEN.test(input.reservation)) throw new RegistryError('BAD_REQUEST');
  const token = Buffer.from(input.reservation, 'base64url');
  const hash = createHash('sha256').update(token).digest();

  const row = await readReservation(deps.db, hash);
  if (!row) throw new RegistryError('RESERVATION_NOT_FOUND');
  if (row.confirm_seal) return repeatOf(row, token, input.kind);
  if (row.state !== 'reserved') throw new RegistryError('RESERVATION_NOT_FOUND');

  // A first confirm: the id comes from memory, the receipt is signed and sealed, and ONE update makes the row `pending`.
  const id = input.kind === 'user' ? await deps.pool.take() : undefined;
  const receipt = await signReceipt(deps.signer, deps.issuer, {
    name: row.name,
    kind: input.kind,
    ...(id === undefined ? {} : { sub: id }),
    holder: { server: input.caller.serverId, kid: input.caller.kid },
  });
  const seal = sealReceipt(token, row.name, { receipt });
  const updated = await deps.db.$queryRaw<{ reservation_expires_at: Date }[]>`
    UPDATE handles
    SET state = 'pending', confirm_seal = ${seal}, reservation_expires_at = now() + make_interval(secs => ${deps.commitWindowSeconds}::double precision)
    WHERE reservation_hash = ${hash} AND state = 'reserved' AND reservation_expires_at > now()
    RETURNING reservation_expires_at`;
  const won = updated[0];
  if (won) return id === undefined ? { commitBy: won.reservation_expires_at } : { id, commitBy: won.reservation_expires_at };

  // Another call won (or the window passed): answer from the row as it is now.
  const again = await readReservation(deps.db, hash);
  if (!again) throw new RegistryError('RESERVATION_NOT_FOUND');
  return repeatOf(again, token, input.kind);
}
