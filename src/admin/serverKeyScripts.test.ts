/** R3b (amalit-registry#6): the three operator scripts. One operation and one event in one transaction; `ok` or `failed: <reason>`. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calculateJwkThumbprint } from 'jose';
import { resetDb, testDb } from '../test/db.js';
import { newPublicJwk, seedIdentity, seedServer, seedSuspension, stateOf } from '../test/serverFixtures.js';
import { executeAdmin } from './runAdmin.js';
import { serverSuspend, serverUnsuspend } from './serverScripts.js';
import { serverKeyReplace, serverKeyRevoke, suspensionLift } from './serverKeyScripts.js';
import { refreshIdentityState } from '../lib/refreshIdentityState.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const dir = mkdtempSync(join(tmpdir(), 'reg-keyjwk-'));
const jwkFile = (jwk: unknown = newPublicJwk()): string => {
  const p = join(dir, `k-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(jwk));
  return p;
};
const ISO = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
const kidOf = (jwk: { x: string }) => calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x });
const activeKids = async () => (await testDb.serverKey.findMany({ where: { serverId: 'eu', state: 'active' } })).map((k) => k.kid).sort();
async function twoKeyServer(): Promise<{ k1: string; k2: string }> {
  await seedServer(testDb, 'eu');
  const k1 = (await testDb.serverKey.findFirstOrThrow({ where: { serverId: 'eu' } })).kid;
  const k2 = `kid-eu-second-${Math.random().toString(16).slice(2, 8)}`;
  await testDb.serverKey.create({ data: { kid: k2, serverId: 'eu', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' }, state: 'active' } });
  return { k1, k2 };
}

describe('server-key-replace', () => {
  it('replaces the keys named, writes exactly one event, prints ok and every kid still active', async () => {
    const { k1, k2 } = await twoKeyServer();
    const jwk = newPublicJwk();
    const out = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(jwk), '--revoke', k1, '--retire', k2], env);
    const added = await kidOf(jwk);
    expect(out.code).toBe(0);
    expect(out.line).toBe('ok');
    expect(out.more).toHaveLength(2);
    expect(out.more![0]).toMatch(new RegExp(`^active ${added} created ${ISO}$`));
    expect(out.more![1]).toMatch(new RegExp(`^retired ${k2} created ${ISO} retired ${ISO}$`));
    expect(await activeKids()).toEqual([added]);
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'server-key-replace', targetKind: 'server', target: 'eu', detail: { added, revoked: 1, retired: 1 } });
  });

  it('prints a second key a thief added, which the replace left active', async () => {
    const { k1, k2 } = await twoKeyServer(); // k2 plays the thief's key
    await testDb.serverKey.update({ where: { kid: k1 }, data: { state: 'retired', retiredAt: new Date() } });
    const thief2 = 'kid-thief-second';
    await testDb.serverKey.create({ data: { kid: thief2, serverId: 'eu', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' }, state: 'active' } });
    await testDb.serverKey.update({ where: { kid: k2 }, data: { state: 'active' } });
    // two active (k2, thief2): the replace must retire one to stay within two
    const out = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--revoke', `${k1},${k2}`, '--keep', thief2], env);
    expect(out.code).toBe(0);
    expect(out.more).toHaveLength(2);
    expect(out.more!.some((l) => l.startsWith(`active ${thief2} created `))).toBe(true);
  });

  it('a refusal prints failed: <reason>, writes no event and changes nothing', async () => {
    const { k1, k2 } = await twoKeyServer();
    const before = await testDb.serverKey.findMany({ orderBy: { kid: 'asc' } });
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--revoke', 'nope'], env)).toEqual({ code: 1, line: 'failed: key-unknown' });
    const unnamed = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile()], env);
    expect(unnamed).toMatchObject({ code: 1, line: 'failed: key-unnamed' });
    expect(unnamed.more!.map((l) => l.split(' ').slice(0, 2).join(' ')).sort()).toEqual([`active ${k1}`, `active ${k2}`].sort());
    expect(unnamed.more!.every((l) => new RegExp(` created ${ISO}$`).test(l))).toBe(true);
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', `${k1},${k2}`], env)).toEqual({ code: 1, line: 'failed: key-limit' });
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', 'nope', '--revoke', `${k1},${k2}`], env)).toEqual({ code: 1, line: 'failed: key-unknown' });
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--revoke', `${k1},,${k2}`], env)).toEqual({ code: 1, line: 'failed: key-unknown' });
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', join(dir, 'missing.json')], env)).toEqual({ code: 1, line: 'failed: key-invalid' });
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu'], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await events()).toEqual([]);
    expect(await testDb.serverKey.findMany({ orderBy: { kid: 'asc' } })).toEqual(before);
  });

  it('an unnamed active key is refused and its kid printed; --keep names it; the event counts the kept keys', async () => {
    const { k1, k2 } = await twoKeyServer(); // k2 plays the thief's key, named for revoke; k1 is the real one
    const refused = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--revoke', k2], env);
    expect(refused).toMatchObject({ code: 1, line: 'failed: key-unnamed' });
    expect(refused.more).toHaveLength(1);
    expect(refused.more![0]).toMatch(new RegExp(`^active ${k1} created ${ISO}$`));
    expect(await events()).toEqual([]);
    const jwk = newPublicJwk();
    const ok = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(jwk), '--revoke', k2, '--keep', k1], env);
    const added = await kidOf(jwk);
    expect(ok.line).toBe('ok');
    expect(ok.more!.map((l) => l.split(' ').slice(0, 2).join(' ')).sort()).toEqual([`active ${added}`, `active ${k1}`].sort());
    expect((await events())[0]).toMatchObject({ detail: { added, revoked: 1, retired: 0, kept: 1 } });
  });

  it('a retired key left unnamed is refused with a retired line; naming it prints it as retired or revoked', async () => {
    const { k1, k2 } = await twoKeyServer();
    await testDb.serverKey.update({ where: { kid: k2 }, data: { state: 'retired', retiredAt: new Date() } }); // the thief added k2 and retired it
    const refused = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', k1], env);
    expect(refused).toMatchObject({ code: 1, line: 'failed: key-unnamed' });
    expect(refused.more![0]).toMatch(new RegExp(`^retired ${k2} created ${ISO} retired ${ISO}$`));
    expect(await events()).toEqual([]);
    const kept = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', `${k1},${k2}`], env);
    expect(kept.line).toBe('ok');
    expect(kept.more!.some((l) => l.startsWith(`retired ${k2} created `))).toBe(true);
    expect(kept.more!.filter((l) => l.startsWith('active ')).length).toBe(2);
  });

  it('--keep-retired-before keeps the keys retired before the date, lists them, refuses a later one still unnamed; a bad or future date is date-invalid', async () => {
    const { k1, k2 } = await twoKeyServer();
    const k3 = 'kid-eu-third';
    await testDb.serverKey.update({ where: { kid: k2 }, data: { state: 'retired', retiredAt: new Date('2026-01-01T00:00:00Z') } });
    await testDb.serverKey.create({ data: { kid: k3, serverId: 'eu', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' }, state: 'retired', retiredAt: new Date('2026-06-01T00:00:00Z') } });
    const refused = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', k1, '--keep-retired-before', '2026-03-01'], env);
    expect(refused.line).toBe('failed: key-unnamed');
    expect(refused.more).toHaveLength(1);
    expect(refused.more![0]).toMatch(new RegExp(`^retired ${k3} created `));
    expect(await events()).toEqual([]);
    const ok = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', `${k1},${k3}`, '--keep-retired-before', '2026-03-01T00:00:00Z'], env);
    expect(ok.line).toBe('ok');
    expect(ok.more!.filter((l) => l.startsWith('retired ')).map((l) => l.split(' ')[1]).sort()).toEqual([k2, k3].sort());
    expect((await events())[0]!.detail).toMatchObject({ kept: 2, keptBefore: 1 });
    for (const bad of ['yesterday', '2026-13-45', '2026-02-31', '2026-03-01 10:00', '', '2999-01-01']) {
      const out = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', `${k1},${k3}`, '--keep-retired-before', bad], env);
      expect(out.line, bad).toBe('failed: date-invalid');
    }
    expect(await events()).toHaveLength(1);
  });

  it('a --keep with no value is refused with BAD_REQUEST and nothing changes', async () => {
    const { k1, k2 } = await twoKeyServer();
    const before = await testDb.serverKey.findMany({ orderBy: { kid: 'asc' } });
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--revoke', k2, '--keep'], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await testDb.serverKey.findMany({ orderBy: { kid: 'asc' } })).toEqual(before);
    expect(k1).toBeTruthy();
  });

  it('the README way against a thief: suspend the server, replace (it stays suspended), unsuspend', async () => {
    const { k1, k2 } = await twoKeyServer();
    expect((await executeAdmin(serverSuspend, ['--id', 'eu'], env)).line).toBe('ok');
    const out = await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--revoke', k2, '--keep', k1], env);
    expect(out.line).toBe('ok');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).state).toBe('suspended');
    expect((await executeAdmin(serverUnsuspend, ['--id', 'eu'], env)).line).toBe('ok');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).state).toBe('joined');
  });

  it('refuses a revoked server with server-revoked', async () => {
    await seedServer(testDb, 'eu', 'revoked');
    expect(await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile()], env)).toEqual({ code: 1, line: 'failed: server-revoked' });
    expect(await events()).toEqual([]);
  });
});

describe('server-key-revoke', () => {
  it('revokes one key, writes exactly one server_key event naming the kid, prints ok', async () => {
    const { k1, k2 } = await twoKeyServer();
    expect(await executeAdmin(serverKeyRevoke, ['--id', 'eu', '--kid', k2], env)).toEqual({ code: 0, line: 'ok' });
    expect((await testDb.serverKey.findUniqueOrThrow({ where: { kid: k2 } })).state).toBe('revoked');
    expect((await testDb.serverKey.findUniqueOrThrow({ where: { kid: k1 } })).state).toBe('active');
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'server-key-revoke', targetKind: 'server_key', target: k2 });
  });

  it('a key that is revoked already: ok, the first revoked_at stays, and no second event is written', async () => {
    const { k2 } = await twoKeyServer();
    await executeAdmin(serverKeyRevoke, ['--id', 'eu', '--kid', k2], env);
    const first = (await testDb.serverKey.findUniqueOrThrow({ where: { kid: k2 } })).revokedAt;
    expect(await executeAdmin(serverKeyRevoke, ['--id', 'eu', '--kid', k2], env)).toEqual({ code: 0, line: 'ok' });
    expect((await testDb.serverKey.findUniqueOrThrow({ where: { kid: k2 } })).revokedAt).toEqual(first);
    expect((await events()).map((e) => e.action)).toEqual(['server-key-revoke']);
  });

  it('the last active key is refused with last-active-key and no event is written', async () => {
    await seedServer(testDb, 'eu');
    const k = (await testDb.serverKey.findFirstOrThrow()).kid;
    expect(await executeAdmin(serverKeyRevoke, ['--id', 'eu', '--kid', k], env)).toEqual({ code: 1, line: 'failed: last-active-key' });
    expect(await events()).toEqual([]);
    expect((await testDb.serverKey.findUniqueOrThrow({ where: { kid: k } })).state).toBe('active');
  });
});

describe('suspension-lift', () => {
  it('lifts the suspension, writes exactly one event, and the event holds no identity id', async () => {
    await seedServer(testDb, 'eu');
    const id = await seedIdentity(testDb);
    await seedSuspension(testDb, id, 'eu');
    await testDb.$transaction((t) => refreshIdentityState(t, id));
    expect(await executeAdmin(suspensionLift, ['--server', 'eu', '--id', id], env)).toEqual({ code: 0, line: 'ok' });
    expect(await stateOf(id)).toBe('active');
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'suspension-lift', targetKind: 'suspension', target: 'eu' });
    expect(JSON.stringify(e, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(id);
    expect(e!.detail).toBeNull();
  });

  it('no open suspension prints failed: suspension-not-open and writes no event', async () => {
    await seedServer(testDb, 'eu');
    const id = await seedIdentity(testDb);
    expect(await executeAdmin(suspensionLift, ['--server', 'eu', '--id', id], env)).toEqual({ code: 1, line: 'failed: suspension-not-open' });
    expect(await events()).toEqual([]);
  });

  it('a missing argument is refused with a word and writes nothing', async () => {
    expect((await executeAdmin(suspensionLift, ['--server', 'eu'], env)).line).toBe('failed: BAD_REQUEST');
    expect((await executeAdmin(suspensionLift, ['--id', 'a'.repeat(32)], env)).line).toBe('failed: BAD_REQUEST');
    expect(await events()).toEqual([]);
  });
});

describe('each of the three scripts writes exactly one event row', () => {
  it('in total, one per run', async () => {
    const { k1, k2 } = await twoKeyServer();
    const id = await seedIdentity(testDb);
    await seedSuspension(testDb, id, 'eu');
    await testDb.$transaction((t) => refreshIdentityState(t, id));
    await executeAdmin(serverKeyRevoke, ['--id', 'eu', '--kid', k2], env);
    await executeAdmin(serverKeyReplace, ['--id', 'eu', '--public-jwk', jwkFile(), '--keep', k1], env);
    await executeAdmin(suspensionLift, ['--server', 'eu', '--id', id], env);
    expect((await events()).map((e) => e.action)).toEqual(['server-key-revoke', 'server-key-replace', 'suspension-lift']);
  });
});
