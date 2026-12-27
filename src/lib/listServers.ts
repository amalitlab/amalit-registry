/**
 * The public server list (`GET /v1/servers`, R7): every server with `listed = true`, in ANY state (`listed` is independent of
 * `state`, D-2026-12-25-011; a `pending` server is included ON PURPOSE: only the operator lists a server and the default is unlisted, and
 * the entry carries its state so an app can label it, amalit-registry#69), by display name and then id. Each entry holds `id`, `name`, `url`, `region` and `state` and
 * nothing else: no key, no push address, no note, no prefix, no limit. The order is bytewise (`COLLATE "C"`), so the same data
 * has the same bytes, and so the same ETag, on any database.
 */
import type { PrismaClient } from '../generated/prisma/index.js';

export interface ListedServer {
  id: string;
  name: string;
  url: string;
  region: string;
  state: string;
}

export async function listServers(db: PrismaClient): Promise<{ servers: ListedServer[] }> {
  const servers = await db.$queryRaw<ListedServer[]>`
    SELECT id, display_name AS name, base_url AS url, region, state::text AS state
    FROM servers WHERE listed
    ORDER BY display_name COLLATE "C", id COLLATE "C"`;
  return { servers };
}
