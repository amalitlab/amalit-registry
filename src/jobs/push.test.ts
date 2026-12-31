/** R8b (amalit-registry#14): the push job, end to end against fake servers on real Postgres. Each test was written before the job. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyChange } from '../../packages/registry-client/src/index.js';
import { approveServer } from '../lib/approveServer.js';
import { liftServerSuspension } from '../lib/liftServerSuspension.js';
import { setOperatorBlock } from '../lib/operatorBlocks.js';
import { postChanges, type PushResult } from '../lib/postChanges.js';
import { suspendServer } from '../lib/suspendServer.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { noContent, startFakePush, type Answerer, type FakePush } from '../test/pushServer.js';
import { ackedOf, addChanges, countingSigner, ISS, serverRow, tokensWith, type CountingSigner, type Post } from '../test/pushFixtures.js';
import { newClient, seedIdentity, seedServer } from '../test/serverFixtures.js';
import { lockKey } from '../lib/withLock.js';
import { PUSH_LOCK, startPush, type PushHandle } from './push.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const fakes: FakePush[] = [];
const hosts: PushHandle[] = [];
const clients: ReturnType<typeof newClient>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
  await Promise.all(fakes.splice(0).map((f) => f.close()));
  await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
});
const fake = async (a: Answerer = noContent) => { const f = await startFakePush(a); fakes.push(f); return f; };
const joined = async (id: string, f: FakePush) => seedServer(testDb, id, 'joined', { pushUrl: f.url });
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await settle(15);
  }
}
/** Ends the session that holds the push lock, and only it: other files' lock sessions (holdLock.test.ts) run in parallel. */
async function terminatePushLock(): Promise<void> {
  const key = BigInt(lockKey(PUSH_LOCK));
  const classid = Number(key >> 32n) >>> 0;
  const objid = Number(key & 0xffffffffn) >>> 0;
  await testDb.$executeRaw`
    SELECT pg_terminate_backend(pid) FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid = ${classid}::oid AND objid = ${objid}::oid AND pid <> pg_backend_pid()`;
}
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_v, i) => a + i);

interface Opts { counting?: CountingSigner; intervalMs?: number; maxInFlight?: number; postTimeoutMs?: number; baseMs?: number; capMs?: number; post?: Post; own?: boolean }
async function host(o: Opts = {}): Promise<{ handle: PushHandle; counting: CountingSigner; posts: () => number; postsWithoutLock: () => number }> {
  const db = o.own ? newClient() : testDb;
  if (o.own) clients.push(db);
  const counting = o.counting ?? (await countingSigner());
  const tokens = await tokensWith(counting, db);
  let posts = 0;
  let withoutLock = 0;
  const real: Post = o.post ?? ((url, t) => postChanges(url, t, { allowPrivate: true, timeoutMs: o.postTimeoutMs ?? 1000 }));
  const post: Post = (url, t) => {
    posts++;
    if (!handle.holding()) withoutLock++;
    return real(url, t);
  };
  const handle: PushHandle = startPush({
    db, tokens, databaseUrl: process.env.DATABASE_URL, intervalMs: o.intervalMs ?? 10_000, failFlagHours: 24, maxInFlight: o.maxInFlight ?? 32,
    post, backoff: { baseMs: o.baseMs ?? 40, capMs: o.capMs ?? 160 },
  });
  hosts.push(handle);
  return { handle, counting, posts: () => posts, postsWithoutLock: () => withoutLock };
}

