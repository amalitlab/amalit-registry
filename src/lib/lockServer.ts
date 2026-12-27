/**
 * The first statement of every key operation (R3b, amalit-registry#6): lock the server's row, so all changes to one server's keys
 * run one after another, and return its state. `revokeServer` takes the same row (its conditional update), so a key operation and
 * a revoke of one server are serialised too; a key operation that runs after the revoke sees `revoked`.
 */
import type { Prisma } from '../generated/prisma/index.js';

export type ServerStateName = 'pending' | 'joined' | 'suspended' | 'revoked';

/** The server's state under `FOR UPDATE`, or `null` when there is no such server. */
export async function lockServer(tx: Prisma.TransactionClient, serverId: string): Promise<ServerStateName | null> {
  const rows = await tx.$queryRaw<{ state: ServerStateName }[]>`SELECT state::text AS state FROM servers WHERE id = ${serverId} FOR UPDATE`;
  return rows[0]?.state ?? null;
}

/** The kids of the server's `active` keys (read after {@link lockServer}). */
export async function activeKidsOf(tx: Prisma.TransactionClient, serverId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ kid: string }[]>`SELECT kid FROM server_keys WHERE server_id = ${serverId} AND state = 'active' ORDER BY kid`;
  return rows.map((r) => r.kid);
}
