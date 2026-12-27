/**
 * `addServerKey` (R3b): a server adds a key of its own. After the server row's lock: an unknown server is `BAD_REQUEST`, a revoked
 * one `SERVER_REVOKED` (a revoked server is final: it never gets an `active` key again); `callerKid`, if given, must still be an
 * `active` key of this server (`KEY_NOT_ACTIVE`); the JWK is checked as `addServer` checks it (`BAD_REQUEST`); two `active` keys
 * already: `KEY_LIMIT_REACHED`; a `kid` that exists in any state, for any server: `BAD_REQUEST`.
 */
import { calculateJwkThumbprint } from 'jose';
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';
import { publicKeyOf } from './addServer.js';
import { activeKidsOf, lockServer } from './lockServer.js';

export interface AddServerKeyInput {
  serverId: string;
  publicJwk: unknown;
  callerKid?: string;
}

/** `addServer`'s check, with a registry code instead of an operator word. */
export function checkedKey(jwk: unknown): { kty: 'OKP'; crv: 'Ed25519'; x: string } {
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
  const active = await activeKidsOf(tx, input.serverId);
  if (input.callerKid !== undefined && !active.includes(input.callerKid)) throw new RegistryError('KEY_NOT_ACTIVE');
  const key = checkedKey(input.publicJwk);
  if (active.length >= 2) throw new RegistryError('KEY_LIMIT_REACHED');
  const kid = await calculateJwkThumbprint(key);
  if ((await tx.serverKey.count({ where: { kid } })) > 0) throw new RegistryError('BAD_REQUEST');
  await tx.serverKey.create({ data: { kid, serverId: input.serverId, publicJwk: key, state: 'active' } });
  return { kid };
}
