/** R8a (amalit-registry#13): the four identity routes: suspend, unsuspend, the feed and the prefix query. "Two hosts" are two app instances on one database. */
import type { Express } from 'express';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { suspendedByPrefix } from '../lib/suspendedByPrefix.js';
import { testApp } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { feed, seedIdentity, stateOf } from '../test/serverFixtures.js';
import { codeOf, seedSigningServer, sendSigned, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());

const SUSPEND = '/v1/identities/suspend';
const UNSUSPEND = '/v1/identities/unsuspend';
const CHANGES = '/v1/identities/changes';
const PREFIX = '/v1/identities/suspended';

let eu: TestServer;
let us: TestServer;
let app: Express;

beforeEach(async () => {
  await resetDb();
  eu = await seedSigningServer('eu');
  us = await seedSigningServer('us');
  await testDb.server.updateMany({ data: { canSuspend: true } });
  app = testApp();
});

async function post(path: string, body: unknown, signer: TestServer = eu, theApp: Express = app) {
  const text = JSON.stringify(body);
  return sendSigned(theApp, path, text, await tokenFor(signer, path, text));
}
async function get(path: string, signer: TestServer = eu, theApp: Express = app) {
  return call(theApp, 'GET', path, { headers: { authorization: `Amalit-Server ${await tokenFor(signer, path, '', { method: 'GET' })}` } });
}
const json = (a: { text: string }) => JSON.parse(a.text) as Record<string, any>;
const suspend = (id: string, signer?: TestServer, theApp?: Express) => post(SUSPEND, { id }, signer, theApp);
const SQL_CHANGES = async (n: number) => {
  await testDb.$executeRaw`INSERT INTO identities (id, state) SELECT md5(i::text), 'suspended' FROM generate_series(1, ${n}::int) AS i`;
  await testDb.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) SELECT i, md5(i::text), 'suspended' FROM generate_series(1, ${n}::int) AS i`;
  await testDb.$executeRaw`UPDATE feed_state SET last_seq = ${n}`;
};

describe('POST /v1/identities/suspend and /unsuspend', () => {
  it('suspend answers 200 with the state; unsuspend lifts the caller\'s own', async () => {
    const id = await seedIdentity(testDb);
    const a = await suspend(id);
    expect(a.status).toBe(200);
    expect(json(a)).toEqual({ state: 'suspended' });
    const b = await post(UNSUSPEND, { id });
    expect(b.status).toBe(200);
    expect(json(b)).toEqual({ state: 'active' });
  });

  it('without can_suspend: suspend is NOT_PERMITTED (403), unsuspend still works', async () => {
    const id = await seedIdentity(testDb);
    await suspend(id);
    await testDb.server.update({ where: { id: 'eu' }, data: { canSuspend: false } });
    const other = await seedIdentity(testDb);
    const refused = await suspend(other);
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe('NOT_PERMITTED');
    expect(json(await post(UNSUSPEND, { id }))).toEqual({ state: 'active' });
  });

  it('an unknown id is IDENTITY_UNKNOWN (404) on both', async () => {
    const unknown = '0123456789abcdef0123456789abcdef';
    expect(codeOf(await suspend(unknown))).toBe('IDENTITY_UNKNOWN');
    expect(codeOf(await post(UNSUSPEND, { id: unknown }))).toBe('IDENTITY_UNKNOWN');
  });

  it('a body that is not exactly { id: 32 lower-case hex } is BAD_REQUEST', async () => {
    for (const body of [{}, { id: 'AB' }, { id: '0123456789ABCDEF0123456789ABCDEF' }, { id: 'x'.repeat(32) }, { id: 5 }, { id: '0123456789abcdef0123456789abcdef', extra: 1 }]) {
      expect(codeOf(await post(SUSPEND, body)), JSON.stringify(body)).toBe('BAD_REQUEST');
      expect(codeOf(await post(UNSUSPEND, body)), JSON.stringify(body)).toBe('BAD_REQUEST');
    }
  });

  it('a request without a signature is UNAUTHENTICATED', async () => {
    expect((await call(app, 'POST', SUSPEND, { body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(401);
  });

  it('the answer holds the state and nothing else: a deleted id answers deleted', async () => {
    const id = await seedIdentity(testDb);
    await testDb.operatorBlock.create({ data: { identityId: id, kind: 'deleted' } });
    await testDb.identity.update({ where: { id }, data: { state: 'deleted' } });
    expect(json(await suspend(id))).toEqual({ state: 'deleted' });
  });
});

describe('numbers and the feed', () => {
  it('50 parallel suspends on two hosts get 50 consecutive numbers in commit order', async () => {
    const hostB = testApp();
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(await seedIdentity(testDb));
    const answers = await Promise.all(ids.map((id, i) => suspend(id, i % 2 === 0 ? eu : us, i % 2 === 0 ? app : hostB)));
    expect(answers.map((a) => a.status)).toEqual(Array(50).fill(200));
    const seqs = (await testDb.identityChange.findMany({ orderBy: { seq: 'asc' } })).map((c) => Number(c.seq));
    expect(seqs).toEqual(Array.from({ length: 50 }, (_v, i) => i + 1));
    expect(Number((await testDb.feedState.findUniqueOrThrow({ where: { id: 1 } })).lastSeq)).toBe(50);
  });

  it('a rolled-back suspend leaves no gap', async () => {
    const [a, b] = [await seedIdentity(testDb), await seedIdentity(testDb)];
    await suspend(a);
    // the next suspend fails inside its transaction, after it took a number
    await testDb.$executeRaw`CREATE OR REPLACE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`;
    await testDb.$executeRawUnsafe(`CREATE TRIGGER fail_change BEFORE UPDATE ON identities FOR EACH ROW WHEN (NEW.id = '${b}') EXECUTE FUNCTION fail_once()`); // b is 32 hex characters
    try {
      expect((await suspend(b)).status).toBe(500);
    } finally {
      await testDb.$executeRaw`DROP TRIGGER fail_change ON identities`;
      await testDb.$executeRaw`DROP FUNCTION fail_once()`;
    }
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] });
    expect(await testDb.identitySuspension.count({ where: { identityId: b } })).toBe(0);
    await suspend(b);
    expect((await feed()).changes.map((c) => c.seq)).toEqual([1, 2]);
  });

  it('changes?since=n gives every change after n, in order, 1,000 a call, with last', async () => {
    await SQL_CHANGES(1500);
    const first = json(await get(`${CHANGES}?since=0`));
    expect(first.last).toBe(1500);
    expect(first.changes).toHaveLength(1000);
    expect(first.changes[0]).toMatchObject({ seq: 1, change: 'suspended' });
    expect(first.changes[999].seq).toBe(1000);
    const rest = json(await get(`${CHANGES}?since=1000`));
    expect(rest.changes.map((c: { seq: number }) => c.seq)).toEqual(Array.from({ length: 500 }, (_v, i) => 1001 + i));
    expect(rest.last).toBe(1500);
    expect(Object.keys(first.changes[0]).sort()).toEqual(['change', 'id', 'seq']);
  });

  it('it moves the caller\'s push_acked_seq to since: never down, never above last_seq', async () => {
    await SQL_CHANGES(20);
    const acked = async (id: string) => Number((await testDb.server.findUniqueOrThrow({ where: { id } })).pushAckedSeq);
    await get(`${CHANGES}?since=10`);
    expect(await acked('eu')).toBe(10);
    await get(`${CHANGES}?since=4`);
    expect(await acked('eu')).toBe(10);
    await get(`${CHANGES}?since=999`);
    expect(await acked('eu')).toBe(20);
    expect(await acked('us')).toBe(0);
  });

  it('without since it gives only last, and moves nothing', async () => {
    await SQL_CHANGES(5);
    const a = await get(CHANGES);
    expect(a.status).toBe(200);
    expect(json(a)).toEqual({ last: 5 });
    expect(Number((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).pushAckedSeq)).toBe(0);
  });

  it('since is a strict non-negative integer; no other query parameter is allowed', async () => {
    for (const q of ['since=-1', 'since=1.5', 'since=abc', 'since=', 'since=1e3', 'since=0x10', 'since=1&since=2', 'since=99999999999999999999', 'other=1', 'since=1&other=2']) {
      expect(codeOf(await get(`${CHANGES}?${q}`)), q).toBe('BAD_REQUEST');
    }
  });

  it('every joined server gets the same feed, whichever ids it holds', async () => {
    const [a, b] = [await seedIdentity(testDb), await seedIdentity(testDb)];
    await suspend(a, eu);
    await suspend(b, us);
    const [one, two] = [await get(`${CHANGES}?since=0`, eu), await get(`${CHANGES}?since=0`, us)];
    expect(one.text).toBe(two.text);
    expect(json(one).changes.map((c: { id: string }) => c.id)).toEqual([a, b]);
  });

  it('carries suspended and lifted only (a deleted block goes out as suspended)', async () => {
    const id = await seedIdentity(testDb);
    await testDb.operatorBlock.create({ data: { identityId: id, kind: 'deleted' } });
    await testDb.$transaction(async (tx) => { const { refreshIdentityState } = await import('../lib/refreshIdentityState.js'); await refreshIdentityState(tx, id); });
    expect(json(await get(`${CHANGES}?since=0`)).changes).toEqual([{ seq: 1, id, change: 'suspended' }]);
  });
});

describe('POST /v1/identities/suspended (the prefix query)', () => {
  async function seedPrefixes(): Promise<void> {
    await testDb.feedState.update({ where: { id: 1 }, data: { prefixLength: 2 } });
    await testDb.$executeRaw`INSERT INTO identities (id, state) VALUES
      (${'ab' + '0'.repeat(30)}, 'active'), (${'ab' + '1'.repeat(30)}, 'suspended'), (${'ab' + '2'.repeat(30)}, 'deleted'), (${'ac' + '3'.repeat(30)}, 'suspended')`;
  }

  it('gives every suspended and deleted id that starts with the prefix, and no other', async () => {
    await seedPrefixes();
    const a = await post(PREFIX, { prefix: 'ab' });
    expect(a.status).toBe(200);
    expect(json(a)).toEqual({ ids: ['ab' + '1'.repeat(30), 'ab' + '2'.repeat(30)] });
  });

  it('a longer prefix is PREFIX_TOO_LONG; a shorter one and the empty one work', async () => {
    await seedPrefixes();
    expect(codeOf(await post(PREFIX, { prefix: 'abc' }))).toBe('PREFIX_TOO_LONG');
    expect(json(await post(PREFIX, { prefix: 'a' })).ids).toHaveLength(3);
    expect(json(await post(PREFIX, { prefix: '' })).ids).toHaveLength(3);
  });

  it('upper-case or non-hex input, a wrong type or an extra member is BAD_REQUEST', async () => {
    await seedPrefixes();
    for (const body of [{ prefix: 'AB' }, { prefix: 'zz' }, { prefix: 'a%' }, { prefix: "a'" }, { prefix: 1 }, {}, { prefix: 'ab', extra: true }]) {
      expect(codeOf(await post(PREFIX, body)), JSON.stringify(body)).toBe('BAD_REQUEST');
    }
  });

  describe('the index identities_blocked_idx bounds the prefix query (not only names it)', () => {
    // Seqscans are off so a table this small still plans an index. The index is `text_pattern_ops`, so `id LIKE 'ab%'` becomes the range
    // `id ~>=~ 'ab' AND id ~<~ 'ac'` as an `Index Cond`: that is the bound. A plan that only NAMES the index (an ordered scan of the
    // whole partial index with the LIKE as a `Filter`, which `ORDER BY id` also allows) would read every blocked id for every query.
    const BOUND = /Index Cond: \(\(id ~>=~ 'ab'::text\) AND \(id ~<~ 'ac'::text\)\)/;
    const planOf = (run: (tx: Parameters<Parameters<typeof testDb.$transaction>[0]>[0]) => Promise<{ 'QUERY PLAN': string }[]>) =>
      testDb.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
        return (await run(tx)).map((r) => r['QUERY PLAN']).join('\n');
      });

    it('a literal prefix: an Index Cond on id, on this index', async () => {
      await seedPrefixes();
      const plan = await planOf((tx) => tx.$queryRawUnsafe(`EXPLAIN SELECT id FROM identities WHERE state <> 'active' AND id LIKE 'ab' || '%' ORDER BY id`));
      expect(plan).toContain('identities_blocked_idx');
      expect(plan).toMatch(BOUND);
    });

    it("the registry's own query (recorded from suspendedByPrefix, with its bound parameter): an Index Cond on id, on this index", async () => {
      await seedPrefixes();
      const plan = await planOf(async (tx) => {
        // The function's own tagged template, captured as it is called: its text and its values, so a change to the query is the one tested.
        let sql = '';
        let values: unknown[] = [];
        const recorder = {
          $queryRaw: (strings: TemplateStringsArray, ...vals: unknown[]) => {
            const text = strings.reduce((acc, part, i) => acc + part + (i < vals.length ? '$' + String(i + 1) : ''), '');
            if (text.includes('FROM identities')) {
              sql = text;
              values = vals;
            }
            return tx.$queryRaw(strings, ...vals);
          },
        };
        await suspendedByPrefix(recorder as never, 'ab');
        expect(sql).not.toBe('');
        return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>('EXPLAIN ' + sql, ...values);
      });
      expect(plan).toContain('identities_blocked_idx');
      expect(plan).toMatch(BOUND);
    });

    it('a prepared statement, as its first executions are planned (custom plan): an Index Cond on id', async () => {
      await seedPrefixes();
      const plan = await planOf(async (tx) => {
        await tx.$executeRawUnsafe(`PREPARE prefix_q(text) AS SELECT id FROM identities WHERE state <> 'active' AND id LIKE $1 || '%' ORDER BY id`);
        return tx.$queryRawUnsafe(`EXPLAIN EXECUTE prefix_q('ab')`);
      });
      expect(plan).toContain('identities_blocked_idx');
      expect(plan).toMatch(BOUND);
    });

    it('the check can fail: a query that does not bound the prefix has no such Index Cond', async () => {
      await seedPrefixes();
      const plan = await planOf((tx) => tx.$queryRawUnsafe(`EXPLAIN SELECT id FROM identities WHERE state <> 'active' AND id LIKE '%ab' ORDER BY id`));
      expect(plan).not.toMatch(BOUND);
    });
  });
});

describe('limits', () => {
  it('the 4th suspend in an hour and the 4th prefix query in a minute answer 429 RATE_LIMITED (limits set low)', async () => {
    const low = testApp({ env: { LIMIT_SUSPEND_PER_HOUR: '3', LIMIT_SUSPENDED_PER_MINUTE: '3', LIMIT_CHANGES_PER_MINUTE: '3' } });
    const id = await seedIdentity(testDb);
    for (let i = 0; i < 3; i++) expect((await suspend(id, eu, low)).status).toBe(200);
    const over = await suspend(id, eu, low);
    expect(over.status).toBe(429);
    expect(codeOf(over)).toBe('RATE_LIMITED');
    expect((await suspend(id, us, low)).status).toBe(200); // per server
    for (let i = 0; i < 3; i++) expect((await post(PREFIX, { prefix: '' }, eu, low)).status).toBe(200);
    expect((await post(PREFIX, { prefix: '' }, eu, low)).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await get(CHANGES, eu, low)).status).toBe(200);
    expect((await get(CHANGES, eu, low)).status).toBe(429);
  });

  it('unsuspend has the general signed limit only', async () => {
    const low = testApp({ env: { LIMIT_SUSPEND_PER_HOUR: '1' } });
    const id = await seedIdentity(testDb);
    for (let i = 0; i < 5; i++) expect((await post(UNSUSPEND, { id }, eu, low)).status).toBe(200);
  });
});

describe('logs', () => {
  it('no id and no prefix is in any log line of these routes, and each line holds the calling server', async () => {
    const id = 'cafe0123456789abcdef0123456789ab';
    await testDb.identity.create({ data: { id } });
    await testDb.feedState.update({ where: { id: 1 }, data: { prefixLength: 4 } });
    const captured = await captureOutput(async () => {
      await suspend(id);
      await suspend('deadbeefdeadbeefdeadbeefdeadbeef'); // unknown
      await post(PREFIX, { prefix: 'cafe' });
      await post(PREFIX, { prefix: 'cafe0' }); // too long
      await post(UNSUSPEND, { id });
      await get(`${CHANGES}?since=0`);
    });
    const lines = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const routeLines = lines.filter((l) => [SUSPEND, UNSUSPEND, CHANGES, PREFIX].includes(String(l.route)));
    expect(routeLines.length).toBe(6);
    for (const l of routeLines) expect(l.server).toBe('eu');
    expectNoMarkers(captured, [id, 'deadbeefdeadbeefdeadbeefdeadbeef', 'cafe0123', 'cafe0']);
    expect(captured.logs).not.toContain('since');
    expect(await stateOf(id)).toBe('active');
  });
});