describe('the push: what is sent, and to whom', () => {
  it('a fake server gets each change within seconds, as a token verifyChange accepts (the change wakes the job, the interval is 10 s)', async () => {
    const f = await fake();
    await joined('a', f);
    const { handle, counting } = await host();
    await until(() => handle.holding());
    const id = await seedIdentity(testDb);
    const started = Date.now();
    await testDb.$transaction((t) => setOperatorBlock(t, { identityId: id, kind: 'suspended' }));
    await until(() => f.calls.length === 1, 2000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(f.calls[0]!.changes).toHaveLength(1);
    const keys = [{ kid: counting.signer.kid, publicJwk: counting.signer.publicJwk, state: 'current' as const }];
    expect(await verifyChange(f.calls[0]!.changes[0]!, keys, { issuer: ISS })).toEqual({ seq: 1, id, change: 'suspended' });
    await until(async () => (await ackedOf('a')) === 1);
  });

  it('the KMS signs once per change: three joined servers and five changes make five signatures', async () => {
    const fs = await Promise.all([fake(), fake(), fake()]);
    await Promise.all(fs.map((f, i) => joined(`s${i}`, f)));
    await addChanges(5);
    const { counting } = await host();
    await until(() => fs.every((f) => f.seqs().length === 5));
    expect(counting.signs()).toBe(5);
    for (const f of fs) expect(f.seqs()).toEqual(range(1, 5));
  });

  it('a pending, a suspended and a revoked server get none; the joined one does', async () => {
    const [p, s, r, j] = await Promise.all([fake(), fake(), fake(), fake()]);
    await seedServer(testDb, 'p', 'pending', { pushUrl: p!.url });
    await seedServer(testDb, 's', 'suspended', { pushUrl: s!.url });
    await seedServer(testDb, 'r', 'revoked', { pushUrl: r!.url });
    await joined('j', j!);
    await addChanges(3);
    await host({ intervalMs: 50 });
    await until(() => j!.seqs().length === 3);
    await settle(300);
    expect([p!.calls.length, s!.calls.length, r!.calls.length]).toEqual([0, 0, 0]);
  });

  it('changes made while a server is suspended reach it after the lift, in order, none skipped', async () => {
    const f = await fake();
    await joined('a', f);
    await host({ intervalMs: 50 });
    await testDb.$transaction((t) => suspendServer(t, 'a'));
    await addChanges(3);
    await settle(400);
    expect(f.calls).toHaveLength(0);
    await testDb.$transaction((t) => liftServerSuspension(t, 'a'));
    await until(() => f.seqs().length === 3);
    expect(f.seqs()).toEqual([1, 2, 3]);
  });

  it('at most 100 changes a call, in order: 250 arrive as 100, 100 and 50', async () => {
    const f = await fake();
    await joined('a', f);
    await addChanges(250);
    await host();
    await until(() => f.seqs().length === 250, 8000);
    expect(f.calls.map((c) => c.changes.length)).toEqual([100, 100, 50]);
    expect(f.seqs()).toEqual(range(1, 250));
  });

  it('a newly approved server is sent only what came after it joined: 5 changes, approve, 1 more: only the sixth', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'pending', { pushUrl: f.url });
    await addChanges(5);
    await host({ intervalMs: 50 });
    await testDb.$transaction((t) => approveServer(t, 'a'));
    await settle(300);
    expect(f.calls).toHaveLength(0);
    await addChanges(1);
    await until(() => f.seqs().length === 1);
    expect(f.seqs()).toEqual([6]);
  });
});

