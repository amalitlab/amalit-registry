/**
 * `addServerKey` (R3b): a server adds a key of its own. After the server row's lock: an unknown server is `BAD_REQUEST`, a revoked
 * one `SERVER_REVOKED` (a revoked server is final: it never gets an `active` key again), a suspended one `SERVER_SUSPENDED` and a
 * pending one `SERVER_NOT_JOINED` (only a `joined` server adds a key: A5, a suspended server can do nothing). The other key
 * operations stay open to a suspended or pending server on purpose: `replaceServerKeys` and `revokeServerKey` are the operator's
 * remedies, and `retireServerKey` only takes a key out of use. `callerKid`, if given, must still be an
 * `active` key of this server (`KEY_NOT_ACTIVE`); the JWK is checked as `addServer` checks it (`BAD_REQUEST`); two `active` keys
 * already: `KEY_LIMIT_REACHED`; a `kid` that exists in any state, for any server: `BAD_REQUEST`. `maxPerDay`, if given, bounds how many keys
 * the server may have created in the last 24 hours (by `created_at`, whoever added them; the registry host stamps `created_at` when it inserts the row and the count compares it with the database's `now()`, so a host whose clock is far off shifts the window): at the ceiling,
 * `RATE_LIMITED`. It is counted under the server's lock from the stored rows, so a restart or another host changes nothing, and a
 * refused call creates no row and so uses no place. A retired key stays in the directory for good, which is why adding is bounded.
 */
import { calculateJwkThumbprint } from 'jose';
import { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';
import { publicKeyOf } from './ed25519Jwk.js';
import { activeKidsOf, lockServer } from './lockServer.js';

export interface AddServerKeyInput {
  serverId: string;
  publicJwk: unknown;
  callerKid?: string;
  maxPerDay?: number;
}

/** `addServer`'s check, with a registry code instead of an operator word. */
function checkedKey(jwk: unknown): { kty: 'OKP'; crv: 'Ed25519'; x: string } {
  try {
    return publicKeyOf(jwk);
  } catch (err) {
    if (err instanceof OperatorError) throw new RegistryError('BAD_REQUEST');
    throw err;
  }
}

export async function addServerKey(tx: Prisma.TransactionClient, input: AddServerKeyInput): Promise<{ kid: string }> {
  const state = await lockServer(tx, input.serverId);
  if (state === null) throw new RegistryError('BAD_REQUEST');
  if (state === 'revoked') throw new RegistryError('SERVER_REVOKED');
  if (state === 'suspended') throw new RegistryError('SERVER_SUSPENDED');
  if (state === 'pending') throw new RegistryError('SERVER_NOT_JOINED');
  const active = await activeKidsOf(tx, input.serverId);
  if (input.callerKid !== undefined && !active.includes(input.callerKid)) throw new RegistryError('KEY_NOT_ACTIVE');
  const key = checkedKey(input.publicJwk);
  if (active.length >= 2) throw new RegistryError('KEY_LIMIT_REACHED');
  const kid = await calculateJwkThumbprint(key);
  if ((await tx.serverKey.count({ where: { kid } })) > 0) throw new RegistryError('BAD_REQUEST');
  if (input.maxPerDay !== undefined) {
    const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM server_keys WHERE server_id = ${input.serverId} AND created_at > now() - interval '24 hours'`;
    if (Number(n) >= input.maxPerDay) throw new RegistryError('RATE_LIMITED');
  }
  // The server row's lock serialises one server only: the same key added to two servers at once passes both checks above and the
  // second insert meets the unique index on `kid`. That is the answer `key-known` gives, not an internal error.
  try {
    await tx.serverKey.create({ data: { kid, serverId: input.serverId, publicJwk: key, state: 'active' } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new RegistryError('BAD_REQUEST');
    throw err;
  }
  return { kid };
}
