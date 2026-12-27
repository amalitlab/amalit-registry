import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { recordOperatorEvent, type OperatorEvent } from './recordOperatorEvent.js';
import { RegistryError } from './errors.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const ID = 'c'.repeat(32);
const base = { actor: 'op', action: 'x' } as const;

describe('recordOperatorEvent', () => {
  it("an event row is written in the caller's transaction and rolled back with it", async () => {
    const stop = new Error('stop');
    await expect(
      testDb.$transaction(async (tx) => {
        await recordOperatorEvent(tx, { ...base, targetKind: 'server', target: 'eu' });
        expect(await tx.operatorEvent.count()).toBe(1);
        throw stop;
      }),
    ).rejects.toBe(stop);
    expect(await testDb.operatorEvent.count()).toBe(0);
    await testDb.$transaction((tx) => recordOperatorEvent(tx, { ...base, targetKind: 'server', target: 'eu', detail: { n: 1, ok: true } }));
    const [row] = await testDb.operatorEvent.findMany();
    expect(row).toMatchObject({ actor: 'op', action: 'x', targetKind: 'server', target: 'eu', detail: { n: 1, ok: true } });
  });

  it('a detail with a name and an id is refused', async () => {
    const details: Record<string, string>[] = [{ name: 'holger', id: ID }, { name: 'holger', identityId: ID }, { handle: 'h', identity_id: ID }];
    for (const detail of details) {
      await expect(testDb.$transaction((tx) => recordOperatorEvent(tx, { ...base, targetKind: 'server', target: 'eu', detail }))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  // The gate's point 1: the WHOLE row is judged. targetKind 'name' means target is a name, 'identity' means an id.
  it('a name in target with an id in detail is refused', async () => {
    for (const key of ['identity_id', 'identityId', 'id', 'sub', 'idDigest', 'id_digest', 'identity']) {
      const event: OperatorEvent = { ...base, targetKind: 'name', target: 'holger', detail: { [key]: ID } };
      await expect(testDb.$transaction((tx) => recordOperatorEvent(tx, event)), key).rejects.toBeInstanceOf(RegistryError);
    }
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('an id in target with a name in detail is refused', async () => {
    for (const key of ['name', 'handle', 'handle_name', 'handleName', 'old_name', 'oldName', 'new_name', 'newName']) {
      const event: OperatorEvent = { ...base, targetKind: 'identity', target: ID, detail: { [key]: 'holger' } };
      await expect(testDb.$transaction((tx) => recordOperatorEvent(tx, event)), key).rejects.toBeInstanceOf(RegistryError);
    }
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('a row with a name only, or an id only, is written', async () => {
    await testDb.$transaction(async (tx) => {
      await recordOperatorEvent(tx, { ...base, targetKind: 'name', target: 'holger', detail: { old_name: 'h' } });
      await recordOperatorEvent(tx, { ...base, targetKind: 'identity', target: ID, detail: { sub: 'x', reason: 'abuse' } });
      await recordOperatorEvent(tx, { ...base, targetKind: 'suspension', target: '7' });
    });
    expect(await testDb.operatorEvent.count()).toBe(3);
  });
});
