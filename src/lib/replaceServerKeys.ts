/**
 * `replaceServerKeys` (R3b), for the operator only: the answer to a stolen key, in ONE transaction. After the server row's lock:
 * every key in `revoke` becomes `revoked` (from any state; a key revoked already keeps its first `revoked_at`), every key in
 * `retire` becomes `retired` (from `active` only), every key in `keep` stays `active` as it is, and the new key is inserted
 * `active`. The server's state is not touched (a `suspended` server takes a replace and stays suspended).
 *
 * Every key that is not `revoked` (`active` or `retired`) must be named in one of the three lists: one that is not is refused with
 * `key-unnamed`, carrying the kids and states of ALL such keys, so the operator sees what a thief added, a key it added and then
 * retired included (a retired key still verifies what it signed). It is checked before `key-limit`. A retired key is named by
 * `revoke` (revoked) or `keep` (stays retired).
 *
 * Refusals (operator words, nothing is written): `server-unknown`, `server-revoked` (a revoked server is final: no key, ever),
 * `key-invalid` / `key-known` (the new key, checked as `addServer` does), `key-unknown` (a named kid that is not this server's,
 * a kid named twice or in two lists, `keep` included), `key-not-active` (a `retire` key that is not `active`, a `keep` key that is revoked), `key-limit` (the server would
 * not end with one or two `active` keys; a kept retired key is not counted).
 *
 * Returns the new key's kid, EVERY kid still `active` afterwards and every kid left `retired`. Revoking the thief's first key does not stop a thief who
 * added a second one before the replace; the operator sees the kid in the list and revokes it.
 */
import { calculateJwkThumbprint } from 'jose';
import { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { publicKeyOf } from './ed25519Jwk.js';
import { activeKidsOf, lockServer } from './lockServer.js';

export interface ReplaceServerKeysInput {
  serverId: string;
  newPublicJwk: unknown;
  revoke: readonly string[];
  retire: readonly string[];
  /** Keys to leave as they are: an `active` one (at most one fits beside the new key) or a `retired` one (stays retired). */
  keep?: readonly string[];
}

export async function replaceServerKeys(tx: Prisma.TransactionClient, input: ReplaceServerKeysInput): Promise<{ kid: string; active: string[]; retired: string[] }> {
  const key = publicKeyOf(input.newPublicJwk);
  const kid = await calculateJwkThumbprint(key);

  const state = await lockServer(tx, input.serverId);
  if (state === null) throw new OperatorError('server-unknown');
  if (state === 'revoked') throw new OperatorError('server-revoked');

  const keep = input.keep ?? [];
  const named = [...input.revoke, ...input.retire, ...keep];
  if (new Set(named).size !== named.length) throw new OperatorError('key-unknown');
  const own = await tx.serverKey.findMany({ where: { serverId: input.serverId, kid: { in: named } }, select: { kid: true, state: true } });
  if (own.length !== named.length) throw new OperatorError('key-unknown');
  const stateOf = new Map(own.map((k) => [k.kid, k.state]));
  if (input.retire.some((k) => stateOf.get(k) !== 'active') || keep.some((k) => stateOf.get(k) === 'revoked')) throw new OperatorError('key-not-active');
  const live = await tx.$queryRaw<{ kid: string; state: 'active' | 'retired' }[]>`SELECT kid, state::text AS state FROM server_keys WHERE server_id = ${input.serverId} AND state IN ('active', 'retired') ORDER BY kid`;
  const unnamed = live.filter((k) => !named.includes(k.kid));
  if (unnamed.length > 0) throw new OperatorError('key-unnamed', unnamed);
  if ((await tx.serverKey.count({ where: { kid } })) > 0) throw new OperatorError('key-known');

  if (input.revoke.length > 0) {
    await tx.$executeRaw`UPDATE server_keys SET state = 'revoked', revoked_at = COALESCE(revoked_at, now()) WHERE server_id = ${input.serverId} AND kid = ANY(${[...input.revoke]}::text[])`;
  }
  if (input.retire.length > 0) {
    await tx.$executeRaw`UPDATE server_keys SET state = 'retired', retired_at = now() WHERE server_id = ${input.serverId} AND state = 'active' AND kid = ANY(${[...input.retire]}::text[])`;
  }
  // The same key replaced into two servers at once: the second insert meets the unique index on `kid` (the row lock serialises one server).
  try {
    await tx.serverKey.create({ data: { kid, serverId: input.serverId, publicJwk: key, state: 'active' } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new OperatorError('key-known');
    throw err;
  }

  const active = await activeKidsOf(tx, input.serverId);
  if (active.length < 1 || active.length > 2) throw new OperatorError('key-limit');
  const retired = (await tx.serverKey.findMany({ where: { serverId: input.serverId, state: 'retired' }, select: { kid: true } })).map((k) => k.kid).sort();
  return { kid, active, retired };
}
