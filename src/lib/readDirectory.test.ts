/** R7 follow-up (#69 item 9): a state the registry does not know is left out and noted, not cast and served. Rows come from a stub, since the database enums cannot hold an unknown state. */
import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '../generated/prisma/index.js';
import { captureOutput } from '../test/canary.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { readDirectory } from './readDirectory.js';

const X = 'A'.repeat(43);
const ed = { kty: 'OKP', crv: 'Ed25519', x: X };
const rk = publicOf(newP256Jwk()) as object;

interface Row { server_id: string; base_url: string; server_state: string; handle_prefix: string; kid: string | null; public_jwk: unknown; key_state: string | null }
let n = 0; // the damaged-row log keeps one line a day per id, across tests of this file: every test uses ids of its own
const row = (over: Partial<Row>): Row => ({ server_id: 'a', base_url: 'https://a.example.test', server_state: 'joined', handle_prefix: 'tmp-aa-', kid: 'ka', public_jwk: ed, key_state: 'active', ...over });

/** A client whose two queries (servers with keys, then registry keys) answer these rows. */
function stub(servers: Row[], registry: Array<{ kid: string; public_jwk: unknown; state: string }>): PrismaClient {
  let call = 0;
  return { $queryRaw: async () => (call++ === 0 ? servers : registry) } as unknown as PrismaClient;
}

const read = async (db: PrismaClient) => {
  let d!: Awaited<ReturnType<typeof readDirectory>>;
  const captured = await captureOutput(async () => { d = await readDirectory(db); });
  return { d, lines: captured.logs.split('directory.row_unreadable').length - 1, logs: captured.logs };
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

  it.each(['pending', 'frozen', ''])('a server of state %j is left out, with its keys, and noted', async (state) => {
    const id = `bad-${n++}`;
    const { d, lines } = await read(stub([row({ server_id: id, server_state: state, kid: `${id}-k1` }), row({ server_id: id, server_state: state, kid: `${id}-k2` }), row({ server_id: 'b', kid: 'kb' })], []));
    expect(d.servers.map((s) => s.id)).toEqual(['b']);
    expect(lines).toBe(1);
  });

  it('a server key of unknown state is left out and noted; the server and its other keys stay', async () => {
    const { d, lines, logs } = await read(stub([row({ kid: 'k1' }), row({ kid: 'k2', key_state: 'paused' })], []));
    expect(d.servers[0]!.keys.map((k) => k.kid)).toEqual(['k1']);
    expect(lines).toBe(1);
    expect(logs).not.toContain('k2');
  });

  it('a registry key of unknown state is left out and noted', async () => {
    const { d, lines, logs } = await read(stub([], [{ kid: 'r1', public_jwk: rk, state: 'current' }, { kid: 'r2', public_jwk: rk, state: 'exposed' }]));
    expect(d.registryKeys.map((k) => k.kid)).toEqual(['r1']);
    expect(lines).toBe(1);
    expect(logs).not.toContain('r2');
  });
});
