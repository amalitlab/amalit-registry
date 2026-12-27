import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from './db.js';
import { SEED_RESERVED_WORDS } from '../lib/reservedWords.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const ID = 'a'.repeat(32);
const ID2 = 'b'.repeat(32);
const HASH = `decode('${'ab'.repeat(32)}', 'hex')`;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

/**
 * The statement fails, and with the named constraint or index (a check, unique or foreign-key violation), or with the
 * SQLSTATE code given instead of a name (an enum value outside its type is 22P02, and has no constraint).
 */
async function refuses(sql: string, constraint: string, sqlstate?: string): Promise<void> {
  let err: { constraint?: string; code?: string } | undefined;
  try {
    await pool.query(sql);
  } catch (e) {
    err = e as { constraint?: string; code?: string };
  }
  expect(err, `expected a refusal by ${constraint}`).toBeDefined();
  if (sqlstate) expect(err!.code).toBe(sqlstate);
  else expect(err!.constraint).toBe(constraint);
}

const addServer = (id: string, prefix = 'tmp-eu-', url = `https://${id}.example`) =>
  `INSERT INTO servers (id, display_name, base_url, region, handle_prefix) VALUES ('${id}', 'S', '${url}', 'eu', '${prefix}')`;

describe('the database refuses', () => {
  it.each(['Holger', '-abc', 'abc-', 'a b', 'a'.repeat(65), ''])('a name outside the root rule: %j', async (name) => {
    await refuses(`INSERT INTO handles (name, state) VALUES ('${name}', 'active')`, 'chk_handles_name_root');
  });

  it('accepts a name at the edges of the rule', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state) VALUES ('a', 'active'), ('${'a'.repeat(64)}', 'active'), ('a.b_c-d', 'active')`);
  });

  it('a name that is an identity id (32 hex characters), whatever wrote the row', async () => {
    await refuses(`INSERT INTO handles (name, state) VALUES ('${ID}', 'active')`, 'chk_handles_name_not_id');
    // 32 characters that are not all hex, and 33 hex characters, are not ID-shaped: the check covers exactly the id.
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state) VALUES ('${'a'.repeat(31)}g', 'active'), ('${'a'.repeat(33)}', 'active')`);
  });

  it('a hash with no expiry, and an expiry with no hash', async () => {
    await refuses(`INSERT INTO handles (name, state, reservation_hash) VALUES ('x1', 'reserved', ${HASH})`, 'chk_handles_window_pair');
    await refuses(`INSERT INTO handles (name, state, reservation_expires_at) VALUES ('x2', 'reserved', now())`, 'chk_handles_window_pair');
  });

  it('a pending row with no seal', async () => {
    await refuses(
      `INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('x3', 'pending', ${HASH}, now())`,
      'chk_handles_pending_complete',
    );
  });

  it('a seal on a row with no hash', async () => {
    await refuses(`INSERT INTO handles (name, state, confirm_seal) VALUES ('x4', 'active', '\\x01')`, 'chk_handles_seal_needs_window');
  });

  it('a hash that is not 32 bytes', async () => {
    await refuses(
      `INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('x5', 'reserved', '\\x0102', now())`,
      'chk_handles_hash_len',
    );
  });

  it.each(['a'.repeat(31), 'a'.repeat(33), 'A'.repeat(32), `${'a'.repeat(31)}g`])('an identity id that is not 32 lower-case hex: %s', async (id) => {
    await refuses(`INSERT INTO identities (id) VALUES ('${id}')`, 'chk_identities_id');
  });

  // A lift deletes the row (#111): a suspension row exists only while it is open, so one row per server and id, plain unique.
  it('a second suspension for one server and id is refused; once the first is lifted (its row deleted) a new one is allowed', async () => {
    await testDb.$executeRawUnsafe(addServer('eu'));
    await testDb.$executeRawUnsafe(`INSERT INTO identities (id) VALUES ('${ID}')`);
    await testDb.$executeRawUnsafe(`INSERT INTO identity_suspensions (identity_id, server_id) VALUES ('${ID}', 'eu')`);
    await refuses(`INSERT INTO identity_suspensions (identity_id, server_id) VALUES ('${ID}', 'eu')`, 'identity_suspensions_identity_id_server_id_key');
    await testDb.$executeRawUnsafe(`DELETE FROM identity_suspensions`);
    await testDb.$executeRawUnsafe(`INSERT INTO identity_suspensions (identity_id, server_id) VALUES ('${ID}', 'eu')`);
  });

  it('identity_suspensions has no lifted_at column, and no partial index: the unique index covers every row', async () => {
    const cols = await testDb.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = 'identity_suspensions' ORDER BY column_name`;
    expect(cols.map((c) => c.column_name)).toEqual(['created_at', 'id', 'identity_id', 'server_id']);
    const idx = await testDb.$queryRaw<{ indexname: string; indexdef: string }[]>`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'identity_suspensions' AND indexname <> 'identity_suspensions_pkey'`;
    expect(idx).toHaveLength(1);
    expect(idx[0]!.indexdef).toMatch(/UNIQUE INDEX identity_suspensions_identity_id_server_id_key .*\(identity_id, server_id\)$/);
  });

  // #30 item 7 (U14): both foreign keys of identity_suspensions hold. With either dropped, every other test stayed green.
  it('a suspension of an id that is not an identity, or on a server that does not exist (U14)', async () => {
    await testDb.$executeRawUnsafe(addServer('eu'));
    await testDb.$executeRawUnsafe(`INSERT INTO identities (id) VALUES ('${ID}')`);
    await refuses(`INSERT INTO identity_suspensions (identity_id, server_id) VALUES ('${ID2}', 'eu')`, 'identity_suspensions_identity_id_fkey', '23503');
    await refuses(`INSERT INTO identity_suspensions (identity_id, server_id) VALUES ('${ID}', 'nowhere')`, 'identity_suspensions_server_id_fkey', '23503');
    expect(await testDb.identitySuspension.count()).toBe(0);
  });

  it('an identity or a server with a suspension cannot be deleted (U14: restrict, not cascade)', async () => {
    await testDb.$executeRawUnsafe(addServer('eu'));
    await testDb.$executeRawUnsafe(`INSERT INTO identities (id) VALUES ('${ID}')`);
    await testDb.$executeRawUnsafe(`INSERT INTO identity_suspensions (identity_id, server_id) VALUES ('${ID}', 'eu')`);
    await refuses(`DELETE FROM identities WHERE id = '${ID}'`, 'identity_suspensions_identity_id_fkey', '23503');
    await refuses(`DELETE FROM servers WHERE id = 'eu'`, 'identity_suspensions_server_id_fkey', '23503');
    expect(await testDb.identitySuspension.count()).toBe(1);
  });

  it('a second feed_state row', async () => {
    await refuses(`INSERT INTO feed_state (id) VALUES (2)`, 'chk_feed_state_single');
    await refuses(`INSERT INTO feed_state (id) VALUES (1)`, 'feed_state_pkey');
  });

  it('a prefix_length outside 0 to 32', async () => {
    await refuses(`UPDATE feed_state SET prefix_length = 33`, 'chk_feed_state_prefix_length');
  });

  it('a handle_prefix used twice, and one outside tmp-<2 to 8 letters or digits>-', async () => {
    await testDb.$executeRawUnsafe(addServer('eu'));
    await refuses(addServer('us', 'tmp-eu-'), 'servers_handle_prefix_key');
    for (const bad of ['tmp-e-', 'tmp-abcdefghi-', 'tmp-EU-', 'tmp-eu', 'xmp-eu-', 'tmp-e_u-']) {
      await refuses(addServer('zz', bad, 'https://zz.example'), 'chk_servers_handle_prefix');
    }
  });

  it('a server id outside the pattern, and a base_url used twice', async () => {
    await refuses(addServer('-eu', 'tmp-aa-'), 'chk_servers_id');
    await refuses(addServer('EU', 'tmp-aa-'), 'chk_servers_id');
    await testDb.$executeRawUnsafe(addServer('eu'));
    await refuses(addServer('us', 'tmp-us-', 'https://eu.example'), 'servers_base_url_key');
  });

  it('a server state outside the four', async () => {
    await refuses(
      `INSERT INTO servers (id, display_name, base_url, region, handle_prefix, state) VALUES ('eu', 'S', 'https://eu.example', 'eu', 'tmp-eu-', 'gone')`,
      'server_state', '22P02',
    );
  });

  it('a second current registry key', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO registry_keys (kid, public_jwk, state) VALUES ('k1', '{}', 'current')`);
    await refuses(`INSERT INTO registry_keys (kid, public_jwk, state) VALUES ('k2', '{}', 'current')`, 'registry_keys_one_current');
    await testDb.$executeRawUnsafe(`INSERT INTO registry_keys (kid, public_jwk, state) VALUES ('k2', '{}', 'verify_only')`);
  });

  it('a foreign key to a missing identity or server, and a delete that leaves a child (RESTRICT)', async () => {
    await refuses(`INSERT INTO operator_blocks (identity_id, kind) VALUES ('${ID2}', 'deleted')`, 'operator_blocks_identity_id_fkey');
    await refuses(`INSERT INTO identity_changes (seq, identity_id, change) VALUES (1, '${ID2}', 'suspended')`, 'identity_changes_identity_id_fkey');
    await refuses(`INSERT INTO server_keys (kid, server_id, public_jwk, state) VALUES ('k', 'eu', '{}', 'active')`, 'server_keys_server_id_fkey');
    await refuses(`INSERT INTO server_counters (server_id, class, day) VALUES ('eu', 'claim', current_date)`, 'server_counters_server_id_fkey');
    await testDb.$executeRawUnsafe(addServer('eu'));
    await testDb.$executeRawUnsafe(`INSERT INTO server_keys (kid, server_id, public_jwk, state) VALUES ('k', 'eu', '{}', 'active')`);
    await refuses(`DELETE FROM servers WHERE id = 'eu'`, 'server_keys_server_id_fkey');
  });
});

