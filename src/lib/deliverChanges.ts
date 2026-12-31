/**
 * One round of the push for one server (R8b, amalit-registry#14): `deliverChanges(deps, serverId)` is `'skipped'` (the server is not
 * `joined`, has no `push_url`, or does not exist), `'idle'` (nothing after its position), `'sent'` or `'failed'`.
 *
 * Read the server, then up to {@link BATCH} changes with `seq > push_acked_seq` IN ORDER from the database (never from memory), get
 * each one's token (`ChangeTokens`: the KMS signs a change once), and post them. A 204 moves the position with `GREATEST` (a late
 * answer never moves it down) and clears `push_failing_since`. Anything else a SERVER did (another status, a redirect, a timeout, a
 * refused or unreachable address) sets `push_failing_since` once per stretch (`COALESCE`, so a later failure does not move it), then
 * `flagUnreachable` writes the 24-hour event if it is due.
 *
 * **The registry's own failure is not a server's** (Victor's delta 2): if signing or a database read throws, the error is thrown out
 * of here, `push_failing_since` is not touched, and nothing was sent (all of a batch's tokens exist before the first byte is posted),
 * so the caller retries and nothing is skipped. A server is never marked unreachable because the KMS was down.
 *
 * Delivery may be twice (a 204 lost on the way, a takeover); a server skips a `seq` at or below its cursor. Nothing here makes it
 * exactly-once, and nothing depends on the identity: every joined server is treated alike (U14). The failure log line holds the
 * server, the result class and the batch's `seq` range: no identity id, no address, no response (U4, U5).
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { ChangeTokens } from './changeTokens.js';
import { flagUnreachable } from './flagUnreachable.js';
import { log } from './log.js';
import type { PushResult } from './postChanges.js';

export const BATCH = 100;

export interface DeliverDeps {
  db: PrismaClient;
  tokens: Pick<ChangeTokens, 'get' | 'noop'>;
  post: (url: string, tokens: string[]) => Promise<PushResult>;
  failFlagHours: number;
}

export type Round = 'idle' | 'sent' | 'failed' | 'skipped';

export async function deliverChanges(deps: DeliverDeps, serverId: string): Promise<Round> {
  const { db } = deps;
  const [server] = await db.$queryRaw<{ state: string; push_url: string | null; push_acked_seq: bigint }[]>`
    SELECT state::text AS state, push_url, push_acked_seq FROM servers WHERE id = ${serverId}`;
  if (!server || server.state !== 'joined' || server.push_url === null) return 'skipped';

  // R14a: while a reissue runs, a joined server is told of the new key by ONE no-op token before anything else (the delta "the push at the open").
  // It takes no number and is no row of the feed; a 204 does not move `push_acked_seq`; `reissue_told` remembers the server was told, and a
  // failure is retried with the push's pauses until the server answers 204 or the run closes. Signed under the host's key, which the sign-time
  // check allows only if it is the new one: a host that has not restarted fails here, and nothing is marked against the server.
  const notice = await db.$queryRaw<{ last_seq: bigint }[]>`
    SELECT f.last_seq FROM feed_state f
    WHERE f.id = 1 AND EXISTS (SELECT 1 FROM reissue_runs) AND NOT EXISTS (SELECT 1 FROM reissue_told t WHERE t.server_id = ${serverId})`;
  if (notice[0]) {
    const token = await deps.tokens.noop(Number(notice[0].last_seq));
    const told = await deps.post(server.push_url, [token]);
    if (told === 'ok') {
      await db.$executeRaw`
        INSERT INTO reissue_told (server_id) SELECT ${serverId} WHERE EXISTS (SELECT 1 FROM reissue_runs) ON CONFLICT (server_id) DO NOTHING`;
      await db.$executeRaw`UPDATE servers SET push_failing_since = NULL WHERE id = ${serverId}`;
      return 'sent';
    }
    await db.$executeRaw`UPDATE servers SET push_failing_since = COALESCE(push_failing_since, now()) WHERE id = ${serverId}`;
    log.warn({ server: serverId, result: told }, 'push.failed');
    await flagUnreachable(db, serverId, deps.failFlagHours);
    return 'failed';
  }

  const changes = await db.$queryRaw<{ seq: bigint; identity_id: string; change: 'suspended' | 'lifted' }[]>`
    SELECT seq, identity_id, change::text AS change FROM identity_changes WHERE seq > ${server.push_acked_seq} ORDER BY seq LIMIT ${BATCH}`;
  if (changes.length === 0) return 'idle';

  const tokens: string[] = [];
  for (const c of changes) tokens.push(await deps.tokens.get({ seq: Number(c.seq), id: c.identity_id, change: c.change }));
  const first = Number(changes[0]!.seq);
  const last = Number(changes[changes.length - 1]!.seq);

  const result = await deps.post(server.push_url, tokens);
  if (result === 'ok') {
    await db.$executeRaw`UPDATE servers SET push_acked_seq = GREATEST(push_acked_seq, ${last}::bigint), push_failing_since = NULL WHERE id = ${serverId}`;
    return 'sent';
  }
  await db.$executeRaw`UPDATE servers SET push_failing_since = COALESCE(push_failing_since, now()) WHERE id = ${serverId}`;
  log.warn({ server: serverId, result, from: first, to: last }, 'push.failed');
  await flagUnreachable(db, serverId, deps.failFlagHours);
  return 'failed';
}