describe('the push: failure and retry', () => {
  it('a server that answers 500 gets the same change again after the pause, later changes behind it in order; push_failing_since is set once', async () => {
    let n = 0;
    const f = await fake((_c, res) => void res.writeHead(++n <= 2 ? 500 : 204).end());
    await joined('a', f);
    await addChanges(3);
    await host();
    await until(() => n >= 1);
    await until(async () => (await serverRow('a')).pushFailingSince !== null);
    const since = (await serverRow('a')).pushFailingSince!;
    await until(() => f.calls.length >= 3);
    expect((await serverRow('a')).pushFailingSince?.getTime() ?? since.getTime()).toBe(since.getTime());
    expect(f.calls.slice(0, 3).map((c) => c.changes.length)).toEqual([3, 3, 3]);
    expect(f.seqs().slice(0, 9)).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3]);
    await until(async () => (await ackedOf('a')) === 3);
    expect((await serverRow('a')).pushFailingSince).toBeNull();
  });

  it('a server that answers nothing (a timeout) is treated the same, and the same change is sent again', async () => {
    let n = 0;
    const f = await fake((_c, res) => { if (++n > 1) res.writeHead(204).end(); });
    await joined('a', f);
    await addChanges(2);
    await host({ postTimeoutMs: 200 });
    await until(() => f.calls.length >= 2, 4000);
    expect(f.seqs().slice(0, 4)).toEqual([1, 2, 1, 2]);
    await until(async () => (await ackedOf('a')) === 2);
  });

  it('the pauses grow: 1, 2, 4 units up to the cap (the unit is 40 ms here)', async () => {
    const f = await fake((_c, res) => void res.writeHead(500).end());
    await joined('a', f);
    await addChanges(1);
    await host({ baseMs: 40, capMs: 160 });
    await until(() => f.calls.length >= 6, 4000);
    const gaps = f.calls.slice(1, 6).map((c, i) => c.at - f.calls[i]!.at);
    expect(gaps[0]).toBeGreaterThanOrEqual(35);
    expect(gaps[1]).toBeGreaterThanOrEqual(70);
    expect(gaps[2]).toBeGreaterThanOrEqual(140);
    expect(gaps[3]).toBeGreaterThanOrEqual(140);
    for (const g of gaps.slice(3)) expect(g).toBeLessThan(160 + 250); // the cap holds
    expect(gaps[3]!).toBeLessThan(gaps[2]! + 250);
  });

  it('a success resets the pause', async () => {
    let n = 0;
    const f = await fake((_c, res) => void res.writeHead(n++ < 3 ? 500 : 204).end());
    await joined('a', f);
    await addChanges(1);
    await host({ baseMs: 40, capMs: 640 });
    await until(async () => (await ackedOf('a')) === 1);
    await addChanges(1);
    f.answer((_c, res) => void res.writeHead(500).end());
    await until(() => f.calls.length >= 6, 3000);
    // Call 3 was the success; calls 4 and 5 failed: the pause between them is the base again (40 ms), not the 320 ms it had grown to.
    expect(f.calls[5]!.at - f.calls[4]!.at).toBeLessThan(200);
  });

  it('it never gives up while the server is joined: many failures, and it still tries', async () => {
    const f = await fake((_c, res) => void res.writeHead(503).end());
    await joined('a', f);
    await addChanges(1);
    await host({ baseMs: 10, capMs: 20 });
    await until(() => f.calls.length >= 15, 4000);
    f.answer(noContent);
    await until(async () => (await ackedOf('a')) === 1, 3000);
  });

  it('a signer that throws is not a failing server: push_failing_since stays empty, and when it works again every change arrives in order', async () => {
    const f = await fake();
    await joined('a', f);
    await addChanges(3);
    const counting = await countingSigner();
    counting.failing(true);
    await host({ counting, baseMs: 20, capMs: 40 });
    await settle(500);
    expect((await serverRow('a')).pushFailingSince).toBeNull();
    expect(f.calls).toHaveLength(0);
    counting.failing(false);
    await until(() => f.seqs().length === 3, 3000);
    expect(f.seqs()).toEqual([1, 2, 3]);
  });

  it('a redirect answer is a failure and is not followed', async () => {
    const target = await fake();
    const f = await fake((_c, res) => void res.writeHead(307, { location: target.url }).end());
    await joined('a', f);
    await addChanges(1);
    await host({ baseMs: 20, capMs: 40 });
    await until(() => f.calls.length >= 2);
    expect(target.calls).toHaveLength(0);
    expect(await ackedOf('a')).toBe(0);
  });
});

