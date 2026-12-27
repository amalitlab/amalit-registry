/** R8b (amalit-registry#14): one round of the push, for one server. Each test was written before `deliverChanges`. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { startFakePush, noContent, type FakePush } from '../test/pushServer.js';
import { ackedOf, addChanges, countingSigner, devPost, serverRow, tokensWith, type CountingSigner, type Post } from '../test/pushFixtures.js';
import { seedServer } from '../test/serverFixtures.js';
import { deliverChanges } from './deliverChanges.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const open: FakePush[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((f) => f.close())); });
const fake = async (a = noContent) => { const f = await startFakePush(a); open.push(f); return f; };

async function setup(post: Post = devPost()): Promise<{ counting: CountingSigner; run: (id: string) => ReturnType<typeof deliverChanges> }> {
  const counting = await countingSigner();
  const tokens = await tokensWith(counting);
  return { counting, run: (id) => deliverChanges({ db: testDb, tokens, post, failFlagHours: 24 }, id) };
}
const events = () => testDb.operatorEvent.findMany({ where: { action: 'push-failing' }, orderBy: { id: 'asc' } });

describe('deliverChanges: which servers get a round', () => {
  it.each(['pending', 'suspended', 'revoked'] as const)('a %s server is skipped: no call, nothing moved', async (state) => {
    const f = await fake();
    await seedServer(testDb, 'a', state, { pushUrl: f.url });
    await addChanges(3);
    const { run } = await setup();
    expect(await run('a')).toBe('skipped');
    expect(f.calls).toHaveLength(0);
    expect(await ackedOf('a')).toBe(0);
  });

  it('a joined server with no push_url is skipped', async () => {
    await seedServer(testDb, 'a', 'joined', { pushUrl: null });
    await addChanges(3);
    expect(await (await setup()).run('a')).toBe('skipped');
  });

  it('an unknown server is skipped', async () => {
    expect(await (await setup()).run('nobody')).toBe('skipped');
  });

  it('a joined server with nothing after its position is idle, and no call is made', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    const { run } = await setup();
    expect(await run('a')).toBe('idle');
    await addChanges(2);
    await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 2 WHERE id = 'a'`;
    expect(await run('a')).toBe('idle');
    expect(f.calls).toHaveLength(0);
  });
});

describe('deliverChanges: a round that works', () => {
  it('sends the changes after push_acked_seq, in order, and a 204 moves it to the last seq sent', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(5);
    await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 2 WHERE id = 'a'`;
    const { run } = await setup();
    expect(await run('a')).toBe('sent');
    expect(f.seqs()).toEqual([3, 4, 5]);
    expect(await ackedOf('a')).toBe(5);
    expect(await run('a')).toBe('idle');
  });

  it('at most 100 changes a call, in order: 250 arrive as 100, 100 and 50', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(250);
    const { run } = await setup();
    expect([await run('a'), await run('a'), await run('a'), await run('a')]).toEqual(['sent', 'sent', 'sent', 'idle']);
    expect(f.calls.map((c) => c.changes.length)).toEqual([100, 100, 50]);
    expect(f.seqs()).toEqual(Array.from({ length: 250 }, (_v, i) => i + 1));
    expect(await ackedOf('a')).toBe(250);
  });

  it('a 204 clears push_failing_since', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(1);
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '2 hours' WHERE id = 'a'`;
    await (await setup()).run('a');
    expect((await serverRow('a')).pushFailingSince).toBeNull();
  });

  it('a 204 for an older call never moves push_acked_seq down', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(3);
    // While this round is in the air, a later round (another host after a takeover) has moved the position to 10.
    const post: Post = async (url, tokens) => {
      await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 10 WHERE id = 'a'`;
      return devPost()(url, tokens);
    };
    expect(await (await setup(post)).run('a')).toBe('sent');
    expect(await ackedOf('a')).toBe(10);
  });
});

describe('deliverChanges: a round that fails', () => {
  it.each([401, 500, 503, 200])('a %i answer is failed: the position stays, push_failing_since is set', async (status) => {
    const f = await fake((_c, res) => void res.writeHead(status).end());
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(3);
    expect(await (await setup()).run('a')).toBe('failed');
    expect(await ackedOf('a')).toBe(0);
    expect((await serverRow('a')).pushFailingSince).not.toBeNull();
  });

  it('a server that answers nothing (a timeout) is the same', async () => {
    const f = await fake(() => undefined);
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(1);
    expect(await (await setup(devPost(250))).run('a')).toBe('failed');
    expect((await serverRow('a')).pushFailingSince).not.toBeNull();
  });

  it('a refused connection is the same', async () => {
    const f = await fake();
    const url = f.url;
    await f.close();
    open.length = 0;
    await seedServer(testDb, 'a', 'joined', { pushUrl: url });
    await addChanges(1);
    expect(await (await setup()).run('a')).toBe('failed');
  });

  it('a push_url the registry will not call is failed too (production rules), and no request leaves', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(1);
    const strict: Post = async (url, tokens) => (await import('./postChanges.js')).postChanges(url, tokens, { allowPrivate: false, timeoutMs: 500 });
    expect(await (await setup(strict)).run('a')).toBe('failed');
    expect(f.calls).toHaveLength(0);
  });

  it('push_failing_since is set once and is not moved by later failures; the same changes are sent again', async () => {
    const f = await fake((_c, res) => void res.writeHead(500).end());
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(2);
    const { run } = await setup();
    await run('a');
    const first = (await serverRow('a')).pushFailingSince!;
    await new Promise((r) => setTimeout(r, 30));
    await run('a');
    await run('a');
    expect((await serverRow('a')).pushFailingSince!.getTime()).toBe(first.getTime());
    expect(f.calls.map((c) => c.changes.length)).toEqual([2, 2, 2]);
    expect(f.seqs()).toEqual([1, 2, 1, 2, 1, 2]);
  });

  it('a failure after a success starts a new stretch', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(1);
    const { run } = await setup();
    await run('a');
    f.answer((_c, res) => void res.writeHead(500).end());
    await addChanges(1);
    await run('a');
    expect((await serverRow('a')).pushFailingSince).not.toBeNull();
    expect(await ackedOf('a')).toBe(1);
  });
});

describe("deliverChanges: the registry's own failure is not a server's (Victor's delta 2)", () => {
  it('a signer that throws leaves push_failing_since empty, sends nothing, and nothing is skipped when it works again', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(4);
    const { run, counting } = await setup();
    counting.failing(true);
    await expect(run('a')).rejects.toThrow('kms down');
    await expect(run('a')).rejects.toThrow('kms down');
    expect((await serverRow('a')).pushFailingSince).toBeNull();
    expect(await ackedOf('a')).toBe(0);
    expect(f.calls).toHaveLength(0);
    counting.failing(false);
    expect(await run('a')).toBe('sent');
    expect(f.seqs()).toEqual([1, 2, 3, 4]);
  });

  it('a signer that throws on the third change sends nothing of the batch (no half batch), and the position does not move', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(4);
    const counting = await countingSigner();
    let n = 0;
    const flaky = { ...counting.signer, signDigest: (d: Uint8Array) => { if (++n === 3) throw new Error('kms hiccup'); return counting.signer.signDigest(d); } };
    const { ChangeTokens } = await import('./changeTokens.js');
    const tokens = new ChangeTokens({ db: testDb, signer: flaky, issuer: 'https://registry.example' });
    await expect(deliverChanges({ db: testDb, tokens, post: devPost(), failFlagHours: 24 }, 'a')).rejects.toThrow('kms hiccup');
    expect(f.calls).toHaveLength(0);
    expect((await serverRow('a')).pushFailingSince).toBeNull();
    expect(await ackedOf('a')).toBe(0);
  });

  it('a database failure while reading is the registry\'s own too: nothing is marked', async () => {
    const f = await fake();
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(1);
    const counting = await countingSigner();
    const tokens = await tokensWith(counting);
    const broken = new Proxy(testDb, { get: (t, p) => (p === '$queryRaw' ? () => Promise.reject(new Error('db down')) : (t as never)[p as never]) });
    await expect(deliverChanges({ db: broken as never, tokens, post: devPost(), failFlagHours: 24 }, 'a')).rejects.toThrow('db down');
    expect((await serverRow('a')).pushFailingSince).toBeNull();
  });
});

describe('deliverChanges: a server unreachable for 24 hours (one event, it stays joined)', () => {
  async function failing(): Promise<{ run: (id: string) => ReturnType<typeof deliverChanges> }> {
    const f = await fake((_c, res) => void res.writeHead(500).end());
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(2);
    return setup();
  }

  it('after 24 hours one push-failing event is written, however many rounds fail; the server stays joined', async () => {
    const { run } = await failing();
    await run('a');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '25 hours' WHERE id = 'a'`;
    await run('a');
    await run('a');
    const written = await events();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ actor: 'system', action: 'push-failing', targetKind: 'server', target: 'a' });
    expect(written[0]!.detail).toBeNull();
    expect((await serverRow('a')).state).toBe('joined');
  });

  it('under 24 hours writes none; exactly the threshold is the edge', async () => {
    const { run } = await failing();
    await run('a');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '23 hours 59 minutes' WHERE id = 'a'`;
    await run('a');
    expect(await events()).toHaveLength(0);
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '24 hours 1 minute' WHERE id = 'a'`;
    await run('a');
    expect(await events()).toHaveLength(1);
  });

  it('a new failing stretch writes a new event', async () => {
    const { run } = await failing();
    await run('a');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '25 hours' WHERE id = 'a'`;
    await run('a');
    // The first stretch ends (a 204 clears it) and the event it wrote is from long ago; then a second stretch passes 24 hours.
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = NULL WHERE id = 'a'`;
    await testDb.$executeRaw`UPDATE operator_events SET created_at = now() - interval '30 hours' WHERE action = 'push-failing'`;
    await run('a');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '25 hours' WHERE id = 'a'`;
    await run('a');
    await run('a');
    expect(await events()).toHaveLength(2);
  });

  it('the event holds no identity id and no url (U4)', async () => {
    const { run } = await failing();
    await run('a');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '25 hours' WHERE id = 'a'`;
    await run('a');
    const text = JSON.stringify((await events()).map((e) => ({ ...e, id: undefined })));
    expect(text).not.toMatch(/[0-9a-f]{32}/);
    expect(text).not.toContain('127.0.0.1');
  });

  it('two rounds at once (two hosts) write one event', async () => {
    const { run } = await failing();
    await run('a');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '25 hours' WHERE id = 'a'`;
    await Promise.all([run('a'), run('a'), run('a')]);
    expect(await events()).toHaveLength(1);
  });
});
