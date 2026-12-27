/** R8b (amalit-registry#14): `refreshIdentityState` wakes the push holder with an empty `pg_notify` where it writes a change. */
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { seedBlock, seedIdentity, seedServer } from '../test/serverFixtures.js';
import { refreshIdentityState } from './refreshIdentityState.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

async function listen(): Promise<{ payloads: string[]; close: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const payloads: string[] = [];
  client.on('notification', (n) => payloads.push(`${n.channel}:${n.payload ?? ''}`));
  await client.query('LISTEN amalit_changes');
  return { payloads, close: () => client.end() };
}
const settle = () => new Promise((r) => setTimeout(r, 150));

describe('pg_notify at a change', () => {
  it('a change that is written wakes the listener once, with an empty payload, at commit', async () => {
    const l = await listen();
    try {
      const id = await seedIdentity(testDb);
      await seedBlock(testDb, id, 'suspended');
      await testDb.$transaction((t) => refreshIdentityState(t, id));
      await settle();
      expect(l.payloads).toEqual(['amalit_changes:']);
    } finally { await l.close(); }
  });

  it('nothing is sent while the transaction is open or when it rolls back', async () => {
    const l = await listen();
    try {
      const id = await seedIdentity(testDb);
      await seedBlock(testDb, id, 'suspended');
      await expect(testDb.$transaction(async (t) => { await refreshIdentityState(t, id); throw new Error('abort'); })).rejects.toThrow('abort');
      await settle();
      expect(l.payloads).toEqual([]);
    } finally { await l.close(); }
  });

  it('a refresh that writes no change sends nothing (a second suspension of a suspended id)', async () => {
    await seedServer(testDb, 'eu');
    const id = await seedIdentity(testDb);
    await seedBlock(testDb, id, 'suspended');
    await testDb.$transaction((t) => refreshIdentityState(t, id));
    const l = await listen();
    try {
      await testDb.$transaction((t) => refreshIdentityState(t, id));
      await settle();
      expect(l.payloads).toEqual([]);
    } finally { await l.close(); }
  });

  it('a lift that makes the id active again wakes it too', async () => {
    const id = await seedIdentity(testDb);
    await seedBlock(testDb, id, 'suspended');
    await testDb.$transaction((t) => refreshIdentityState(t, id));
    await testDb.operatorBlock.deleteMany({ where: { identityId: id } });
    const l = await listen();
    try {
      await testDb.$transaction((t) => refreshIdentityState(t, id));
      await settle();
      expect(l.payloads).toEqual(['amalit_changes:']);
    } finally { await l.close(); }
  });
});