describe('the push: servers do not delay each other (and the cap on posts in flight, P5)', () => {
  it('while one fake server hangs, another gets its changes at once', async () => {
    const slow = await fake(() => undefined);
    const quick = await fake();
    await joined('slow', slow);
    await joined('quick', quick);
    await addChanges(2);
    const started = Date.now();
    await host({ postTimeoutMs: 3000 });
    await until(() => quick.seqs().length === 2, 2000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(slow.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('at most maxInFlight posts are in the air; the rest wait their turn, and all are served', async () => {
    let inFlight = 0;
    let peak = 0;
    const answer: Answerer = (_c, res) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      setTimeout(() => { inFlight--; res.writeHead(204).end(); }, 120);
    };
    const fs = await Promise.all(Array.from({ length: 8 }, () => fake(answer)));
    await Promise.all(fs.map((f, i) => joined(`s${i}`, f)));
    await addChanges(1);
    await host({ maxInFlight: 2 });
    await until(() => fs.every((f) => f.calls.length === 1), 5000);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(2);
  });
});

describe('the push: one host at a time (B12), and the lock is watched (P4)', () => {
  it('two hosts: only one posts', async () => {
    const f = await fake();
    await joined('a', f);
    await addChanges(3);
    const a = await host({ own: true, intervalMs: 100 });
    const b = await host({ own: true, intervalMs: 100 });
    await until(() => f.seqs().length === 3);
    await settle(400);
    expect([a.posts(), b.posts()].sort()).toEqual([0, 1]);
    expect([a.handle.holding(), b.handle.holding()].sort()).toEqual([false, true]);
  });

  it('when the holder stops between changes 2 and 3 of 5, the other takes over: the server ends with 1 to 5 in order, none missing', async () => {
    const f = await fake();
    await joined('a', f);
    await addChanges(2);
    const a = await host({ own: true, intervalMs: 80 });
    await until(() => a.handle.holding());
    const b = await host({ own: true, intervalMs: 80 });
    await until(() => f.seqs().length === 2);
    await a.handle.stop();
    await addChanges(3);
    await until(() => b.handle.holding(), 3000);
    await until(() => Math.max(0, ...f.seqs()) === 5, 4000);
    const perCall: number[][] = [];
    let at = 0;
    for (const c of f.calls) { perCall.push(f.seqs().slice(at, at + c.changes.length)); at += c.changes.length; }
    for (const seqs of perCall) expect(seqs).toEqual(range(seqs[0]!, seqs[0]! + seqs.length - 1)); // each call is consecutive, ascending
    perCall.slice(1).forEach((seqs, i) => { expect(seqs[0]!).toBeLessThanOrEqual(perCall[i]![perCall[i]!.length - 1]! + 1); }); // never a gap between calls
    expect([...new Set(f.seqs())].sort((x, y) => x - y)).toEqual(range(1, 5));
    await until(async () => (await ackedOf('a')) === 5);
  });

  it('a lost lock session stops this host before its next post: no host ever posts without holding the lock, and every change still arrives', async () => {
    const f = await fake();
    await joined('a', f);
    const a = await host({ own: true, intervalMs: 80 });
    await until(() => a.handle.holding());
    const b = await host({ own: true, intervalMs: 80 });
    await settle(200);
    expect(b.handle.holding()).toBe(false);
    await terminatePushLock();
    await until(() => !a.handle.holding(), 2000);
    await addChanges(2);
    // Whichever host gets the lock next (a tries again as b does), the changes arrive, once the lock is held again.
    await until(() => f.seqs().length >= 2, 4000);
    await until(() => a.handle.holding() !== b.handle.holding(), 2000); // exactly one holds
    expect(a.postsWithoutLock()).toBe(0);
    expect(b.postsWithoutLock()).toBe(0);
    await until(async () => (await ackedOf('a')) === 2);
    expect(new Set(f.seqs())).toEqual(new Set([1, 2]));
  });

  it('a lost lock session stops a loop that is backing off: no post until the lock is held again', async () => {
    const f = await fake((_c, res) => void res.writeHead(500).end());
    await joined('a', f);
    await addChanges(1);
    const a = await host({ own: true, intervalMs: 1500, baseMs: 20, capMs: 40 });
    await until(() => f.calls.length >= 3);
    await terminatePushLock();
    await until(() => !a.handle.holding(), 1000);
    await settle(100); // a round already in the air may finish
    const at = f.calls.length;
    await settle(400); // shorter than the 1.5 s interval: the lock is not taken again yet
    expect(f.calls.length).toBe(at);
    expect(a.postsWithoutLock()).toBe(0);
  });

  it('stop ends the loops and releases the lock: a later host takes it', async () => {
    const f = await fake((_c, res) => void res.writeHead(500).end());
    await joined('a', f);
    await addChanges(1);
    const a = await host({ own: true, intervalMs: 60, baseMs: 20, capMs: 40 });
    await until(() => f.calls.length >= 2);
    await a.handle.stop();
    const callsAtStop = f.calls.length;
    await settle(300);
    expect(f.calls.length).toBe(callsAtStop);
    const b = await host({ own: true, intervalMs: 60 });
    await until(() => b.handle.holding(), 2000);
  });
});

describe('the push: U4, U5 (nothing of an identity or a response in any log)', () => {
  it('a failed push logs the server, a result class and a seq range, and no id, no url, no response body', async () => {
    const f = await fake((_c, res) => void res.writeHead(500).end('CANARY-RESPONSE-BODY-7f3a'));
    await joined('a', f);
    const id = await seedIdentity(testDb);
    await testDb.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) VALUES (1, ${id}, 'suspended'::identity_change_kind)`;
    await testDb.$executeRaw`UPDATE feed_state SET last_seq = 1 WHERE id = 1`;
    const captured = await captureOutput(async () => {
      await host({ baseMs: 20, capMs: 40 });
      await until(() => f.calls.length >= 3);
    });
    expect(captured.logs).toContain('push.failed');
    expect(captured.logs).toContain('"server":"a"');
    expectNoMarkers(captured, [id, 'CANARY-RESPONSE-BODY-7f3a', f.url, `127.0.0.1:${f.port}`]);
  });
});
