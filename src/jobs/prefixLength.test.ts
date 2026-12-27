/** R8a (amalit-registry#13): the daily job that sizes the prefix of the prefix query. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { withLock } from '../lib/withLock.js';
import { prefixLengthFor, prefixLengthJob } from './prefixLength.js';
import { runJob } from './runner.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const stored = async () => (await testDb.feedState.findUniqueOrThrow({ where: { id: 1 } })).prefixLength;
const addIdentities = (n: number) => testDb.$executeRaw`INSERT INTO identities (id) SELECT md5(i::text) FROM generate_series(1, ${n}::int) AS i`;

describe('prefixLengthFor', () => {
  it('is 0 below 16,000 identity rows, 1 from there, one more for each 16-fold growth', () => {
    expect(prefixLengthFor(0)).toBe(0);
    expect(prefixLengthFor(15_999)).toBe(0);
    expect(prefixLengthFor(16_000)).toBe(1);
    expect(prefixLengthFor(255_999)).toBe(1);
    expect(prefixLengthFor(256_000)).toBe(2);
    expect(prefixLengthFor(4_095_999)).toBe(2);
    expect(prefixLengthFor(4_096_000)).toBe(3);
    expect(prefixLengthFor(65_536_000)).toBe(4);
  });
});

describe('the prefix length job', () => {
  it('sets feed_state.prefix_length from the count of identity rows', async () => {
    await addIdentities(16_000);
    await prefixLengthJob(testDb).run();
    expect(await stored()).toBe(1);
  });

  it('leaves 0 below 16,000 rows', async () => {
    await addIdentities(50);
    await prefixLengthJob(testDb).run();
    expect(await stored()).toBe(0);
  });

  it('is never lowered: with prefix_length 2 and few rows, the job leaves 2', async () => {
    await testDb.feedState.update({ where: { id: 1 }, data: { prefixLength: 2 } });
    await addIdentities(10);
    await prefixLengthJob(testDb).run();
    expect(await stored()).toBe(2);
  });

  it('is a daily job under its own lock', () => {
    expect(prefixLengthJob(testDb)).toMatchObject({ name: 'prefix-length', everyMs: 86_400_000, lock: true });
  });

  it('started on two hosts at once, it runs on one', async () => {
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const job = { ...prefixLengthJob(testDb), async run() { started++; await gate; } };
    const first = runJob(job);
    while (started === 0) await new Promise((r) => setTimeout(r, 5));
    expect(await runJob(job)).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(started).toBe(1);
    expect((await withLock('prefix-length', async () => 1)).ran).toBe(true);
  });
});

describe('GET /v1/info', () => {
  it('reports prefixLength from feed_state, cached up to 60 seconds in the process', async () => {
    let now = 1_000_000;
    const app = testApp({ hostNow: () => now });
    const read = async () => (JSON.parse((await call(app, 'GET', '/v1/info')).text) as { prefixLength: number }).prefixLength;
    expect(await read()).toBe(0);
    await testDb.feedState.update({ where: { id: 1 }, data: { prefixLength: 2 } });
    expect(await read()).toBe(0); // still the cached value
    now += 59_000;
    expect(await read()).toBe(0);
    now += 2_000;
    expect(await read()).toBe(2);
  });

  it('reports the stored length on a fresh process', async () => {
    await testDb.feedState.update({ where: { id: 1 }, data: { prefixLength: 3 } });
    expect(JSON.parse((await call(testApp(), 'GET', '/v1/info')).text)).toMatchObject({ prefixLength: 3 });
  });
});
