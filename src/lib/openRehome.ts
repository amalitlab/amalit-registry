/**
 * `openRehome` (R15, amalit-registry#23; plan R15): the operator opens the route for ONE revoked server X, so that a joined server can present
 * a person's old receipt and the chain it stored. One run at a time (`rehome-already-open`); X must already be `revoked` (`server-not-revoked`:
 * the operator runs `server-revoke` first, which also sets `servers.revoked_at`, the time every hop is judged against). It signs nothing.
 *
 * The server row is read `FOR SHARE`: a revoke of X takes the row lock, so X cannot be revoked and opened in one breath, and a run cannot
 * be opened for a server that is only suspended.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';

export async function openRehome(tx: Prisma.TransactionClient, input: { serverId: string }): Promise<void> {
  if ((await tx.rehomeRun.count()) > 0) throw new OperatorError('rehome-already-open');
  const rows = await tx.$queryRaw<{ state: string; revoked_at: Date | null }[]>`SELECT state::text AS state, revoked_at FROM servers WHERE id = ${input.serverId} FOR SHARE`;
  const server = rows[0];
  if (!server) throw new OperatorError('server-unknown');
  if (server.state !== 'revoked' || server.revoked_at === null) throw new OperatorError('server-not-revoked');
  try {
    await tx.rehomeRun.create({ data: { serverId: input.serverId } });
  } catch {
    // The unique index `rehome_runs_single`: another run was opened between the count and the insert.
    throw new OperatorError('rehome-already-open');
  }
}
