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
 *
 * R6 (a rename, D-2026-12-25-008): a claim may carry `previousReceipt`, the receipt of the name it replaces. A rename is a normal claim of
 * the new name, with these differences. The previous receipt is checked first, on a row that is still `reserved` and only then: a repeat
 * (a lost answer, a second host) is answered from the seal before any check of the previous receipt, whatever it carries or lacks, so it
 * answers the same id after the commit retired the old name or after a reissue opened. The checks run in this order, and the first to fail
 * answers: the key (`REISSUE_OPEN` for a `reissue_only` key, `RECEIPT_INVALID` for anything `verifyReceipt` refuses, the registry's own
 * address as the issuer); the kind (`BAD_REQUEST`); the same name (`BAD_REQUEST`, which needs no database and so comes before the next);
 * the old name's row is `active` (`RECEIPT_STALE`, before the holder so a retired name answers the same to everyone); the caller is the
 * holder (`NOT_HOLDER`: a chain of hops gives no right, and the route has no way to present one). No id is taken from the pool: the new
 * receipt has the old id, kind and holder (the server of this request and the key that signed it). The old name travels to the commit
 * inside the seal (`retire`), which is unreadable without the token and cleared with the seal. The check of the old name here is only an
 * early answer; the guarantee is the commit's conditional update ({@link commitName}).
 */
import { createHash } from 'node:crypto';
import { verifyReceipt, type RegistryKeyView } from '@amalit/registry-client';
import { decodeProtectedHeader } from 'jose';
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { isPlatformReservedName, mayClaimPlatformName } from './platformNames.js';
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
  /** R6: the receipt of the name this claim replaces. Present (even empty) means a rename. Ignored by a repeat. */
  previousReceipt?: string;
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

/**
 * The checks of a rename's previous receipt, in the order of the header. Returns the old name and, for a user, the id the new receipt keeps.
 * Nothing here is logged and every refusal is a bare code: which check refused a receipt is not said anywhere else.
 */
async function checkPreviousReceipt(deps: ConfirmDeps, input: ConfirmInput, previous: string, newName: string): Promise<{ name: string; sub?: string }> {
  const keys: RegistryKeyView[] = (await deps.db.registryKey.findMany()).map((k) => ({ kid: k.kid, publicJwk: k.publicJwk as RegistryKeyView['publicJwk'], state: k.state }));
  // The key named by the header decides REISSUE_OPEN; nothing else of the receipt is trusted before verifyReceipt has passed.
  let kid: unknown;
  try {
    kid = decodeProtectedHeader(previous).kid;
  } catch {
    throw new RegistryError('RECEIPT_INVALID');
  }
  if (keys.some((k) => k.kid === kid && k.state === 'reissue_only')) throw new RegistryError('REISSUE_OPEN');
  let claims: Awaited<ReturnType<typeof verifyReceipt>>;
  try {
    claims = await verifyReceipt(previous, keys, { issuer: deps.issuer });
  } catch {
    throw new RegistryError('RECEIPT_INVALID');
  }
  if (claims.kind !== input.kind) throw new RegistryError('BAD_REQUEST');
  if (claims.name === newName) throw new RegistryError('BAD_REQUEST');
  const old = await deps.db.$queryRaw<{ state: string }[]>`SELECT state::text AS state FROM handles WHERE name = ${claims.name}`;
  if (old[0]?.state !== 'active') throw new RegistryError('RECEIPT_STALE');
  if (input.caller.serverId !== claims.holder.server) throw new RegistryError('NOT_HOLDER');
  return { name: claims.name, ...(claims.sub === undefined ? {} : { sub: claims.sub }) };
}

export async function confirmName(deps: ConfirmDeps, input: ConfirmInput): Promise<{ id?: string; commitBy: Date }> {
  if (!RESERVATION_TOKEN.test(input.reservation)) throw new RegistryError('BAD_REQUEST');
  const token = Buffer.from(input.reservation, 'base64url');
  const hash = createHash('sha256').update(token).digest();

  const row = await readReservation(deps.db, hash);
  if (!row) throw new RegistryError('RESERVATION_NOT_FOUND');
  if (row.confirm_seal) return repeatOf(row, token, input.kind);
  if (row.state !== 'reserved') throw new RegistryError('RESERVATION_NOT_FOUND');

  // A first confirm: the id comes from memory (a rename keeps the old id and takes none), the receipt is signed and sealed, and ONE update
  // makes the row `pending`.
  // A platform name (lib/platformNames.ts) is confirmed only for the server the operator set `can_claim_platform_roots` on, and only as `hadronmemory.com` or `amalit.ai`,
  // a first claim or the rename from the one to the other (the receipt is checked as any rename's is). Anything else answers as a taken name,
  // before anything is signed or written.
  // Only as an ORGANIZATION (amalit-registry#159): a user-kind handle is the one kind a holder can move to another server (`presentForRehome`), so the flagged server
  // never confirms a platform name as one. The same `NAME_TAKEN` a refused name gets, judged before the flag is read, so the answer says nothing more.
  if (isPlatformReservedName(row.name) && input.kind !== 'org') throw new RegistryError('NAME_TAKEN');
  const previous = input.previousReceipt === undefined ? undefined : await checkPreviousReceipt(deps, input, input.previousReceipt, row.name);
  // Read from the server's row now, not from what the request was authenticated with: the operator may withdraw it between the reserve and here.
  const platformReserved = isPlatformReservedName(row.name);
  const platformServer = platformReserved &&
    (await deps.db.$queryRaw<{ ok: boolean }[]>`SELECT can_claim_platform_roots AS ok FROM servers WHERE id = ${input.caller.serverId} AND state = 'joined'`)[0]?.ok === true;
  if (isPlatformReservedName(row.name) && !mayClaimPlatformName(row.name, platformServer, previous?.name)) throw new RegistryError('NAME_TAKEN');
  const id = previous ? previous.sub : input.kind === 'user' ? await deps.pool.take() : undefined;
  const receipt = await signReceipt(deps.signer, deps.issuer, {
    name: row.name,
    kind: input.kind,
    ...(id === undefined ? {} : { sub: id }),
    holder: { server: input.caller.serverId, kid: input.caller.kid },
  });
  const seal = sealReceipt(token, row.name, previous ? { receipt, retire: previous.name } : { receipt });
  const updated = await deps.db.$queryRaw<{ reservation_expires_at: Date }[]>`
    UPDATE handles
    SET state = 'pending', confirm_seal = ${seal}, reservation_expires_at = now() + make_interval(secs => ${deps.commitWindowSeconds}::double precision)
    WHERE reservation_hash = ${hash} AND state = 'reserved' AND reservation_expires_at > now()
      -- #159: a platform name is confirmed only while the server still holds the flag, judged in this same statement: a withdrawal (or a suspension) that commits after
      -- the read above and before this update stops the confirm, where a read in one statement and a write in the next would let it through.
      AND (${!platformReserved}::boolean OR EXISTS (SELECT 1 FROM servers WHERE id = ${input.caller.serverId} AND state = 'joined' AND can_claim_platform_roots))
    RETURNING reservation_expires_at`;
  const won = updated[0];
  if (won) return id === undefined ? { commitBy: won.reservation_expires_at } : { id, commitBy: won.reservation_expires_at };

  // Another call won (or the window passed): answer from the row as it is now.
  const again = await readReservation(deps.db, hash);
  if (!again) throw new RegistryError('RESERVATION_NOT_FOUND');
  return repeatOf(again, token, input.kind);
}
