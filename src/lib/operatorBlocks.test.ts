/** R8a (amalit-registry#13): the operator's blocks. `setOperatorBlock` and `clearOperatorBlock` change `operator_blocks` only. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { RegistryError } from './errors.js';
import { liftSuspension } from './liftSuspension.js';
import { OperatorError } from './operatorError.js';
import { clearOperatorBlock, setOperatorBlock } from './operatorBlocks.js';
import { revokeServer } from './revokeServer.js';
import { suspendIdentity } from './suspendIdentity.js';
import { resetDb, testDb } from '../test/db.js';
import { feed, seedIdentity, seedServer, stateOf } from '../test/serverFixtures.js';

beforeEach(async () => {
  await resetDb();
  for (const s of ['eu', 'us']) {
    await seedServer(testDb, s);
    await testDb.server.update({ where: { id: s }, data: { canSuspend: true } });
  }
});
afterAll(() => testDb.$disconnect());

const block = (identityId: string, kind: 'suspended' | 'deleted') => testDb.$transaction((tx) => setOperatorBlock(tx, { identityId, kind }));
const unblock = (identityId: string) => testDb.$transaction((tx) => clearOperatorBlock(tx, { identityId }));
const suspend = (identityId: string, serverId: string) => testDb.$transaction((tx) => suspendIdentity(tx, { identityId, serverId }));
const lift = (identityId: string, serverId: string) => testDb.$transaction((tx) => liftSuspension(tx, { identityId, serverId }));
const failure = async (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);

describe('operator blocks', () => {
  it('the operator blocks an id; a server suspends it and lifts. No lifted is written', async () => {
    const id = await seedIdentity(testDb);
    expect(await block(id, 'suspended')).toEqual({ state: 'suspended' });
    await suspend(id, 'eu');
    expect(await lift(id, 'eu')).toEqual({ state: 'suspended' });
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] });
    expect(await stateOf(id)).toBe('suspended');
  });

  it('a deleted id is still deleted after any lift and after the server is revoked', async () => {
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    expect(await block(id, 'deleted')).toEqual({ state: 'deleted' });
    expect(await lift(id, 'eu')).toEqual({ state: 'deleted' });
    await suspend(id, 'us');
    await testDb.$transaction((tx) => revokeServer(tx, 'us'));
    expect(await stateOf(id)).toBe('deleted');
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] }); // suspended to deleted writes no change
  });

  it('unblocking leaves an open server suspension in place: the id stays suspended and no lifted is written', async () => {
    const id = await seedIdentity(testDb);
    await block(id, 'suspended');
    await suspend(id, 'eu');
    expect(await unblock(id)).toEqual({ state: 'suspended' });
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] });
    expect(await testDb.identitySuspension.count({ where: { identityId: id, liftedAt: null } })).toBe(1);
  });

  it('unblocking the only block writes lifted', async () => {
    const id = await seedIdentity(testDb);
    await block(id, 'suspended');
    expect(await unblock(id)).toEqual({ state: 'active' });
    expect(await feed()).toEqual({ lastSeq: 2, changes: [{ seq: 1, change: 'suspended' }, { seq: 2, change: 'lifted' }] });
  });

  it('neither kind of block touches the other: a block does not touch suspension rows', async () => {
    const id = await seedIdentity(testDb);
    await suspend(id, 'eu');
    await block(id, 'suspended');
    await unblock(id);
    expect(await testDb.identitySuspension.count({ where: { identityId: id, liftedAt: null } })).toBe(1);
    expect(await stateOf(id)).toBe('suspended');
  });

  // The runbook says what the scripts do with an existing `deleted` block (Xan's condition 5).
  it('an existing deleted block: set as suspended turns it into suspended; unblock makes the id active and writes lifted', async () => {
    const id = await seedIdentity(testDb);
    await block(id, 'deleted');
    expect(await block(id, 'suspended')).toEqual({ state: 'suspended' });
    expect((await testDb.operatorBlock.findUniqueOrThrow({ where: { identityId: id } })).kind).toBe('suspended');
    await block(id, 'deleted');
    expect(await unblock(id)).toEqual({ state: 'active' });
    expect((await feed()).changes.map((c) => c.change)).toEqual(['suspended', 'lifted']);
  });

  it('setting a block twice is fine and writes no second change', async () => {
    const id = await seedIdentity(testDb);
    await block(id, 'suspended');
    await block(id, 'suspended');
    expect((await feed()).lastSeq).toBe(1);
  });

  it('an unknown id: setOperatorBlock is IDENTITY_UNKNOWN with no foreign-key error; clear is block-not-found', async () => {
    const unknown = '0123456789abcdef0123456789abcdef';
    const set = await failure(block(unknown, 'suspended'));
    expect(set).toBeInstanceOf(RegistryError);
    expect((set as RegistryError).code).toBe('IDENTITY_UNKNOWN');
    const clear = await failure(unblock(unknown));
    expect(clear).toBeInstanceOf(OperatorError);
    expect((clear as OperatorError).reason).toBe('block-not-found');
    expect(await testDb.operatorBlock.count()).toBe(0);
  });

  it('clearing an id that has no block is block-not-found', async () => {
    const id = await seedIdentity(testDb);
    const err = await failure(unblock(id));
    expect((err as OperatorError).reason).toBe('block-not-found');
  });
});
