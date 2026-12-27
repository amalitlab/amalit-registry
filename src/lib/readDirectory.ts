/**
 * The directory (`GET /v1/directory`, R7): every `joined`, `suspended` and `revoked` server, listed or not, with ALL its keys
 * in every state; no `pending` server; and the registry's keys with their states, `revoked` ones included. Two queries.
 * Nothing private: no push address, note, limit or feed position is read.
 *
 * Each key is REBUILT from its public members (`kty`, `crv`, `x`, and `y` for a registry key), so nothing else a row holds is
 * ever served. A row that cannot be read is left out and noted (`directory.row_unreadable`, no kid, no key: U4, U5; once a
 * day per kid): a missing key fails safe, because the verifier refuses what it cannot find.
 * Servers are ordered by id and keys by kid, bytewise, so the same data has the same bytes and the same ETag.
 */
import type { Directory, DirectoryRegistryKeyState, DirectoryServerKeyState, DirectoryServerState } from '@amalit/registry-client';
import type { PrismaClient } from '../generated/prisma/index.js';
import { publicKeyOf } from './addServer.js';
import { createDamagedRowLog } from './damagedRowLog.js';
import { log } from './log.js';
import { publicP256Of } from './p256Jwk.js';

const noteUnreadable = createDamagedRowLog({
  cap: 1000,
  intervalMs: 24 * 60 * 60 * 1000,
  emit: (line) => log.warn(line),
  unreadableLine: 'directory.row_unreadable',
  capLine: 'directory.row_unreadable.cap_reached',
});

/** `{ kty, crv, x }` of an Ed25519 key, rebuilt from those three members only (any other member is dropped, a `d` too). */
function publicEd25519Of(value: unknown): { kty: string; crv: string; x: string } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  try {
    return publicKeyOf({ kty: v.kty, crv: v.crv, x: v.x });
  } catch {
    return null;
  }
}

interface ServerKeyRow {
  server_id: string;
  base_url: string;
  server_state: DirectoryServerState;
  handle_prefix: string;
  kid: string | null;
  public_jwk: unknown;
  key_state: DirectoryServerKeyState | null;
}

export async function readDirectory(db: PrismaClient): Promise<Directory> {
  const [rows, registryRows] = await Promise.all([
    db.$queryRaw<ServerKeyRow[]>`
      SELECT s.id AS server_id, s.base_url, s.state::text AS server_state, s.handle_prefix,
             k.kid, k.public_jwk, k.state::text AS key_state
      FROM servers s LEFT JOIN server_keys k ON k.server_id = s.id
      WHERE s.state <> 'pending'
      ORDER BY s.id COLLATE "C", k.kid COLLATE "C"`,
    db.$queryRaw<{ kid: string; public_jwk: unknown; state: DirectoryRegistryKeyState }[]>`
      SELECT kid, public_jwk, state::text AS state FROM registry_keys ORDER BY kid COLLATE "C"`,
  ]);

  const servers: Directory['servers'] = [];
  for (const row of rows) {
    let server = servers[servers.length - 1];
    if (server?.id !== row.server_id) {
      server = { id: row.server_id, url: row.base_url, state: row.server_state, handlePrefix: row.handle_prefix, keys: [] };
      servers.push(server);
    }
    if (row.kid === null || row.key_state === null) continue;
    const publicJwk = publicEd25519Of(row.public_jwk);
    if (!publicJwk) {
      noteUnreadable(row.kid, Date.now());
      continue;
    }
    server.keys.push({ kid: row.kid, publicJwk, state: row.key_state });
  }

  const registryKeys: Directory['registryKeys'] = [];
  for (const row of registryRows) {
    const publicJwk = publicP256Of(row.public_jwk);
    if (!publicJwk) {
      noteUnreadable(row.kid, Date.now());
      continue;
    }
    registryKeys.push({ kid: row.kid, publicJwk, state: row.state });
  }
  return { servers, registryKeys };
}
