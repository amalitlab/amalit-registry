/** R3a: the six operator scripts. Each runs one operation and one operator event in the SAME transaction and prints `ok` or `failed: <reason>`. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetDb, testDb } from '../test/db.js';
import { newPublicJwk, seedServer } from '../test/serverFixtures.js';
import { executeAdmin } from './runAdmin.js';
import { serverAdd, serverApprove, serverRevoke, serverSet, serverSuspend, serverUnsuspend } from './serverScripts.js';
import { OperatorError } from '../lib/operatorError.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const dir = mkdtempSync(join(tmpdir(), 'reg-jwk-'));
const jwkFile = (jwk: unknown = newPublicJwk()): string => {
  const p = join(dir, `k-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(jwk));
  return p;
};
const addArgs = (over: Record<string, string> = {}): string[] =>
  Object.entries({ id: 'eu', name: 'Amalit EU', url: 'https://eu.example.test', region: 'eu', 'prefix-code': 'eu', 'public-jwk': jwkFile(), 'push-url': 'https://eu.example.test/p', ...over }).flatMap(([k, v]) => [`--${k}`, v]);
const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });

describe('the script frame learns OperatorError', () => {
  it('prints the reason word as itself, not INTERNAL', async () => {
    const out = await executeAdmin(async () => { throw new OperatorError('server-exists'); }, [], env);
    expect(out).toEqual({ code: 1, line: 'failed: server-exists' });
  });
});

describe('server-add', () => {
  it('adds the server and its key and writes exactly one event, in the same transaction; prints ok', async () => {
    expect(await executeAdmin(serverAdd, addArgs(), env)).toEqual({ code: 0, line: 'ok' });
    expect(await testDb.server.count()).toBe(1);
    expect(await testDb.serverKey.count()).toBe(1);
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'server-add', targetKind: 'server', target: 'eu' });
  });

  it('a refusal prints failed: <reason>, writes no event and changes nothing', async () => {
    await executeAdmin(serverAdd, addArgs(), env);
    const out = await executeAdmin(serverAdd, addArgs({ 'prefix-code': 'e2', 'public-jwk': jwkFile() }), env);
    expect(out).toEqual({ code: 1, line: 'failed: server-exists' });
    expect(await testDb.server.count()).toBe(1);
    expect(await events()).toHaveLength(1);
  });

  it('a missing argument, an unreadable key file or a key file that is not JSON is refused with a word and writes nothing', async () => {
    const without = (k: string) => addArgs().filter((_a, i, all) => all[i] !== `--${k}` && all[i - 1] !== `--${k}`);
    for (const k of ['id', 'name', 'url', 'region', 'prefix-code', 'public-jwk']) {
      const out = await executeAdmin(serverAdd, without(k), env);
      expect(out.code, k).toBe(1);
      expect(out.line, k).toMatch(/^failed: [A-Za-z_-]+$/);
    }
    expect((await executeAdmin(serverAdd, addArgs({ 'public-jwk': join(dir, 'missing.json') }), env)).line).toBe('failed: key-invalid');
    const notJson = join(dir, 'bad.json');
    writeFileSync(notJson, 'not json');
    expect((await executeAdmin(serverAdd, addArgs({ 'public-jwk': notJson }), env)).line).toBe('failed: key-invalid');
    expect(await testDb.server.count()).toBe(0);
    expect(await events()).toEqual([]);
  });

  it('prints neither the key nor a thumbprint, and the event holds neither', async () => {
    const jwk = newPublicJwk();
    const logs: string[] = [];
    const out = await executeAdmin(serverAdd, addArgs({ 'public-jwk': jwkFile(jwk) }), env);
    logs.push(out.line);
    expect(logs.join('')).not.toContain(jwk.x);
    expect(json(await events())).not.toContain(jwk.x);
  });
});

describe('approve, suspend, unsuspend', () => {
  it('walk a server pending -> joined -> suspended -> joined, one event each, with the action name of the script', async () => {
    await seedServer(testDb, 'a', 'pending');
    for (const [main, state, action] of [
      [serverApprove, 'joined', 'server-approve'],
      [serverSuspend, 'suspended', 'server-suspend'],
      [serverUnsuspend, 'joined', 'server-unsuspend'],
    ] as const) {
      expect(await executeAdmin(main, ['--id', 'a'], env)).toEqual({ code: 0, line: 'ok' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe(state);
      expect((await events()).at(-1)).toMatchObject({ actor: 'op', action, targetKind: 'server', target: 'a' });
    }
    expect(await events()).toHaveLength(3);
  });

  it('a refusal writes no event: approve a joined server, suspend a pending one, unsuspend a joined one, an unknown id', async () => {
    await seedServer(testDb, 'j', 'joined');
    await seedServer(testDb, 'p', 'pending', { prefix: 'pp' });
    expect((await executeAdmin(serverApprove, ['--id', 'j'], env)).line).toBe('failed: server-not-pending');
    expect((await executeAdmin(serverSuspend, ['--id', 'p'], env)).line).toBe('failed: server-not-joined');
    expect((await executeAdmin(serverUnsuspend, ['--id', 'j'], env)).line).toBe('failed: server-not-suspended');
    expect((await executeAdmin(serverApprove, ['--id', 'nope'], env)).line).toBe('failed: server-unknown');
    expect((await executeAdmin(serverApprove, [], env)).line).toBe('failed: BAD_REQUEST');
    expect(await events()).toEqual([]);
  });
});

describe('server-revoke', () => {
  it('needs the id typed twice: a mismatch or a missing --confirm refuses (confirm-mismatch) and changes nothing', async () => {
    await seedServer(testDb, 'a', 'joined');
    expect((await executeAdmin(serverRevoke, ['--id', 'a', '--confirm', 'b'], env)).line).toBe('failed: confirm-mismatch');
    expect((await executeAdmin(serverRevoke, ['--id', 'a'], env)).line).toBe('failed: confirm-mismatch');
    expect((await executeAdmin(serverRevoke, ['--id', 'a', '--confirm'], env)).line).toBe('failed: confirm-mismatch');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('joined');
    expect(await events()).toEqual([]);
  });

  it('revokes with the id typed twice, writes one event; revoking again is refused (server-not-revocable) with no second event', async () => {
    await seedServer(testDb, 'a', 'joined');
    expect(await executeAdmin(serverRevoke, ['--id', 'a', '--confirm', 'a'], env)).toEqual({ code: 0, line: 'ok' });
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('revoked');
    expect((await events()).map((e) => e.action)).toEqual(['server-revoke']);
    expect((await executeAdmin(serverRevoke, ['--id', 'a', '--confirm', 'a'], env)).line).toBe('failed: server-not-revocable');
    expect(await events()).toHaveLength(1);
  });
});

describe('server-set', () => {
  it('sets what it is given, parses true|false and a number, and writes one event that holds the field names, no values', async () => {
    await seedServer(testDb, 'a', 'joined');
    const out = await executeAdmin(serverSet, ['--id', 'a', '--listed', 'true', '--can-suspend', 'false', '--claim-limit-per-day', '25', '--push-url', 'https://a.example.test/new', '--name', 'Renamed', '--region', 'us'], env);
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).toMatchObject({ listed: true, canSuspend: false, claimLimitPerDay: 25, pushUrl: 'https://a.example.test/new', displayName: 'Renamed', region: 'us' });
    const [e] = await events();
    expect(e).toMatchObject({ action: 'server-set', targetKind: 'server', target: 'a' });
    expect(json(e)).not.toContain('Renamed');
  });

  it('refuses a flag it does not know, a bad boolean or number, and no setting at all, writing nothing', async () => {
    await seedServer(testDb, 'a', 'joined');
    expect((await executeAdmin(serverSet, ['--id', 'a', '--state', 'revoked'], env)).line).toBe('failed: setting-unknown');
    expect((await executeAdmin(serverSet, ['--id', 'a', '--handle-prefix', 'zz'], env)).line).toBe('failed: setting-unknown');
    expect((await executeAdmin(serverSet, ['--id', 'a', '--listed', 'maybe'], env)).line).toBe('failed: setting-invalid');
    expect((await executeAdmin(serverSet, ['--id', 'a', '--claim-limit-per-day', 'ten'], env)).line).toBe('failed: setting-invalid');
    expect((await executeAdmin(serverSet, ['--id', 'a'], env)).line).toBe('failed: nothing-to-set');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('joined');
    expect(await events()).toEqual([]);
  });
});
