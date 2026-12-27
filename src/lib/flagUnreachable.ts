/**
 * The flag for a server unreachable for long (R8b, amalit-registry#14): when a server's `push_failing_since` is more than
 * `hours` old (the database's clock), ONE `operator_events` row is written for that failing stretch (`actor: 'system'`, `action:
 * 'push-failing'`, `targetKind: 'server'`, `target: <server id>`). The server stays `joined`: the operator decides whether to
 * suspend or revoke it. The row holds no identity id, no address and no response (U4, U5).
 *
 * Once per stretch: no row is written when one exists with `created_at` after `push_failing_since`. The server's row is locked
 * `FOR UPDATE` first, so two hosts (a takeover) or two rounds at once write one row. A stretch ends when a 204 clears
 * `push_failing_since`; the next stretch has a later `push_failing_since`, so its first event is not suppressed by the old one.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { recordOperatorEvent } from './recordOperatorEvent.js';

export const PUSH_FAILING_ACTION = 'push-failing';

/** True when this call wrote the event. */
export async function flagUnreachable(db: PrismaClient, serverId: string, hours: number): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ due: boolean }[]>`
      SELECT push_failing_since IS NOT NULL AND push_failing_since < now() - make_interval(hours => ${hours}::int) AS due
      FROM servers WHERE id = ${serverId} FOR UPDATE`;
    if (rows[0]?.due !== true) return false;
    const already = await tx.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM operator_events e, servers s
      WHERE s.id = ${serverId} AND e.action = ${PUSH_FAILING_ACTION} AND e.target_kind = 'server' AND e.target = ${serverId}
        AND e.created_at > s.push_failing_since LIMIT 1`;
    if (already.length > 0) return false;
    await recordOperatorEvent(tx, { actor: 'system', action: PUSH_FAILING_ACTION, targetKind: 'server', target: serverId });
    return true;
  });
}
