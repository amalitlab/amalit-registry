/**
 * `restoreName` (R12a, amalit-registry#118): after a restore, the operator puts a name back as `active`, and with `retire` the name it
 * replaced as `retired`, in ONE transaction (the caller's), so one person never holds two live names after a rename.
 *
 * It stores the NAME ONLY: no id, no server, no time of taking (the promise page, line 9): the row has no reservation window. A name
 * that is not `free` is refused with `name-not-free`, judged as `names/check` judges it: a row that is `active`, `retired`, a reserved
 * word, a live reservation or `pending`, a library-reserved word and a `tmp-` name are all taken; no row, or a `reserved`/`pending`
 * row whose window has passed, is free (and is taken over, as `takeNameRow` takes it). The old name, if the restore lost its row, is
 * stored as `retired`, so nobody can claim it again (D-2026-12-25-001); an `active` one is retired; one already `retired` is left; a
 * name held live by a reservation or an unfinished claim is refused. A refusal rolls the whole run back.
 *
 * A platform name ({@link isPlatformReservedName}, amalit-registry#169) is refused as the restored name, `platform-name-reserved`, before
 * anything is written: it would make an active holder that no server could claim today. The one way past it is the rule of a claim
 * ({@link mayClaimPlatformName}): `hadronmemory.com` or `amalit.ai`, while the operator has named a joined server for the platform's roots
 * (`can_claim_platform_roots`). The old name (`retire`) may be a platform name: a retired row only adds a refusal.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';
import { isPlatformReservedName, mayClaimPlatformName } from './platformNames.js';
import { isTemporaryName, validateRootName } from './validateRootName.js';

const EXPIRED = `handles.state IN ('reserved', 'pending') AND handles.reservation_expires_at IS NOT NULL AND handles.reservation_expires_at <= now()`;

function check(name: string): void {
  if (validateRootName(name) === 'invalid') throw new OperatorError('name-invalid');
  if (validateRootName(name) === 'reserved' || isTemporaryName(name)) throw new OperatorError('name-not-free');
}

/** Has the operator named a joined server that may claim the platform's roots? The confirm (`confirmName.ts`) reads the same two columns for the CALLING server; a restore has no caller, so it asks whether any joined server carries the flag (there is at most one: `servers_one_platform_claimant`). */
async function platformServerIsNamed(tx: Prisma.TransactionClient): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM servers WHERE state = 'joined' AND can_claim_platform_roots) AS ok`;
  return row?.ok === true;
}

export async function restoreName(tx: Prisma.TransactionClient, input: { name: string; retire?: string }): Promise<{ retired: number }> {
  const { name, retire } = input;
  if (retire === name) throw new RegistryError('BAD_REQUEST');
  check(name);
  if (retire !== undefined) check(retire);
  if (isPlatformReservedName(name) && !mayClaimPlatformName(name, await platformServerIsNamed(tx))) throw new OperatorError('platform-name-reserved');

  const taken = await tx.$queryRawUnsafe<{ name: string }[]>(
    `INSERT INTO handles (name, state) VALUES ($1, 'active')
     ON CONFLICT (name) DO UPDATE SET state = 'active', reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL WHERE ${EXPIRED}
     RETURNING name`,
    name,
  );
  if (taken.length !== 1) throw new OperatorError('name-not-free');

  if (retire === undefined) return { retired: 0 };
  await tx.$executeRawUnsafe(
    `INSERT INTO handles (name, state) VALUES ($1, 'retired')
     ON CONFLICT (name) DO UPDATE SET state = 'retired', reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL WHERE handles.state = 'active' OR (${EXPIRED})`,
    retire,
  );
  const [row] = await tx.$queryRaw<{ state: string }[]>`SELECT state::text AS state FROM handles WHERE name = ${retire}`;
  if (row?.state !== 'retired') throw new OperatorError('name-not-free');
  return { retired: 1 };
}
