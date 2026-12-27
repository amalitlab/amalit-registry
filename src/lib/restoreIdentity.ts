/**
 * `restoreIdentity` (R12a, amalit-registry#118): after a restore, the operator puts one identity number back as `active`. It takes
 * the id and nothing else (never a name beside it, U10) and refuses one that exists (`identity-exists`), whatever its state: a
 * restore never changes a row that is there. No change is written to the feed (the id passes from nothing to `active`).
 * `ON CONFLICT DO NOTHING` keeps a duplicate key out of PostgreSQL's own log, where the id would be.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';

export async function restoreIdentity(tx: Prisma.TransactionClient, input: { id: string }): Promise<void> {
  if (!/^[0-9a-f]{32}$/.test(input.id)) throw new RegistryError('BAD_REQUEST');
  const inserted = await tx.$executeRaw`INSERT INTO identities (id, state) VALUES (${input.id}, 'active') ON CONFLICT (id) DO NOTHING`;
  if (inserted !== 1) throw new OperatorError('identity-exists');
}
