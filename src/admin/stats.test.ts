/** R8b (amalit-registry#14): `admin:stats`, a read-only look at the registry's numbers. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { addChanges } from '../test/pushFixtures.js';
import { seedIdentity, seedServer } from '../test/serverFixtures.js';
import { executeAdmin } from './runAdmin.js';
import { readStats } from '../lib/readStats.js';
import { testConfig } from '../test/app.js';
import { failFlagHours, stats } from './statsScript.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL };
async function run(): Promise<string[]> {
  const out: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(String(line)));
  try {
    expect(await executeAdmin(stats, ['--actor', 'op'], env)).toEqual({ code: 0, line: 'ok' });
  } finally {
    spy.mockRestore();
  }
  return out;
}
const tableCounts = async () => ({
  events: await testDb.operatorEvent.count(),
  changes: await testDb.identityChange.count(),
  servers: await testDb.server.findMany({ orderBy: { id: 'asc' }, select: { id: true, pushAckedSeq: true, pushFailingSince: true, state: true } }),
});

describe('admin:stats', () => {
  it('prints handles by state, identity rows, servers by state and open suspensions', async () => {
    await testDb.handle.createMany({ data: [{ name: 'tmp-aa-one', state: 'active' }, { name: 'tmp-aa-two', state: 'active' }, { name: 'tmp-aa-three', state: 'retired' }] });
    await seedIdentity(testDb);
    await seedIdentity(testDb);
    await seedServer(testDb, 'a', 'joined');
    await seedServer(testDb, 'b', 'pending');
    const lines = await run();
    expect(lines).toContain('handles\tactive\t2');
    expect(lines).toContain('handles\tretired\t1');
    expect(lines).toContain('identities\t2');
    expect(lines).toContain('servers\tjoined\t1');
    expect(lines).toContain('servers\tpending\t1');
    expect(lines).toContain('suspensions\topen\t0');
  });

  it('per server: how far behind its push is (last_seq - push_acked_seq), and claims by day for the last 14 days', async () => {
    await seedServer(testDb, 'a', 'joined');
    await addChanges(7);
    await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 4 WHERE id = 'a'`;
    await testDb.$executeRaw`INSERT INTO server_counters (server_id, class, day, count) VALUES ('a', 'claim', current_date, 5), ('a', 'claim', current_date - 3, 9), ('a', 'claim', current_date - 40, 77)`;
    const lines = await run();
    expect(lines).toContain('push\ta\tbehind\t3');
    const claims = lines.filter((l) => l.startsWith('claims\ta\t'));
    expect(claims.map((l) => l.split('\t')[3])).toEqual(expect.arrayContaining(['5', '9']));
    expect(claims.map((l) => l.split('\t')[3])).not.toContain('77');
  });

  it('a server whose pushes fail shows since when, and UNREACHABLE past 24 hours', async () => {
    await seedServer(testDb, 'a', 'joined');
    await seedServer(testDb, 'b', 'joined');
    await seedServer(testDb, 'c', 'joined');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '2 hours' WHERE id = 'a'`;
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '30 hours' WHERE id = 'b'`;
    const lines = await run();
    const of = (id: string) => lines.find((l) => l.startsWith(`push\t${id}\tfailing`));
    expect(of('a')).toMatch(/^push\ta\tfailing\t\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(of('b')).toMatch(/\tUNREACHABLE>24h$/);
    expect(of('c')).toBeUndefined();
  });

  it('is read-only: it writes no event and changes no row', async () => {
    await seedServer(testDb, 'a', 'joined');
    await addChanges(2);
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '30 hours' WHERE id = 'a'`;
    const before = await tableCounts();
    await run();
    expect(await tableCounts()).toEqual(before);
  });

  it('prints no push URL, no identity id, no display name and no key', async () => {
    const id = await seedIdentity(testDb);
    await seedServer(testDb, 'a', 'joined', { pushUrl: 'https://push.example.test/secret-path' });
    await testDb.handle.create({ data: { name: 'tmp-aa-name', state: 'active' } });
    await testDb.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) VALUES (1, ${id}, 'suspended'::identity_change_kind)`;
    await testDb.$executeRaw`UPDATE feed_state SET last_seq = 1 WHERE id = 1`;
    const text = (await run()).join('\n');
    for (const secret of [id, 'push.example.test', 'secret-path', 'Server a', 'tmp-aa-name', 'tmp-aa']) expect(text, secret).not.toContain(secret);
  });
});

describe('readStats marks a server by the same hours as the flag (the rule is the library\'s, not the script\'s)', () => {
  it('unreachable only past the hours given; no mark without a failing stretch', async () => {
    await seedServer(testDb, 'a', 'joined');
    await seedServer(testDb, 'b', 'joined');
    await seedServer(testDb, 'c', 'joined');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '5 hours' WHERE id = 'a'`;
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '30 hours' WHERE id = 'b'`;
    const at = async (h: number) => Object.fromEntries((await readStats(testDb, h)).pushes.map((p) => [p.id, p.unreachable]));
    expect(await at(24)).toEqual({ a: false, b: true, c: false });
    expect(await at(4)).toEqual({ a: true, b: true, c: false });
    expect(await at(48)).toEqual({ a: false, b: false, c: false });
  });

  it('the script takes the hours from PUSH_FAIL_FLAG_HOURS, 24 when unset or wrong', async () => {
    expect([undefined, '', '0', 'x', '1.5', '-3'].map(failFlagHours)).toEqual([24, 24, 24, 24, 24, 24]);
    expect(failFlagHours(' 48 ')).toBe(48);
    await seedServer(testDb, 'a', 'joined');
    await testDb.$executeRaw`UPDATE servers SET push_failing_since = now() - interval '5 hours' WHERE id = 'a'`;
    process.env.PUSH_FAIL_FLAG_HOURS = '4';
    try {
      expect((await run()).find((l) => l.startsWith('push\ta\tfailing'))).toMatch(/\tUNREACHABLE>4h$/);
    } finally {
      delete process.env.PUSH_FAIL_FLAG_HOURS;
    }
  });
});

describe('the script and the registry read PUSH_FAIL_FLAG_HOURS the same way (one parser)', () => {
  it.each(['1', '24', '48', '1000000', '1000001', '9999999', '12345678', '0', '-1', '1.5', 'abc', '1e3', '0x10', '10 h', ' 36 ', ''])('%j', (v) => {
    let registry = 24; // an unset or blank value takes the default; a wrong one is refused at boot, where this script falls back to the default
    try {
      registry = testConfig({ PUSH_FAIL_FLAG_HOURS: v }).push.failFlagHours;
    } catch {
      registry = 24;
    }
    expect(failFlagHours(v)).toBe(registry);
  });
});
