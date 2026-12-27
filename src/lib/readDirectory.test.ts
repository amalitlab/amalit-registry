/** R7 follow-up (#69 item 9): a state the registry does not know is left out and noted, not cast and served. Rows come from a stub, since the database enums cannot hold an unknown state. */
import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '../generated/prisma/index.js';
import { captureOutput } from '../test/canary.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { createDamagedRowLog } from './damagedRowLog.js';
import { readDirectory } from './readDirectory.js';

const X = 'A'.repeat(43);
const ed = { kty: 'OKP', crv: 'Ed25519', x: X };
const rk = publicOf(newP256Jwk()) as object;

interface Row { server_id: string; base_url: string; server_state: string; handle_prefix: string; kid: string | null; public_jwk: unknown; key_state: string | null }
const row = (over: Partial<Row>): Row => ({ server_id: 'a', base_url: 'https://a.example.test', server_state: 'joined', handle_prefix: 'tmp-aa-', kid: 'ka', public_jwk: ed, key_state: 'active', ...over });

/** A client whose two queries (servers with keys, then registry keys) answer these rows. */
function stub(servers: Row[], registry: Array<{ kid: string; public_jwk: unknown; state: string }>): PrismaClient {
  let call = 0;
  return { $queryRaw: async () => (call++ === 0 ? servers : registry) } as unknown as PrismaClient;
}

const DAY = 24 * 60 * 60 * 1000;
const INHERITED = ['toString', 'constructor', '__proto__', 'hasOwnProperty'];
/** Each call has a log of its own (#82 F4): no test depends on what another logged, or on the order of the tests. */
const read = async (db: PrismaClient) => {
  const lines: string[] = [];
  const keys: string[] = [];
  const note = createDamagedRowLog({ cap: 1000, intervalMs: DAY, emit: (l) => lines.push(l), unreadableLine: 'directory.row_unreadable', capLine: 'directory.row_unreadable.cap_reached' });
  const spy = (id: string, now: number): void => { keys.push(id); note(id, now); };
  const d = await readDirectory(db, spy);
  return { d, lines: lines.length, logs: lines.join('\n'), keys };
};

describe('readDirectory: states the registry does not know', () => {
  it('serves every known state as it is', async () => {
    const { d, lines } = await read(stub(
      [row({}), row({ server_id: 'b', kid: 'kb', server_state: 'suspended', key_state: 'retired' }), row({ server_id: 'c', kid: 'kc', server_state: 'revoked', key_state: 'revoked' })],
      ['current', 'verify_only', 'reissue_only', 'revoked'].map((state, i) => ({ kid: `r${i}`, public_jwk: rk, state })),
    ));
    expect(d.servers.map((s) => [s.id, s.state, s.keys.map((k) => k.state)])).toEqual([['a', 'joined', ['active']], ['b', 'suspended', ['retired']], ['c', 'revoked', ['revoked']]]);
    expect(d.registryKeys.map((k) => k.state)).toEqual(['current', 'verify_only', 'reissue_only', 'revoked']);
    expect(lines).toBe(0);
  });

  // 'pending' is a real state the SQL leaves out; these are states no enum holds today.
  // `toString`, `constructor`, `__proto__` and `hasOwnProperty` are properties of every object: a guard written as `v in TABLE` takes them for states (#89).
  it.each(['frozen', 'Joined', '', ...INHERITED])('a server of state %j is left out, with its keys, and noted ONCE (not once per key)', async (state) => {
    const id = 'bad-server';
    const { d, lines, keys, logs } = await read(stub([row({ server_id: id, server_state: state, kid: 'bk1' }), row({ server_id: id, server_state: state, kid: 'bk2' }), row({ server_id: id, server_state: state, kid: 'bk3' }), row({ server_id: 'b', kid: 'kb' })], []));
    expect(d.servers.map((s) => s.id)).toEqual(['b']);
    expect(keys).toHaveLength(1);
    expect(lines).toBe(1);
    expect(logs).not.toContain(id);
  });

  it('the log keeps server ids and key ids in separate namespaces', async () => {
    const { keys } = await read(stub([row({ server_id: 'same', server_state: 'frozen', kid: 'x1' }), row({ server_id: 'b', kid: 'same', key_state: 'paused' })], []));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(keys.every((k) => k !== 'same')).toBe(true);
  });

  it('a server with no key (kid null in the join) is listed with keys: [] and noted for nothing', async () => {
    const { d, lines, keys } = await read(stub([row({ kid: null, key_state: null, public_jwk: null })], []));
    expect(d.servers.map((s) => [s.id, s.keys])).toEqual([['a', []]]);
    expect(lines).toBe(0);
    expect(keys).toEqual([]);
  });

  it.each(['paused', ...INHERITED])('a server key of state %j is left out and noted; the server and its other keys stay', async (state) => {
    const { d, lines, logs } = await read(stub([row({ kid: 'k1' }), row({ kid: 'k2', key_state: state })], []));
    expect(d.servers[0]!.keys.map((k) => k.kid)).toEqual(['k1']);
    expect(lines).toBe(1);
    expect(logs).not.toContain('k2');
  });

  it.each(['exposed', ...INHERITED])('a registry key of state %j is left out and noted', async (state) => {
    const { d, lines, logs } = await read(stub([], [{ kid: 'r1', public_jwk: rk, state: 'current' }, { kid: 'r2', public_jwk: rk, state }]));
    expect(d.registryKeys.map((k) => k.kid)).toEqual(['r1']);
    expect(lines).toBe(1);
    expect(logs).not.toContain('r2');
  });
});
