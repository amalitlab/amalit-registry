/** R8b (amalit-registry#14), Victor's delta 1 (D-2026-12-25-010): a newly approved server starts at the end of the feed. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { seedIdentity, seedServer } from '../test/serverFixtures.js';
import { approveServer } from './approveServer.js';
import { liftServerSuspension } from './liftServerSuspension.js';
import { suspendServer } from './suspendServer.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const acked = async (id: string) => Number((await testDb.server.findUniqueOrThrow({ where: { id } })).pushAckedSeq);
async function feedOf(n: number): Promise<void> {
  const id = await seedIdentity(testDb);
  await testDb.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) SELECT g, ${id}, 'suspended'::identity_change_kind FROM generate_series(1, ${n}::int) g`;
  await testDb.$executeRaw`UPDATE feed_state SET last_seq = ${n}::bigint WHERE id = 1`;
}

describe('approveServer sets push_acked_seq to last_seq', () => {
  it('5 changes, approve a server: its position is 5, not 0', async () => {
    await feedOf(5);
    await seedServer(testDb, 'a', 'pending');
    expect(await acked('a')).toBe(0);
    await testDb.$transaction((t) => approveServer(t, 'a'));
    expect(await acked('a')).toBe(5);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('joined');
  });

  it('on an empty feed it stays 0', async () => {
    await seedServer(testDb, 'a', 'pending');
    await testDb.$transaction((t) => approveServer(t, 'a'));
    expect(await acked('a')).toBe(0);
  });

  it('is in the approval\'s own transaction: a refused approval changes nothing', async () => {
    await feedOf(5);
    await seedServer(testDb, 'a', 'joined');
    await expect(testDb.$transaction((t) => approveServer(t, 'a'))).rejects.toMatchObject({ reason: 'server-not-pending' });
    expect(await acked('a')).toBe(0);
  });

  it('a server without push_url is refused and keeps its position', async () => {
    await feedOf(5);
    await seedServer(testDb, 'a', 'pending', { pushUrl: null });
    await expect(testDb.$transaction((t) => approveServer(t, 'a'))).rejects.toMatchObject({ reason: 'push-url-missing' });
    expect(await acked('a')).toBe(0);
  });

  it('a server lifted from a suspension keeps its old position', async () => {
    await feedOf(5);
    await seedServer(testDb, 'a', 'joined');
    await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 2 WHERE id = 'a'`;
    await testDb.$transaction((t) => suspendServer(t, 'a'));
    await testDb.$transaction((t) => liftServerSuspension(t, 'a'));
    expect(await acked('a')).toBe(2);
  });

  it('a change that commits after the approval is after the start position', async () => {
    await feedOf(5);
    await seedServer(testDb, 'a', 'pending');
    await testDb.$transaction((t) => approveServer(t, 'a'));
    await testDb.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) SELECT 6, id, 'lifted'::identity_change_kind FROM identities LIMIT 1`;
    await testDb.$executeRaw`UPDATE feed_state SET last_seq = 6 WHERE id = 1`;
    expect(await acked('a')).toBe(5);
  });
});