describe('the seed', () => {
  // Reads what the MIGRATIONS seed, not resetDb()'s copy of it: every migration is applied in a scratch schema.
  it('has one feed_state row at 0 and 0, and exactly the ten reserved words, each with the other columns empty', async () => {
    const schema = `seedcheck_${process.pid}`;
    const dir = fileURLToPath(new URL('../../prisma/migrations/', import.meta.url));
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
      for (const name of readdirSync(dir).filter((n) => /^\d{14}_/.test(n)).sort()) {
        await client.query(readFileSync(`${dir}${name}/migration.sql`, 'utf8'));
      }
      const feed = await client.query('SELECT id, last_seq::text, prefix_length FROM feed_state');
      expect(feed.rows).toEqual([{ id: 1, last_seq: '0', prefix_length: 0 }]);
      const rows = (await client.query('SELECT * FROM handles ORDER BY name COLLATE "C"')).rows;
      expect(rows.map((r) => r.name)).toEqual([...SEED_RESERVED_WORDS].sort());
      for (const r of rows) {
        expect(r.state).toBe('reserved');
        expect([r.reservation_hash, r.reservation_expires_at, r.confirm_seal]).toEqual([null, null, null]);
      }
    } finally {
      await client.query(`SET search_path TO public; DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});

describe('the two tables have only their columns', () => {
  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await testDb.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ${table} ORDER BY column_name`
    ).map((r) => r.column_name);

  it('handles: name, state, reservation_hash, reservation_expires_at, confirm_seal', async () => {
    expect(await columnsOf('handles')).toEqual(['confirm_seal', 'name', 'reservation_expires_at', 'reservation_hash', 'state']);
  });

  it('identities: id, state', async () => {
    expect(await columnsOf('identities')).toEqual(['id', 'state']);
  });

  // U2 and U13 (#29 SECURITY F3): no moment is stored next to a name or an id, and the counters hold day totals only.
  it('U2: handles and identities hold no timestamp but the reservation deadline, and identities.id carries no time', async () => {
    const stamps = await testDb.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name IN ('handles', 'identities')
        AND (data_type LIKE 'timestamp%' OR data_type = 'date' OR data_type LIKE 'time%') ORDER BY 1, 2`;
    expect(stamps).toEqual([{ table_name: 'handles', column_name: 'reservation_expires_at' }]);
    const [idCheck] = await testDb.$queryRaw<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname = 'chk_identities_id' AND connamespace = current_schema()::regnamespace`;
    expect(idCheck.def).toContain('[0-9a-f]{32}');
  });

  it('U13: server_counters holds day totals only: server, class, day (a date) and count', async () => {
    const cols = await testDb.$queryRaw<{ column_name: string; data_type: string }[]>`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'server_counters' ORDER BY column_name`;
    expect(cols).toEqual([
      { column_name: 'class', data_type: 'text' },
      { column_name: 'count', data_type: 'bigint' },
      { column_name: 'day', data_type: 'date' },
      { column_name: 'server_id', data_type: 'text' },
    ]);
  });
});
