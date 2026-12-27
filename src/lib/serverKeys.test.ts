/** R3b (amalit-registry#6): the four key operations. Each test was written first and seen to fail. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { calculateJwkThumbprint } from 'jose';
import type { PrismaClient } from '../generated/prisma/index.js';
import { resetDb, testDb } from '../test/db.js';
import { newClient, newPublicJwk, seedIdentity, seedServer, seedSuspension } from '../test/serverFixtures.js';
import { OperatorError } from './operatorError.js';
import { RegistryError } from './errors.js';
import { addServerKey } from './addServerKey.js';
import { retireServerKey } from './retireServerKey.js';
import { replaceServerKeys } from './replaceServerKeys.js';
import { revokeServerKey } from './revokeServerKey.js';
import { revokeServer } from './revokeServer.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const kidOf = (jwk: { x: string }) => calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x });
const inTx = <T>(db: PrismaClient, fn: (t: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) => db.$transaction(fn, { timeout: 30_000, maxWait: 30_000 });
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const err = await p.then(() => null, (e: unknown) => e);
  if (err instanceof RegistryError) return err.code;
  if (err instanceof OperatorError) return err.reason;
  throw err ?? new Error('expected a refusal');
};
/** 'ok' when the call succeeded, the refusal's code when it was refused; anything else (a deadlock, a database error) is rethrown. */
const resultOf = (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'ok', (e: unknown) => {
    if (e instanceof RegistryError) return e.code;
    if (e instanceof OperatorError) return e.reason;
    throw e;
  });
const keys = async (serverId = 'eu') => Object.fromEntries((await testDb.serverKey.findMany({ where: { serverId } })).map((k) => [k.kid, k]));
/** Sorted here, in JavaScript: the database orders by its collation (en_US), and a test that compares with `.sort()` must not depend on it. */
const activeKids = async (serverId = 'eu') => (await testDb.serverKey.findMany({ where: { serverId, state: 'active' } })).map((k) => k.kid).sort();

/** Both results, typed per position (a `Promise.all` of two promises of different types, with no cast to hide a change in a helper's result type). */
const bothOf = <X, Y>(x: Promise<X>, y: Promise<Y>): Promise<[X, Y]> => Promise.all([x, y]);

/**
 * Forces the commit order of two transactions from the test, with the real operations and no hook in the source. `first` runs
 * to its last statement in its own transaction and then HOLDS the commit; `second` starts, and the test waits until the database
 * shows a backend waiting on a lock (it is queued behind `first`'s row lock); only then is `first` let go to commit, and `second`
 * proceeds against what `first` committed. Returns each side's result ('ok' or the refusal's code), `first` first.
 */
