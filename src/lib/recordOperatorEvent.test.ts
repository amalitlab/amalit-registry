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

  // The U10 guard judges VALUES, not only labels (#29 SECURITY F1): an id-shaped string is an id wherever it sits but as the target of an
  // `identity` row, and a key is judged by its normal form (lower case, letters and digits only), so a spelling cannot slip past.
  const refused = async (event: OperatorEvent, label: string) => {
    await expect(testDb.$transaction((tx) => recordOperatorEvent(tx, event)), label).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  };

  it('an id as the VALUE of a free key is refused, beside a name target or on its own row kind', async () => {
    await refused({ ...base, targetKind: 'name', target: 'holger', detail: { note: ID } }, 'name target, free key');
    await refused({ ...base, targetKind: 'name', target: 'holger', detail: { note: ID.toUpperCase() } }, 'upper-case id');
    await refused({ ...base, targetKind: 'server', target: 'eu', detail: { ref: ID } }, 'server target, free key');
    await refused({ ...base, targetKind: 'suspension', target: '7', detail: { ref: ID } }, 'suspension row');
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('an id in `action`, or as the target of a row that is not an identity row, is refused', async () => {
    await refused({ actor: 'op', action: ID, targetKind: 'name', target: 'holger' }, 'id in action');
    await refused({ ...base, targetKind: 'server', target: ID }, 'id target on a server row');
    await refused({ ...base, targetKind: 'name', target: ID }, 'id target on a name row');
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('keys off the list are judged by their normal form', async () => {
    for (const key of ['identity-id', 'identity_digest', 'subject', 'Identity ID', 'userId', 'id ']) {
      await refused({ ...base, targetKind: 'name', target: 'holger', detail: { [key]: 'x' } }, `id key ${key}`);
    }
    for (const key of ['name ', 'Name', 'handle-name', 'handleText']) {
      await refused({ ...base, targetKind: 'identity', target: ID, detail: { [key]: 'x' } }, `name key ${key}`);
    }
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  // The 2nd review (#29 at 640c3bab, all four seats): an id is FOUND in a string, not only a string that is one.
  it('an id inside a longer string, padded, hyphenated or in a key, beside a name, is refused', async () => {
    const dashed = `${ID.slice(0, 8)}-${ID.slice(8, 12)}-${ID.slice(12, 16)}-${ID.slice(16, 20)}-${ID.slice(20)}`;
    const forms: Array<[string, Partial<OperatorEvent>]> = [
      ['trailing space', { detail: { note: `${ID} ` } }],
      ['trailing newline', { detail: { note: `${ID}\n` } }],
      ['in a sentence', { detail: { reason: `merged into ${ID}` } }],
      ['id=', { detail: { reason: `for id=${ID}` } }],
      ['hyphenated UUID', { detail: { note: dashed } }],
      ['split by a space', { detail: { note: `${ID.slice(0, 16)} ${ID.slice(16)}` } }],
      ['in action', { action: `ban ${ID}` }],
      ['as a detail key', { detail: { [ID]: true } }],
      ['as a key, embedded', { detail: { [`ref-${ID}`]: true } }],
      ['in actor', { actor: `op:${ID}` }],
      ['in a target of a name row', { target: `alice:${ID}` }],
      ['fullwidth hex', { detail: { note: ID.replace(/c/g, '\uff43') } }],
    ];
    for (const [label, over] of forms) await refused({ ...base, targetKind: 'name', target: 'holger', ...over } as OperatorEvent, label);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  // The 3rd review (#29 at e409bd5b, BLIND F1, QA F2): any separator splits an id, not only a space or a hyphen.
  it('an id split by any separator, a zero-width or a soft hyphen, beside a name, is refused', async () => {
    const groups = [ID.slice(0, 8), ID.slice(8, 16), ID.slice(16, 24), ID.slice(24)];
    for (const sep of ['_', '.', ':', '/', '|', ',', '\u200b', '\u200d', '\u00ad', '\u2060', '\t']) {
      await refused({ ...base, targetKind: 'name', target: 'holger', detail: { note: groups.join(sep) } }, `separator U+${sep.codePointAt(0)!.toString(16)}`);
    }
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('33 hex characters, or 31, are not an id; an identity row needs a target that IS an id', async () => {
    await testDb.$transaction(async (tx) => {
      await recordOperatorEvent(tx, { ...base, targetKind: 'server', target: 'eu', detail: { sha: 'c'.repeat(33), short: 'c'.repeat(31) } });
    });
    await refused({ ...base, targetKind: 'identity', target: `alice:${ID}` }, 'identity target that is not an id');
    await refused({ ...base, targetKind: 'identity', target: 'holger' }, 'identity target that is a name');
    expect(await testDb.operatorEvent.count()).toBe(1);
  });

  it('a fullwidth name key and a synonym are judged like their plain spelling', async () => {
    for (const key of ['\uff4e\uff41\uff4d\uff45', 'nick', 'alias', 'slug', 'title']) {
      await refused({ ...base, targetKind: 'identity', target: ID, detail: { [key]: 'x' } }, `name key ${key}`);
    }
    for (const key of ['account_id', 'principal', 'userId', 'owner']) {
      await refused({ ...base, targetKind: 'name', target: 'holger', detail: { [key]: 'x' } }, `identity key ${key}`);
    }
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('display_name is a schema fact, not an event key: it is judged as a name there', async () => {
    await refused({ ...base, targetKind: 'identity', target: ID, detail: { display_name: 'holger' } }, 'display_name');
  });

  it('a detail value that is not a primitive is refused', async () => {
    await refused({ ...base, targetKind: 'server', target: 'eu', detail: { meta: { name: 'holger' } } as never }, 'nested object');
    await refused({ ...base, targetKind: 'server', target: 'eu', detail: { list: ['x'] } as never }, 'array');
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('a row with a name only, or an id only, is written', async () => {
    await testDb.$transaction(async (tx) => {
      await recordOperatorEvent(tx, { ...base, targetKind: 'name', target: 'holger', detail: { old_name: 'h' } });
      await recordOperatorEvent(tx, { ...base, targetKind: 'identity', target: ID, detail: { sub: 'x', reason: 'abuse' } });
      await recordOperatorEvent(tx, { ...base, targetKind: 'suspension', target: '7' });
      await recordOperatorEvent(tx, { ...base, targetKind: 'server', target: 'eu', detail: { reason: 'rotate', n: 2 } });
    });
    expect(await testDb.operatorEvent.count()).toBe(4);
  });
});
