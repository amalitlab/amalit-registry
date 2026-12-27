/**
 * The directory (`GET /v1/directory`, R7): every `joined`, `suspended` and `revoked` server, listed or not, with ALL its keys
 * in every state; no `pending` server; and the registry's keys with their states, `revoked` ones included. Two queries.
 * Nothing private: no push address, note, limit or feed position is read.
 *
 * Each key is REBUILT from its public members (`kty`, `crv`, `x`, and `y` for a registry key), so nothing else a row holds is
 * ever served. A row that cannot be read is left out and noted (`directory.row_unreadable`, no kid, no key: U4, U5; once a
 * day per kid): a missing key fails safe, because the verifier refuses what it cannot find.
 * A server or key whose state is not one this type knows (the database enums cannot hold one today, but they can grow before this
 * code does) is left out and noted the same way, not cast and served: the verifier then refuses what it cannot find (#69).
 * Servers are ordered by id and keys by kid, bytewise, so the same data has the same bytes and the same ETag.
 *
 * Two statements, not one transaction: each sees one moment, and all the registry's keys are read in ONE statement, so a rotation
 * cannot be half seen. The servers' keys do not depend on the registry's keys. A default transaction would not close the gap
 * either: under READ COMMITTED each statement takes its own snapshot (#69 item 8, dropped at the gate).
 */
import type { Directory, DirectoryRegistryKeyState, DirectoryServerKeyState, DirectoryServerState } from '@amalit/registry-client';
import type { PrismaClient } from '../generated/prisma/index.js';
import { parsePublicEd25519 } from './ed25519Jwk.js';
import { createDamagedRowLog } from './damagedRowLog.js';
import { log } from './log.js';
import { publicP256Of } from './p256Jwk.js';

// Each table lists every state of the client's type and no other (`satisfies Record<State, true>`): a state added to the type fails the
// build here until it is listed, and a guard narrows a database string to the type, so no cast is needed (#82 F2).
const SERVER_STATES = { joined: true, suspended: true, revoked: true } satisfies Record<DirectoryServerState, true>;
const SERVER_KEY_STATES = { active: true, retired: true, revoked: true } satisfies Record<DirectoryServerKeyState, true>;
const REGISTRY_KEY_STATES = { current: true, verify_only: true, reissue_only: true, revoked: true } satisfies Record<DirectoryRegistryKeyState, true>;
const isServerState = (v: string): v is DirectoryServerState => Object.hasOwn(SERVER_STATES, v);
const isServerKeyState = (v: string): v is DirectoryServerKeyState => Object.hasOwn(SERVER_KEY_STATES, v);
const isRegistryKeyState = (v: string): v is DirectoryRegistryKeyState => Object.hasOwn(REGISTRY_KEY_STATES, v);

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
  return parsePublicEd25519({ kty: v.kty, crv: v.crv, x: v.x });
}

interface ServerKeyRow {
  server_id: string;
  base_url: string;
  server_state: string;
  handle_prefix: string;
  kid: string | null;
  public_jwk: unknown;
  key_state: string | null;
}

/** The log a damaged row is noted in: server ids and key ids are in separate namespaces of it (`server:`, `key:`). A test passes its own (#82 F4). */
export async function readDirectory(db: PrismaClient, note: (id: string, now: number) => void = noteUnreadable): Promise<Directory> {
  const [rows, registryRows] = await Promise.all([
    db.$queryRaw<ServerKeyRow[]>`
      SELECT s.id AS server_id, s.base_url, s.state::text AS server_state, s.handle_prefix,
             k.kid, k.public_jwk, k.state::text AS key_state
      FROM servers s LEFT JOIN server_keys k ON k.server_id = s.id
      WHERE s.state <> 'pending'
      ORDER BY s.id COLLATE "C", k.kid COLLATE "C"`,
    db.$queryRaw<{ kid: string; public_jwk: unknown; state: string }[]>`
      SELECT kid, public_jwk, state::text AS state FROM registry_keys ORDER BY kid COLLATE "C"`,
  ]);

  const servers: Directory['servers'] = [];
  let skipped: string | null = null; // the server last left out: its other key rows are not noted again
  for (const row of rows) {
    // A server of a state this type does not know is left out with all its keys, and noted once (the log also keeps one line a day per id).
    if (!isServerState(row.server_state)) {
      if (skipped !== row.server_id) note(`server:${row.server_id}`, Date.now());
      skipped = row.server_id;
      continue;
    }
    let server = servers[servers.length - 1];
    if (server?.id !== row.server_id) {
      server = { id: row.server_id, url: row.base_url, state: row.server_state, handlePrefix: row.handle_prefix, keys: [] };
      servers.push(server);
    }
    if (row.kid === null || row.key_state === null) continue; // a server with no key
    const publicJwk = publicEd25519Of(row.public_jwk);
    if (!publicJwk || !isServerKeyState(row.key_state)) {
      note(`key:${row.kid}`, Date.now());
      continue;
    }
    server.keys.push({ kid: row.kid, publicJwk, state: row.key_state });
  }

  const registryKeys: Directory['registryKeys'] = [];
  for (const row of registryRows) {
    const publicJwk = publicP256Of(row.public_jwk);
    if (!publicJwk || !isRegistryKeyState(row.state)) {
      note(`key:${row.kid}`, Date.now());
      continue;
    }
    registryKeys.push({ kid: row.kid, publicJwk, state: row.state });
  }
  return { servers, registryKeys };
}