async function commitInOrder(
  firstDb: PrismaClient, first: (t: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>,
  secondDb: PrismaClient, second: (t: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>,
): Promise<[string, string]> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let ran!: () => void;
  const firstRan = new Promise<void>((resolve) => { ran = resolve; });
  const firstResult = resultOf(inTx(firstDb, async (t) => { await first(t); ran(); await held; }));
  // If `first` is refused before its last statement it never reaches the hold: its result settles instead.
  await Promise.race([firstRan, firstResult]);
  const secondResult = resultOf(inTx(secondDb, second));
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [{ waiting }] = await testDb.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*)::bigint AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`;
    if (Number(waiting) > 0) break;
    if (Date.now() > deadline) { release(); throw new Error('the second transaction never queued behind the first'); }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  release();
  return bothOf(firstResult, secondResult);
}

/** A joined server whose one active key is a REAL key; returns that key's kid. */
async function realServer(id = 'eu'): Promise<string> {
  await seedServer(testDb, id, 'joined');
  await testDb.serverKey.deleteMany({ where: { serverId: id } });
  const jwk = newPublicJwk();
  const kid = await kidOf(jwk);
  await testDb.serverKey.create({ data: { kid, serverId: id, publicJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, state: 'active' } });
  return kid;
}
const add = async (jwk = newPublicJwk(), serverId = 'eu', callerKid?: string) => (await inTx(testDb, (t) => addServerKey(t, { serverId, publicJwk: jwk, ...(callerKid ? { callerKid } : {}) }))).kid;

describe('addServerKey', () => {
  it('a second key is added, a third is refused with KEY_LIMIT_REACHED', async () => {
    const k1 = await realServer();
    const jwk = newPublicJwk();
    expect(await add(jwk)).toBe(await kidOf(jwk));
    expect(await codeOf(add())).toBe('KEY_LIMIT_REACHED');
    expect((await activeKids()).length).toBe(2);
    expect((await keys())[k1]!.state).toBe('active');
  });

  it('two adds race: exactly one more key is active and the other call gets KEY_LIMIT_REACHED (20 rounds)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        await realServer();
        const results = await Promise.all([resultOf(inTx(a, (t) => addServerKey(t, { serverId: 'eu', publicJwk: newPublicJwk() }))), resultOf(inTx(b, (t) => addServerKey(t, { serverId: 'eu', publicJwk: newPublicJwk() })))]);
        expect(results.sort(), `round ${i}`).toEqual(['KEY_LIMIT_REACHED', 'ok']);
        expect((await activeKids()).length, `round ${i}`).toBe(2);
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('the day\'s count is taken under the server\'s lock: two adds at the ceiling, commit order forced, the second is RATE_LIMITED', async () => {
    // A server with no key at all, so the key limit (two active) cannot answer: only the day's count can refuse the second add.
    await seedServer(testDb, 'eu', 'joined');
    await testDb.serverKey.deleteMany({ where: { serverId: 'eu' } });
    const a = newClient();
    const b = newClient();
    try {
      const add1 = (t: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => addServerKey(t, { serverId: 'eu', publicJwk: newPublicJwk(), maxPerDay: 1 });
      expect(await commitInOrder(a, add1, b, add1)).toEqual(['ok', 'RATE_LIMITED']);
      expect((await testDb.serverKey.count({ where: { serverId: 'eu' } }))).toBe(1);
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('a kid that exists already, in any state and on any server, is refused with BAD_REQUEST', async () => {
    const k1 = await realServer();
    await realServer('us');
    const jwk = newPublicJwk();
    await add(jwk);
    await testDb.serverKey.update({ where: { kid: k1 }, data: { state: 'retired', retiredAt: new Date() } }); // one active left, so the limit does not answer first
    expect(await codeOf(add(jwk))).toBe('BAD_REQUEST'); // same server, active
    await testDb.serverKey.update({ where: { kid: await kidOf(jwk) }, data: { state: 'retired', retiredAt: new Date() } });
    expect(await codeOf(add(jwk))).toBe('BAD_REQUEST'); // retired
    expect(await codeOf(add(jwk, 'us'))).toBe('BAD_REQUEST'); // another server
    const k1jwk = (await keys())[k1]!.publicJwk as { x: string };
    expect(await codeOf(add({ ...k1jwk, kty: 'OKP', crv: 'Ed25519' } as never, 'us'))).toBe('BAD_REQUEST');
  });

  it('checks the key as addServer does: Ed25519 only, no d, canonical x; a second spelling of one key is refused', async () => {
    await realServer();
    const good = newPublicJwk();
    const bad: Array<Record<string, unknown>> = [{ ...good, kty: 'EC' }, { ...good, crv: 'P-256' }, { ...good, d: 'AAAA' }, { kty: 'OKP', crv: 'Ed25519' }, { ...good, x: 'AAAA' }, null as never];
    for (const jwk of bad) expect(await codeOf(add(jwk as never)), JSON.stringify(jwk)).toBe('BAD_REQUEST');
    // a second spelling: flip an unused bit of the last base64url character of a 32-byte x
    const last = good.x.at(-1)!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const other = alphabet[alphabet.indexOf(last) ^ 1]!;
    expect(await codeOf(add({ ...good, x: good.x.slice(0, -1) + other }))).toBe('BAD_REQUEST');
    expect((await activeKids()).length).toBe(1);
  });

  it('callerKid must still be active and belong to the server: KEY_NOT_ACTIVE', async () => {
    const k1 = await realServer();
    await realServer('us');
    const usKey = (await activeKids('us'))[0]!;
    expect(await codeOf(add(newPublicJwk(), 'eu', usKey))).toBe('KEY_NOT_ACTIVE');
    expect(await codeOf(add(newPublicJwk(), 'eu', 'no-such-kid'))).toBe('KEY_NOT_ACTIVE');
    await testDb.serverKey.update({ where: { kid: k1 }, data: { state: 'retired', retiredAt: new Date() } });
    expect(await codeOf(add(newPublicJwk(), 'eu', k1))).toBe('KEY_NOT_ACTIVE');
  });

  it('a revoked server gets no key (SERVER_REVOKED) and an unknown server none (BAD_REQUEST), with and without callerKid', async () => {
    const k1 = await realServer();
    expect(await codeOf(add(newPublicJwk(), 'nope'))).toBe('BAD_REQUEST');
    await inTx(testDb, (t) => revokeServer(t, 'eu'));
    expect(await codeOf(add())).toBe('SERVER_REVOKED');
    expect(await codeOf(add(newPublicJwk(), 'eu', k1))).toBe('SERVER_REVOKED');
    expect(await activeKids()).toEqual([]);
  });

  it('only a joined server adds a key: a suspended one gets SERVER_SUSPENDED, a pending one SERVER_NOT_JOINED, and no key is written', async () => {
    await realServer();
    for (const [state, code] of [['suspended', 'SERVER_SUSPENDED'], ['pending', 'SERVER_NOT_JOINED']] as const) {
      await testDb.server.update({ where: { id: 'eu' }, data: { state } });
      const before = await keys();
      expect(await codeOf(add()), state).toBe(code);
      expect(await keys(), state).toEqual(before);
    }
    await testDb.server.update({ where: { id: 'eu' }, data: { state: 'joined' } });
    await add();
    expect((await activeKids()).length).toBe(2);
  });

  it('the same key added to two servers at once: one gets it, the other BAD_REQUEST, never an internal error (20 rounds)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        await realServer('eu');
        await realServer('us');
        const jwk = newPublicJwk();
        const results = await Promise.all([
          resultOf(inTx(a, (t) => addServerKey(t, { serverId: 'eu', publicJwk: jwk }))),
          resultOf(inTx(b, (t) => addServerKey(t, { serverId: 'us', publicJwk: jwk }))),
        ]);
        expect(results.sort(), `round ${i}`).toEqual(['BAD_REQUEST', 'ok']);
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('a revoke and an add in parallel leave no active key (20 unforced rounds, both start orders)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        await realServer();
        const startRev = () => inTx(a, (t) => revokeServer(t, 'eu'));
        const startAdd = () => resultOf(inTx(b, (t) => addServerKey(t, { serverId: 'eu', publicJwk: newPublicJwk() })));
        let added = '';
        if (i % 2) {
          const addP = startAdd();
          const rev = startRev();
          [added] = await bothOf(addP, rev);
        } else {
          const rev = startRev();
          const addP = startAdd();
          [, added] = await bothOf(rev, addP);
        }
        expect(['ok', 'SERVER_REVOKED'], `round ${i}: the add answered ${added}`).toContain(added);
        expect(await activeKids(), `round ${i}`).toEqual([]);
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  // Each commit order, forced from the test (the first transaction holds its commit until the second is queued behind its lock).
  describe('a revoke and an add, each commit order forced', () => {
    const addIn = (t: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => addServerKey(t, { serverId: 'eu', publicJwk: newPublicJwk() });
    const revokeIn = (t: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => revokeServer(t, 'eu');
    let a: PrismaClient;
    let b: PrismaClient;
    beforeEach(() => { a = newClient(); b = newClient(); });
    afterEach(async () => { await a.$disconnect(); await b.$disconnect(); });

    it('the add commits first: it is ok, then the revoke takes the new key too', async () => {
      const k1 = await realServer();
      expect(await commitInOrder(a, addIn, b, revokeIn)).toEqual(['ok', 'ok']);
      const all = await keys();
      expect(Object.keys(all)).toHaveLength(2);
      expect(Object.values(all).every((k) => k.state === 'revoked')).toBe(true);
      expect(all[k1]!.state).toBe('revoked');
      expect(await activeKids()).toEqual([]);
    });

    it('the revoke commits first: the add is refused SERVER_REVOKED and no key is written', async () => {
      const k1 = await realServer();
      expect(await commitInOrder(a, revokeIn, b, addIn)).toEqual(['ok', 'SERVER_REVOKED']);
      expect(Object.keys(await keys())).toEqual([k1]);
      expect((await keys())[k1]!.state).toBe('revoked');
      expect(await activeKids()).toEqual([]);
    });
  });
});

describe('retireServerKey', () => {
  it('retiring the last active key is refused with LAST_ACTIVE_KEY', async () => {
    const k1 = await realServer();
    expect(await codeOf(inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: k1 })))).toBe('LAST_ACTIVE_KEY');
    expect((await keys())[k1]!.state).toBe('active');
  });

  it('a retired key keeps its row and gets retired_at', async () => {
    const k1 = await realServer();
    await add();
    await inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: k1 }));
    const row = (await keys())[k1]!;
    expect(row.state).toBe('retired');
    expect(row.retiredAt).toBeInstanceOf(Date);
    expect(row.revokedAt).toBeNull();
  });

  it('a key of another server, an unknown key and a key that is not active are refused with BAD_REQUEST', async () => {
    const k1 = await realServer();
    await realServer('us');
    await add();
    const usKey = (await activeKids('us'))[0]!;
    expect(await codeOf(inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: usKey })))).toBe('BAD_REQUEST');
    expect(await codeOf(inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: 'nope' })))).toBe('BAD_REQUEST');
    await inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: k1 }));
    expect(await codeOf(inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: k1 })))).toBe('BAD_REQUEST');
    expect((await keys('us'))[usKey]!.state).toBe('active');
  });

  it('callerKid must still be active: KEY_NOT_ACTIVE', async () => {
    const k1 = await realServer();
    const k2 = await add();
    await testDb.serverKey.update({ where: { kid: k2 }, data: { state: 'revoked', revokedAt: new Date() } });
    expect(await codeOf(inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: k1, callerKid: k2 })))).toBe('KEY_NOT_ACTIVE');
  });
});

describe('replaceServerKeys (the operator)', () => {
  const replace = (over: Partial<{ newPublicJwk: unknown; revoke: string[]; retire: string[]; keep: string[]; keepRetiredBefore: Date; serverId: string }> = {}, db: PrismaClient = testDb) =>
    inTx(db, (t) => replaceServerKeys(t, { serverId: 'eu', newPublicJwk: newPublicJwk(), revoke: [], retire: [], keep: [], ...over } as never));

  /** K1 is the real key, the thief added T and retired K1. */
  async function stolen(): Promise<{ k1: string; t: string }> {
    const k1 = await realServer();
    const t = await add();
    await inTx(testDb, (tx) => retireServerKey(tx, { serverId: 'eu', kid: k1, callerKid: t }));
    return { k1, t };
  }

  it('stolen key: K2 is active, T and K1 are revoked, the server stays joined', async () => {
    const { k1, t } = await stolen();
    const k2 = newPublicJwk();
    const out = await replace({ newPublicJwk: k2, revoke: [t, k1] });
    expect(out.kid).toBe(await kidOf(k2));
    const all = await keys();
    expect([all[out.kid]!.state, all[t]!.state, all[k1]!.state]).toEqual(['active', 'revoked', 'revoked']);
    expect(all[t]!.revokedAt).toBeInstanceOf(Date);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).state).toBe('joined');
  });

  it('a plain lockout: the same with retire: [T] leaves T retired', async () => {
    const { k1, t } = await stolen();
    const out = await replace({ revoke: [k1], retire: [t] });
    const all = await keys();
    expect(all[t]!.state).toBe('retired');
    expect(all[k1]!.state).toBe('revoked');
    expect(all[out.kid]!.state).toBe('active');
  });

  it('returns every kid still active after it ran, so a thief second key shows', async () => {
    const k1 = await realServer();
    const t = await add(); // thief's first key, two active
    await inTx(testDb, (tx) => retireServerKey(tx, { serverId: 'eu', kid: k1, callerKid: t }));
    const t2 = await add(newPublicJwk(), 'eu', t); // thief's second key
    const out = await replace({ revoke: [t, k1], keep: [t2] }); // the thief's second key is named only to keep it: without --keep the replace is refused
    expect(out.active.slice().sort()).toEqual([out.kid, t2].sort());
    expect((await activeKids()).sort()).toEqual([out.kid, t2].sort());
  });

  it('is one transaction: a refusal after the revoke and the insert has run puts every earlier change back', async () => {
    // K1 and T are active, K3 is retired. Revoking K3 and adding a key makes three active keys, which `key-limit` refuses LAST,
    // after the revoke update and the insert ran: the rollback must undo both.
    const k1 = await realServer();
    const t = await add();
    const k3 = newPublicJwk();
    const k3kid = await kidOf(k3);
    await testDb.serverKey.create({ data: { kid: k3kid, serverId: 'eu', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: k3.x }, state: 'retired', retiredAt: new Date() } });
    const before = await keys();
    expect(Object.keys(before).sort()).toEqual([k1, t, k3kid].sort());
    expect(await codeOf(replace({ revoke: [k3kid], keep: [k1, t] }))).toBe('key-limit');
    expect(await keys()).toEqual(before);
    expect((await keys())[k3kid]!.state).toBe('retired');
    expect(await activeKids()).toEqual([k1, t].sort());
  });

  it('a kid that does not belong to the server is refused with key-unknown and nothing changes', async () => {
    const { t } = await stolen();
    await realServer('us');
    const usKey = (await activeKids('us'))[0]!;
    const before = await keys();
    expect(await codeOf(replace({ revoke: [t, usKey] }))).toBe('key-unknown');
    expect(await codeOf(replace({ retire: ['nope'] }))).toBe('key-unknown');
    expect(await keys()).toEqual(before);
    expect((await keys('us'))[usKey]!.state).toBe('active');
  });

  it('a kid in both revoke and retire is refused with key-unknown; a retire key that is not active with key-not-active', async () => {
    const { k1, t } = await stolen();
    expect(await codeOf(replace({ revoke: [t], retire: [t] }))).toBe('key-unknown');
    expect(await codeOf(replace({ revoke: [t], retire: [k1] }))).toBe('key-not-active'); // K1 is retired already
    expect((await activeKids()).length).toBe(1);
  });

  it('keeps the first revoked_at when a revoked key is named again', async () => {
    const { k1, t } = await stolen();
    const first = new Date('2026-01-01T00:00:00Z');
    await testDb.serverKey.update({ where: { kid: k1 }, data: { state: 'revoked', revokedAt: first } });
    await replace({ revoke: [k1, t] });
    expect((await keys())[k1]!.revokedAt).toEqual(first);
  });

  it('refuses a result of more than two active keys: key-limit', async () => {
    const k1 = await realServer();
    const k2 = await add();
    expect(await codeOf(replace({ keep: [k1, k2] }))).toBe('key-limit');
    expect((await activeKids()).length).toBe(2);
    expect((await keys())[k1]!.state).toBe('active');
  });

  it('checks the new key as addServer does: key-invalid, key-known', async () => {
    const k1 = await realServer();
    expect(await codeOf(replace({ newPublicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'AAAA' } }))).toBe('key-invalid');
    expect(await codeOf(replace({ newPublicJwk: { ...newPublicJwk(), d: 'AAAA' } }))).toBe('key-invalid');
    const own = (await keys())[k1]!.publicJwk as { x: string };
    expect(await codeOf(replace({ newPublicJwk: { kty: 'OKP', crv: 'Ed25519', x: own.x }, keep: [k1] }))).toBe('key-known');
  });

  it('a revoked server gets no key: server-revoked; an unknown one server-unknown', async () => {
    await realServer();
    expect(await codeOf(replace({ serverId: 'nope' }))).toBe('server-unknown');
    await inTx(testDb, (t) => revokeServer(t, 'eu'));
    expect(await codeOf(replace())).toBe('server-revoked');
    expect(await activeKids()).toEqual([]);
  });

  it('the same new key replaced into two servers at once: one gets it, the other key-known, never an internal error (20 rounds)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        const euKey = await realServer('eu');
        const usKey = await realServer('us');
        const jwk = newPublicJwk();
        const results = await Promise.all([resultOf(replace({ newPublicJwk: jwk, serverId: 'eu', keep: [euKey] }, a)), resultOf(replace({ newPublicJwk: jwk, serverId: 'us', keep: [usKey] }, b))]);
        expect(results.sort(), `round ${i}`).toEqual(['key-known', 'ok']);
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('a replace and a revoke in parallel leave no active key (20 unforced rounds, both start orders)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        const k1 = await realServer();
        const startRev = () => inTx(a, (t) => revokeServer(t, 'eu'));
        const startRep = () => resultOf(replace({ keep: [k1] }, b));
        let replaced = '';
        if (i % 2) {
          const rep = startRep();
          const rev = startRev();
          [replaced] = await bothOf(rep, rev);
        } else {
          const rev = startRev();
          const rep = startRep();
          [, replaced] = await bothOf(rev, rep);
        }
        expect(['ok', 'server-revoked'], `round ${i}: the replace answered ${replaced}`).toContain(replaced);
        expect(await activeKids(), `round ${i}`).toEqual([]);
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  // Each commit order, forced from the test (the sequential replace after a revoke is "a revoked server gets no key" above).
  describe('a replace and a revoke, each commit order forced', () => {
    type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];
    let a: PrismaClient;
    let b: PrismaClient;
    let k1: string;
    beforeEach(async () => { a = newClient(); b = newClient(); k1 = await realServer(); });
    afterEach(async () => { await a.$disconnect(); await b.$disconnect(); });
    const replaceIn = (t: Tx) => replaceServerKeys(t, { serverId: 'eu', newPublicJwk: newPublicJwk(), revoke: [], retire: [], keep: [k1] } as never);
    const revokeIn = (t: Tx) => revokeServer(t, 'eu');

    it('the replace commits first: it is ok, then the revoke takes the new key too', async () => {
      expect(await commitInOrder(a, replaceIn, b, revokeIn)).toEqual(['ok', 'ok']);
      const all = await keys();
      expect(Object.keys(all)).toHaveLength(2);
      expect(Object.values(all).every((k) => k.state === 'revoked')).toBe(true);
      expect(await activeKids()).toEqual([]);
    });

    it('the revoke commits first: the replace is refused server-revoked and no key is written', async () => {
      expect(await commitInOrder(a, revokeIn, b, replaceIn)).toEqual(['ok', 'server-revoked']);
      expect(Object.keys(await keys())).toEqual([k1]);
      expect((await keys())[k1]!.state).toBe('revoked');
      expect(await activeKids()).toEqual([]);
    });
  });

  it('an active key the operator did not name is refused with key-unnamed, which carries its kid; nothing changes', async () => {
    const k1 = await realServer();
    const t = await add(); // the thief's key: active and not named
    const before = await keys();
    const err = await replace({ revoke: [k1] }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorError).reason).toBe('key-unnamed');
    expect((err as OperatorError).kids).toMatchObject([{ kid: t, state: 'active' }]);
    expect(await keys()).toEqual(before);
  });

  it('a key the thief added and then retired is named too: unnamed it is refused as retired, and revoke or keep names it', async () => {
    const k1 = await realServer();
    const t = await add();
    await inTx(testDb, (tx) => retireServerKey(tx, { serverId: 'eu', kid: t, callerKid: k1 })); // a retired key still verifies what it signed
    const before = await keys();
    const err = await replace({ keep: [k1] }).then(() => null, (e: unknown) => e);
    expect((err as OperatorError).reason).toBe('key-unnamed');
    expect((err as OperatorError).kids).toMatchObject([{ kid: t, state: 'retired' }]);
    expect(await keys()).toEqual(before);
    const out = await replace({ keep: [k1], revoke: [t] });
    expect((await keys())[t]!.state).toBe('revoked');
    expect(out.retired).toEqual([]);
  });

  it('a retired key may be kept: it stays retired, and the result lists it as retired', async () => {
    const k1 = await realServer();
    const t = await add();
    await inTx(testDb, (tx) => retireServerKey(tx, { serverId: 'eu', kid: t, callerKid: k1 }));
    const out = await replace({ keep: [k1, t] });
    expect((await keys())[t]!.state).toBe('retired');
    expect(out.retired).toEqual([t]);
    expect(out.active.slice().sort()).toEqual([k1, out.kid].sort());
  });

  it('--keep names an active key to leave as it is: the result is the new key and the kept one', async () => {
    const k1 = await realServer();
    const t = await add();
    const out = await replace({ revoke: [t], keep: [k1] });
    expect(out.active.slice().sort()).toEqual([k1, out.kid].sort());
    expect((await keys())[k1]!.state).toBe('active');
  });

  it('key-unnamed is checked before key-limit: two active keys and nothing named say key-unnamed, with both kids', async () => {
    const k1 = await realServer();
    const k2 = await add();
    const err = await replace({}).then(() => null, (e: unknown) => e);
    expect((err as OperatorError).reason).toBe('key-unnamed');
    expect((err as OperatorError).kids.map((k) => k.kid).sort()).toEqual([k1, k2].sort());
  });

  it('a kept key counts: two kept keys and a new one are three, refused with key-limit', async () => {
    const k1 = await realServer();
    const k2 = await add();
    expect(await codeOf(replace({ keep: [k1, k2] }))).toBe('key-limit');
    expect((await activeKids()).length).toBe(2);
  });

  it('--keep is checked like the other lists: another server key, an unknown one, a duplicate, one in two lists: key-unknown; a revoked key: key-not-active', async () => {
    const k1 = await realServer();
    const k2 = await add();
    await realServer('us');
    const usKey = (await activeKids('us'))[0]!;
    expect(await codeOf(replace({ keep: [usKey] }))).toBe('key-unknown');
    expect(await codeOf(replace({ keep: ['nope'] }))).toBe('key-unknown');
    expect(await codeOf(replace({ keep: [k1, k1], revoke: [k2] }))).toBe('key-unknown');
    expect(await codeOf(replace({ keep: [k1], revoke: [k1] }))).toBe('key-unknown');
    expect(await codeOf(replace({ keep: [k1], retire: [k1] }))).toBe('key-unknown');
    await testDb.serverKey.update({ where: { kid: k1 }, data: { state: 'revoked', revokedAt: new Date() } }); // a revoked key cannot be kept; a retired one can
    expect(await codeOf(replace({ keep: [k1], revoke: [k2] }))).toBe('key-not-active');
    expect((await keys('us'))[usKey]!.state).toBe('active');
  });

  it('a suspended server takes a replace and stays suspended (the way against a thief who keeps changing keys)', async () => {
    const k1 = await realServer();
    const t = await add();
    await testDb.server.update({ where: { id: 'eu' }, data: { state: 'suspended' } });
    const out = await replace({ revoke: [t], keep: [k1] });
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).state).toBe('suspended');
    expect(out.active.slice().sort()).toEqual([k1, out.kid].sort());
  });

  describe('keepRetiredBefore (#74)', () => {
    /** K1 active; R1 retired on 2026-01-01, R2 retired on 2026-06-01 (set by SQL: the registry's clock is not backdated by an operation). */
    async function withRetired(): Promise<{ k1: string; r1: string; r2: string }> {
      const k1 = await realServer();
      const mk = async (when: string) => {
        const jwk = newPublicJwk();
        const kid = await kidOf(jwk);
        await testDb.serverKey.create({ data: { kid, serverId: 'eu', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, state: 'retired', createdAt: new Date('2025-12-01T00:00:00Z'), retiredAt: new Date(when) } });
        return kid;
      };
      return { k1, r1: await mk('2026-01-01T00:00:00Z'), r2: await mk('2026-06-01T00:00:00Z') };
    }

    it('keeps every key retired before the date: they stay retired and are listed; every other key must still be named', async () => {
      const { k1, r1, r2 } = await withRetired();
      const out = await replace({ keep: [k1, r2], keepRetiredBefore: new Date('2026-03-01T00:00:00Z') });
      expect(out.retired.slice().sort()).toEqual([r1, r2].sort());
      expect((await keys())[r1]!.state).toBe('retired');
      expect(out.keys.find((k) => k.kid === r1)).toMatchObject({ state: 'retired', retiredAt: new Date('2026-01-01T00:00:00Z'), createdAt: new Date('2025-12-01T00:00:00Z') });
    });

    it('a key retired after the date and not named is refused with key-unnamed, carrying its dates; nothing changes', async () => {
      const { k1, r1, r2 } = await withRetired();
      const before = await keys();
      const err = await replace({ keep: [k1], keepRetiredBefore: new Date('2026-03-01T00:00:00Z') }).then(() => null, (e: unknown) => e);
      expect((err as OperatorError).reason).toBe('key-unnamed');
      expect((err as OperatorError).kids).toEqual([{ kid: r2, state: 'retired', createdAt: new Date('2025-12-01T00:00:00Z'), retiredAt: new Date('2026-06-01T00:00:00Z') }]);
      expect(await keys()).toEqual(before);
      expect((await keys())[r1]!.state).toBe('retired');
    });

    it('an active key is never kept by the date, and a key named in --revoke is revoked even when it was retired before the date', async () => {
      const { k1, r1 } = await withRetired();
      expect(await codeOf(replace({ keepRetiredBefore: new Date('2026-03-01T00:00:00Z'), revoke: [r1] }))).toBe('key-unnamed'); // K1 is active and unnamed
      const out = await replace({ keepRetiredBefore: new Date('2026-12-26T00:00:00Z'), revoke: [r1], keep: [k1] });
      expect((await keys())[r1]!.state).toBe('revoked');
      expect(out.retired.length).toBe(1); // R2
    });

    it('an active key created before the date is still unnamed: the date never keeps an active key, a thief\'s added key included', async () => {
      const { k1, r1 } = await withRetired();
      await testDb.serverKey.update({ where: { kid: k1 }, data: { createdAt: new Date('2025-12-01T00:00:00Z') } }); // created before the date
      const err = await replace({ keepRetiredBefore: new Date('2026-12-26T00:00:00Z'), revoke: [r1] }).then(() => null, (e: unknown) => e);
      expect((err as OperatorError).reason).toBe('key-unnamed');
      expect((err as OperatorError).kids.map((k) => [k.kid, k.state])).toEqual([[k1, 'active']]);
      expect((await keys())[r1]!.state).toBe('retired'); // nothing changed
    });

    it('the date is strict: a key retired exactly at it is not kept and must be named; one millisecond later it is kept', async () => {
      const { k1, r1, r2 } = await withRetired();
      const at = new Date('2026-01-01T00:00:00Z'); // R1's retired_at
      const err = await replace({ keep: [k1, r2], keepRetiredBefore: at }).then(() => null, (e: unknown) => e);
      expect((err as OperatorError).reason).toBe('key-unnamed');
      expect((err as OperatorError).kids.map((k) => k.kid)).toEqual([r1]);
      const out = await replace({ keep: [k1, r2], keepRetiredBefore: new Date(at.getTime() + 1) });
      expect(out.retired.slice().sort()).toEqual([r1, r2].sort());
    });

    it('keptByDate counts only the keys the date kept: a key both named and retired before the date is not counted', async () => {
      const { k1, r1, r2 } = await withRetired();
      const out = await replace({ keep: [k1, r1], keepRetiredBefore: new Date('2026-12-26T00:00:00Z') }); // R1 named and before the date; R2 only by the date
      expect(out.keptByDate).toBe(1);
      expect(out.retired.slice().sort()).toEqual([r1, r2].sort());
    });

    it('a date in the future is refused with date-invalid (it would keep every key)', async () => {
      await withRetired();
      expect(await codeOf(replace({ keepRetiredBefore: new Date(Date.now() + 86_400_000) }))).toBe('date-invalid');
    });
  });

  it('a retire signed with the stolen key at the same moment cannot remove the new key (20 rounds, both orders)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        const k1 = await realServer();
        const t = await add();
        await inTx(testDb, (tx) => retireServerKey(tx, { serverId: 'eu', kid: k1, callerKid: t }));
        const k2 = newPublicJwk();
        const k2kid = await kidOf(k2);
        const startRep = () => replace({ newPublicJwk: k2, revoke: [t, k1] }, a);
        const startRet = () => resultOf(inTx(b, (tx) => retireServerKey(tx, { serverId: 'eu', kid: k2kid, callerKid: t })));
        let retCode = '';
        if (i % 2) {
          const rep = startRep();
          const ret = startRet();
          [, retCode] = await bothOf(rep, ret);
        } else {
          const ret = startRet();
          const rep = startRep();
          [retCode] = await bothOf(ret, rep);
        }
        expect((await keys())[k2kid]!.state, `round ${i}`).toBe('active');
        expect(['BAD_REQUEST', 'KEY_NOT_ACTIVE'], `round ${i}: ${retCode}`).toContain(retCode);
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });
});

describe('revokeServerKey (the operator)', () => {
  const revokeKey = (kid: string, serverId = 'eu') => inTx(testDb, (t) => revokeServerKey(t, { serverId, kid }));

  it('revokes one key and leaves the other active', async () => {
    const k1 = await realServer();
    const k2 = await add();
    await revokeKey(k2);
    const all = await keys();
    expect([all[k1]!.state, all[k2]!.state]).toEqual(['active', 'revoked']);
    expect(all[k2]!.revokedAt).toBeInstanceOf(Date);
  });

  it('the last active key cannot be revoked: last-active-key', async () => {
    const k1 = await realServer();
    expect(await codeOf(revokeKey(k1))).toBe('last-active-key');
    expect((await keys())[k1]!.state).toBe('active');
  });

  it('a retired key can be revoked, even when it is the only other key', async () => {
    const k1 = await realServer();
    await add();
    await inTx(testDb, (t) => retireServerKey(t, { serverId: 'eu', kid: k1 }));
    await revokeKey(k1);
    expect((await keys())[k1]!.state).toBe('revoked');
  });

  it('an already revoked key keeps its first revoked_at', async () => {
    await realServer();
    const k2 = await add();
    const first = new Date('2026-01-01T00:00:00Z');
    await testDb.serverKey.update({ where: { kid: k2 }, data: { state: 'revoked', revokedAt: first } });
    await revokeKey(k2);
    expect((await keys())[k2]!.revokedAt).toEqual(first);
  });

  it('a key of another server or an unknown key is refused with key-unknown; an unknown server with server-unknown', async () => {
    await realServer();
    await realServer('us');
    const usKey = (await activeKids('us'))[0]!;
    expect(await codeOf(revokeKey(usKey))).toBe('key-unknown');
    expect(await codeOf(revokeKey('nope'))).toBe('key-unknown');
    expect(await codeOf(revokeKey('nope', 'zz'))).toBe('server-unknown');
    expect((await keys('us'))[usKey]!.state).toBe('active');
  });
});
