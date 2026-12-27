/**
 * `retireServerKey` (R3b): a server retires one of its own keys. A retired key signs nothing new and still verifies what it signed.
 * After the server row's lock: `callerKid`, if given, must still be `active` (`KEY_NOT_ACTIVE`); the key must belong to the server
 * and be `active`, else `BAD_REQUEST`; the server's only `active` key: `LAST_ACTIVE_KEY`.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { activeKidsOf, lockServer } from './lockServer.js';

export interface RetireServerKeyInput {
  serverId: string;
  kid: string;
  callerKid?: string;
}

export async function retireServerKey(tx: Prisma.TransactionClient, input: RetireServerKeyInput): Promise<void> {
  if ((await lockServer(tx, input.serverId)) === null) throw new RegistryError('BAD_REQUEST');
  const active = await activeKidsOf(tx, input.serverId);
  if (input.callerKid !== undefined && !active.includes(input.callerKid)) throw new RegistryError('KEY_NOT_ACTIVE');
  if (!active.includes(input.kid)) throw new RegistryError('BAD_REQUEST');
  if (active.length === 1) throw new RegistryError('LAST_ACTIVE_KEY');
  await tx.$executeRaw`UPDATE server_keys SET state = 'retired', retired_at = now() WHERE kid = ${input.kid} AND server_id = ${input.serverId} AND state = 'active'`;
}
