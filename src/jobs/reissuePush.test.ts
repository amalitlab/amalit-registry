/**
 * R14a (amalit-registry#21), the delta "the push at the open": after `reissue-open` commits, the push job tells each joined server of the new
 * key by ONE no-op token signed under the new key, with `seq` = the feed's last number. It is no row of the feed, takes no number, and does not
 * move `push_acked_seq`; a failed post is retried with the push's pauses until the server answers 204.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeProtectedHeader } from 'jose';
import { stepOf, verifyChange } from '../../packages/registry-client/src/index.js';
import { guardSignerState } from '../lib/guardSignerState.js';
import { postChanges, type PushResult } from '../lib/postChanges.js';
import { ChangeTokens } from '../lib/changeTokens.js';
import { resetDb, testDb } from '../test/db.js';
import { noContent, startFakePush, type Answerer, type FakePush } from '../test/pushServer.js';
import { addChanges, ISS } from '../test/pushFixtures.js';
import { k1, openRun, seedRegistry } from '../test/reissueFixtures.js';
import { seedServer } from '../test/serverFixtures.js';
import type { DigestSigner } from '../lib/signer.js';
import { startPush, type PushHandle } from './push.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry([]);
});

const fakes: FakePush[] = [];
const hosts: PushHandle[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});
const fake = async (a: Answerer = noContent) => {
  const f = await startFakePush(a);
  fakes.push(f);
  return f;
};
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await settle(15);
  }
}

function host(signer: DigestSigner, post?: (url: string, tokens: string[]) => Promise<PushResult>): PushHandle {
  const handle = startPush({
    db: testDb,
    tokens: new ChangeTokens({ db: testDb, signer, issuer: ISS }),
    databaseUrl: process.env.DATABASE_URL,
    intervalMs: 10_000,
    failFlagHours: 24,
    maxInFlight: 32,
    post: post ?? ((url, tokens) => postChanges(url, tokens, { allowPrivate: true, timeoutMs: 1000 })),
    backoff: { baseMs: 40, capMs: 160 },
  });
  hosts.push(handle);
  return handle;
}
const joined = async (id: string, f: FakePush, acked = 0) => {
  await seedServer(testDb, id, 'joined', { pushUrl: f.url });
  await testDb.$executeRaw`UPDATE servers SET push_acked_seq = ${acked}::bigint WHERE id = ${id}`;
};
const feedRows = () => testDb.identityChange.count();
const lastSeq = async () => Number((await testDb.feedState.findUniqueOrThrow({ where: { id: 1 } })).lastSeq);

describe('the push at the open', () => {
  it('reissue-open adds no row to the feed and leaves last_seq as it was; each joined server gets one no-op signed under the new kid', async () => {
    const [fa, fb, fp, fs] = await Promise.all([fake(), fake(), fake(), fake()]);
    await addChanges(3);
    await joined('a', fa!, 3);
    await joined('b', fb!, 3);
    await seedServer(testDb, 'p', 'pending', { pushUrl: fp!.url });
    await seedServer(testDb, 's', 'suspended', { pushUrl: fs!.url });
    const run = await openRun();
    expect([await feedRows(), await lastSeq()]).toEqual([3, 3]);

    const handle = host(run.k2);
    await until(() => handle.holding());
    await until(() => fa!.tokens().length === 1 && fb!.tokens().length === 1);
    await settle(250);
    expect([fa!.tokens().length, fb!.tokens().length, fp!.calls.length, fs!.calls.length]).toEqual([1, 1, 0, 0]);

    const token = fa!.tokens()[0]!;
    expect(decodeProtectedHeader(token).kid).toBe(run.newKid);
    const keys = [{ kid: run.newKid, publicJwk: run.k2.publicJwk, state: 'current' as const }];
    expect(await verifyChange(token, keys, { issuer: ISS })).toEqual({ seq: 3, change: 'noop' });
    // Nothing of the feed moved, nothing was stored as a change token, and the position of a server is where it was.
    expect([await feedRows(), await lastSeq(), await testDb.changeToken.count()]).toEqual([3, 3, 0]);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).pushAckedSeq).toBe(3n);
    expect((await testDb.reissueTold.findMany()).map((t) => t.serverId).sort()).toEqual(['a', 'b']);
  });

  it('the no-op is not the old-key token of the real change at that seq, even when that token is already stored', async () => {
    const f = await fake();
    await addChanges(2);
    await joined('a', f, 2);
    // The old key's token of change 2 is in the table, as a push before the open left it.
    const old = new ChangeTokens({ db: testDb, signer: await k1, issuer: ISS });
    const oldToken = await old.get({ seq: 2, id: (await testDb.identityChange.findUniqueOrThrow({ where: { seq: 2 } })).identityId, change: 'lifted' });
    const run = await openRun();
    const handle = host(run.k2);
    await until(() => handle.holding());
    await until(() => f.tokens().length === 1);
    expect(f.tokens()[0]).not.toBe(oldToken);
    expect(decodeProtectedHeader(f.tokens()[0]!).kid).toBe(run.newKid);
  });

  it('the next real change after it is applied, not a gap; the no-op itself is skipped at the cursor', async () => {
    const f = await fake();
    await addChanges(3);
    await joined('a', f, 3);
    const run = await openRun();
    const handle = host(run.k2);
    await until(() => handle.holding());
    await until(() => f.tokens().length === 1);
    await addChanges(1);
    await until(() => f.tokens().length === 2);
    const keys = [{ kid: run.newKid, publicJwk: run.k2.publicJwk, state: 'current' as const }];
    const noop = await verifyChange(f.tokens()[0]!, keys, { issuer: ISS });
    const next = await verifyChange(f.tokens()[1]!, keys, { issuer: ISS });
    expect(stepOf(noop, 3)).toBe('skip');
    expect(next).toMatchObject({ seq: 4 });
    expect(stepOf(next, 3)).toBe('apply');
    await until(async () => (await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).pushAckedSeq === 4n);
  });

  it('a failed post is retried until the server answers 204; the server is told once', async () => {
    let n = 0;
    const f = await fake((_call, res) => void res.writeHead(n++ < 2 ? 503 : 204).end());
    await joined('a', f);
    const run = await openRun();
    const handle = host(run.k2);
    await until(() => handle.holding());
    await until(async () => (await testDb.reissueTold.count()) === 1);
    expect(f.tokens().length).toBe(3);
    await settle(250);
    expect(f.tokens().length).toBe(3);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).pushFailingSince).toBeNull();
  });

  it('a host that has not restarted (its signer\'s key is reissue_only) sends nothing and marks nothing against the server', async () => {
    const f = await fake();
    await joined('a', f);
    await openRun();
    const stale = guardSignerState(testDb, await k1, { ttlMs: 0 });
    const handle = host(stale);
    await until(() => handle.holding());
    await settle(400);
    expect(f.calls.length).toBe(0);
    expect(await testDb.reissueTold.count()).toBe(0);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).pushFailingSince).toBeNull();
  });

  it('with no run, nothing is sent: the notice is the open\'s alone', async () => {
    const f = await fake();
    await joined('a', f);
    const handle = host(await k1);
    await until(() => handle.holding());
    await settle(300);
    expect(f.calls.length).toBe(0);
  });
});
