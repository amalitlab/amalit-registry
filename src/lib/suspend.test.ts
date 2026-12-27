/** R8a (amalit-registry#13): `suspendIdentity` and `liftSuspension`: the writers of a server's suspension. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { RegistryError } from './errors.js';
import { liftSuspension } from './liftSuspension.js';
import { revokeServer } from './revokeServer.js';
import { suspendIdentity } from './suspendIdentity.js';
import { resetDb, testDb } from '../test/db.js';
import { feed, newClient, seedIdentity, seedServer, stateOf, waitForLockWait } from '../test/serverFixtures.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const suspend = (identityId: string, serverId: string) => testDb.$transaction((tx) => suspendIdentity(tx, { identityId, serverId }));
const lift = (identityId: string, serverId: string) => testDb.$transaction((tx) => liftSuspension(tx, { identityId, serverId }));
const allow = (id: string, canSuspend = true) => testDb.server.update({ where: { id }, data: { canSuspend } });
const open = (identityId: string) => testDb.identitySuspension.findMany({ where: { identityId, liftedAt: null }, orderBy: { serverId: 'asc' } });
const codeOf = async (p: Promise<unknown>): Promise<string> => p.then(() => 'none', (e: unknown) => (e instanceof RegistryError ? e.code : `OTHER:${String(e).slice(0, 80)}`));

async function twoServers(): Promise<void> {
  for (const id of ['eu', 'us']) {
    await seedServer(testDb, id);
    await allow(id);
  }
}

describe('suspendIdentity', () => {
  it('a server without can_suspend gets NOT_PERMITTED on suspend, and nothing is written', async () => {
    await seedServer(testDb, 'eu');
    const id = await seedIdentity(testDb);
    expect(await codeOf(suspend(id, 'eu'))).toBe('NOT_PERMITTED');
    expect(await open(id)).toEqual([]);
    expect(await feed()).toEqual({ lastSeq: 0, changes: [] });
  });

  it('a server that is not joined (suspended, revoked, pending) gets NOT_PERMITTED', async () => {
    const id = await seedIdentity(testDb);
    for (const state of ['suspended', 'revoked', 'pending'] as const) {
      await seedServer(testDb, `s-${state}`, state);
      await allow(`s-${state}`);
      expect(await codeOf(suspend(id, `s-${state}`))).toBe('NOT_PERMITTED');
    }
    expect(await open(id)).toEqual([]);
  });

  it('a suspend writes one change, numbered last_seq + 1, in its transaction', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await testDb.feedState.update({ where: { id: 1 }, data: { lastSeq: 41n } });
    expect(await suspend(id, 'eu')).toEqual({ state: 'suspended' });
    expect(await stateOf(id)).toBe('suspended');
    expect(await feed()).toEqual({ lastSeq: 42, changes: [{ seq: 42, change: 'suspended' }] });
    expect((await open(id)).map((s) => s.serverId)).toEqual(['eu']);
  });

  it('a failure after the call leaves no suspension, no state and no change', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await expect(testDb.$transaction(async (tx) => { await suspendIdentity(tx, { identityId: id, serverId: 'eu' }); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await open(id)).toEqual([]);
    expect(await stateOf(id)).toBe('active');
    expect(await feed()).toEqual({ lastSeq: 0, changes: [] });
  });

  it("a second server's suspend of that id writes none", async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    expect(await suspend(id, 'us')).toEqual({ state: 'suspended' });
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] });
    expect((await open(id)).map((s) => s.serverId)).toEqual(['eu', 'us']);
  });

  it('suspending twice by one server is fine and writes nothing new', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    expect(await suspend(id, 'eu')).toEqual({ state: 'suspended' });
    expect(await open(id)).toHaveLength(1);
    expect((await feed()).lastSeq).toBe(1);
  });

  it('an unknown id is IDENTITY_UNKNOWN, with no foreign-key error and nothing written (U4)', async () => {
    await twoServers();
    expect(await codeOf(suspend('0123456789abcdef0123456789abcdef', 'eu'))).toBe('IDENTITY_UNKNOWN');
    expect(await testDb.identitySuspension.count()).toBe(0);
  });

  // Xan's condition 2: the permission is read from the row the writer holds, not from what the request was authenticated with.
  it('a permission withdrawn after the request was authenticated: suspend answers NOT_PERMITTED and writes nothing', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    const operator = newClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    // The operator's `server-set --can-suspend false`, still uncommitted when the suspend starts.
    const withdrawing = operator.$transaction(async (tx) => { await tx.$executeRaw`UPDATE servers SET can_suspend = false WHERE id = 'eu'`; held(); await gate; }).finally(() => operator.$disconnect());
    await heldP;
    const suspending = codeOf(suspend(id, 'eu'));
    await waitForLockWait(testDb);
    release();
    await withdrawing;
    expect(await suspending).toBe('NOT_PERMITTED');
    expect(await open(id)).toEqual([]);
    expect(await feed()).toEqual({ lastSeq: 0, changes: [] });
  });

  // Xan's condition 1: the server row is read FOR SHARE and re-checked, so a revoke and a suspend of one server are serialised.
  it('a suspend in parallel with a revoke of the same server leaves no open suspension (red when FOR SHARE is dropped)', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    const revoker = newClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    const revoking = revoker.$transaction(async (tx) => { await revokeServer(tx, 'eu'); held(); await gate; }, { timeout: 30_000 }).finally(() => revoker.$disconnect());
    await heldP;
    const suspending = codeOf(suspend(id, 'eu'));
    await waitForLockWait(testDb);
    release();
    await revoking;
    expect(await suspending).toBe('NOT_PERMITTED');
    expect(await open(id)).toEqual([]);
    expect(await stateOf(id)).toBe('active');
  });

  it('a suspend and a lift of one id, and many servers suspending one id, at once: none deadlocks', async () => {
    const servers = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (const s of servers) {
      await seedServer(testDb, s);
      await allow(s);
    }
    for (let round = 0; round < 8; round++) {
      const id = await seedIdentity(testDb);
      await suspend(id, 'a');
      const results = await Promise.allSettled([
        ...servers.slice(1).map((s) => suspend(id, s)),
        lift(id, 'a'),
        lift(id, 'a'),
      ]);
      expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
      expect(await stateOf(id)).toBe('suspended');
    }
  });
});

describe('liftSuspension', () => {
  it('a server whose can_suspend was removed still lifts its own suspension', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    await allow('eu', false);
    expect(await lift(id, 'eu')).toEqual({ state: 'active' });
    expect(await feed()).toEqual({ lastSeq: 2, changes: [{ seq: 1, change: 'suspended' }, { seq: 2, change: 'lifted' }] });
  });

  it('lifting one of the two writes none; lifting both writes lifted, and the id is active again', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    await suspend(id, 'us');
    expect(await lift(id, 'eu')).toEqual({ state: 'suspended' });
    expect((await feed()).lastSeq).toBe(1);
    expect(await lift(id, 'us')).toEqual({ state: 'active' });
    expect(await feed()).toEqual({ lastSeq: 2, changes: [{ seq: 1, change: 'suspended' }, { seq: 2, change: 'lifted' }] });
    expect(await stateOf(id)).toBe('active');
  });

  it('a lift deletes the suspension row: after it no row names that server and id (Bo)', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    await lift(id, 'eu');
    expect(await testDb.identitySuspension.count({ where: { identityId: id, serverId: 'eu' } })).toBe(0);
  });

  it("a server cannot lift another server's suspension", async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    expect(await lift(id, 'us')).toEqual({ state: 'suspended' });
    expect((await open(id)).map((s) => s.serverId)).toEqual(['eu']);
    expect(await stateOf(id)).toBe('suspended');
    expect((await feed()).lastSeq).toBe(1);
  });

  it('lifting what is not suspended is fine and writes nothing', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    expect(await lift(id, 'eu')).toEqual({ state: 'active' });
    expect(await feed()).toEqual({ lastSeq: 0, changes: [] });
  });

  it('an unknown id is IDENTITY_UNKNOWN', async () => {
    await twoServers();
    expect(await codeOf(lift('0123456789abcdef0123456789abcdef', 'eu'))).toBe('IDENTITY_UNKNOWN');
  });

  it('a lift that finds the server revoked is NOT_PERMITTED', async () => {
    await twoServers();
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    await testDb.$transaction((tx) => revokeServer(tx, 'eu'));
    expect(await codeOf(lift(id, 'eu'))).toBe('NOT_PERMITTED');
  });
});

describe('the files of this slice', () => {
  it('none writes identities.state or identity_changes (only refreshIdentityState.ts does)', () => {
    for (const f of ['suspendIdentity', 'liftSuspension', 'operatorBlocks', 'changesSince', 'suspendedByPrefix']) {
      const text = readFileSync(new URL(`./${f}.ts`, import.meta.url), 'utf8');
      expect(text, f).not.toMatch(/UPDATE\s+identities|INSERT\s+INTO\s+identity_changes|identityChange\.(create|update|delete)|identity\.(update|create|upsert)/i);
    }
  });
});
