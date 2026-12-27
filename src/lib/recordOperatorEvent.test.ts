import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { holdsNameAndId, recordOperatorEvent, type OperatorEvent } from './recordOperatorEvent.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const ID = 'c'.repeat(32);
const KID = 'NzbLsXh8uDCcd-6MNwXF4W_7noWpkC5uhUXmDp3f1Kk';
/** Any action: the judgement of a row (U10) does not depend on the vocabulary, which is checked first and on its own. */
const base = { actor: 'op', action: 'x' } as const;
const serverSet: OperatorEvent = { actor: 'op', action: 'server-set', targetKind: 'server', target: 'eu', detail: { fields: 'listed,region' } };

const written = async (event: OperatorEvent): Promise<void> => {
  await testDb.$transaction((tx) => recordOperatorEvent(tx, event));
};
const refused = async (event: OperatorEvent, label: string): Promise<void> => {
  await expect(written(event), label).rejects.toMatchObject({ code: 'BAD_REQUEST' });
};

describe('recordOperatorEvent', () => {
  it("an event row is written in the caller's transaction and rolled back with it", async () => {
    const stop = new Error('stop');
    await expect(
      testDb.$transaction(async (tx) => {
        await recordOperatorEvent(tx, serverSet);
        expect(await tx.operatorEvent.count()).toBe(1);
        throw stop;
      }),
    ).rejects.toBe(stop);
    expect(await testDb.operatorEvent.count()).toBe(0);
    await written(serverSet);
    const [row] = await testDb.operatorEvent.findMany();
    expect(row).toMatchObject({ actor: 'op', action: 'server-set', targetKind: 'server', target: 'eu', detail: { fields: 'listed,region' } });
  });

  it('writes every event the scripts write', async () => {
    const events: OperatorEvent[] = [
      { actor: 'op', action: 'server-add', targetKind: 'server', target: 'eu' },
      { actor: 'op', action: 'server-approve', targetKind: 'server', target: 'eu' },
      { actor: 'op', action: 'server-suspend', targetKind: 'server', target: 'eu' },
      { actor: 'op', action: 'server-unsuspend', targetKind: 'server', target: 'eu' },
      { actor: 'op', action: 'server-revoke', targetKind: 'server', target: 'eu' },
      serverSet,
      { actor: 'op', action: 'registry-key-add', targetKind: 'registry_key', target: KID, detail: { state: 'current' } },
      { actor: 'op', action: 'registry-key-rotate', targetKind: 'registry_key', target: KID, detail: { retired: null } },
    ];
    await testDb.$transaction(async (tx) => {
      for (const e of events) await recordOperatorEvent(tx, e);
    });
    expect(await testDb.operatorEvent.count()).toBe(events.length);
  });
});

// #30 item 9: the vocabulary is checked FIRST, before the row is judged and before anything is written.
describe('recordOperatorEvent: the vocabulary', () => {
  it('an action that is not in the list is refused, and nothing is written', async () => {
    await refused({ ...base, targetKind: 'server', target: 'eu' }, 'action x');
    await refused({ actor: 'op', action: 'ban holger', targetKind: 'server', target: 'eu' }, 'free-text action');
    await refused({ actor: 'op', action: 'registry_key.add', targetKind: 'registry_key', target: KID, detail: { state: 'current' } }, 'the old spelling');
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('a target kind the action does not fix, a detail key it does not list, and free text where a typed value belongs are refused', async () => {
    await refused({ ...serverSet, targetKind: 'name' }, 'wrong kind');
    await refused({ ...serverSet, detail: { fields: 'listed', reason: 'ban holger' } }, 'extra key');
    await refused({ ...serverSet, detail: { fields: 'ban holger' } }, 'free text');
    await refused({ actor: 'op', action: 'registry-key-rotate', targetKind: 'registry_key', target: KID, detail: { retired: Buffer.from(ID, 'hex').toString('base64') } }, 're-encoded id');
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  // The vocabulary does not judge the actor or the target, so the value guard still does, on a row the vocabulary admits.
  it('an id in the actor or in the target of a server row is still refused (the value guard runs after the vocabulary)', async () => {
    await refused({ ...serverSet, actor: `op:${ID}` }, 'id in actor');
    await refused({ ...serverSet, actor: `dead-${[ID.slice(0, 8), ID.slice(8, 12), ID.slice(12, 16), ID.slice(16, 20), ID.slice(20)].join('-')}` }, 'split id beside a hex word in actor');
    await refused({ ...serverSet, target: ID }, 'id as a server target');
    expect(await testDb.operatorEvent.count()).toBe(0);
  });
});

// #30 item 4: "a transaction client only" is a type and a check, not a comment. A full PrismaClient is not a transaction.
describe('recordOperatorEvent: a transaction client only', () => {
  it('a PrismaClient is a type error', () => {
    // @ts-expect-error a PrismaClient has `$transaction`; the parameter is the client of a transaction, which has not
    const call = (): Promise<void> => recordOperatorEvent(testDb, serverSet);
    expect(call).toBeTypeOf('function');
  });

  it('a PrismaClient passed anyway (a cast, a script) is refused before anything is written', async () => {
    await expect(recordOperatorEvent(testDb as never, serverSet)).rejects.toThrow(/transaction/i);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('the client of a transaction is accepted', async () => {
    await testDb.$transaction(async (tx) => {
      await recordOperatorEvent(tx, serverSet);
    });
    expect(await testDb.operatorEvent.count()).toBe(1);
  });
});

// U10, judged on the WHOLE row by `holdsNameAndId`. These rows are not all writable (the vocabulary has no action for a name or an
// identity target yet; R14a and R15 add them), so the judgement is tested on its own: it must hold for the row they will write.
describe('holdsNameAndId (U10)', () => {
  const holds = (event: OperatorEvent): boolean => holdsNameAndId(event);

  it('a detail with a name and an id is refused', () => {
    for (const detail of [{ name: 'holger', id: ID }, { name: 'holger', identityId: ID }, { handle: 'h', identity_id: ID }] as Array<Record<string, string>>) {
      expect(holds({ ...base, targetKind: 'server', target: 'eu', detail }), JSON.stringify(detail)).toBe(true);
    }
  });

  // The gate's point 1: the WHOLE row is judged. targetKind 'name' means target is a name, 'identity' means an id.
  it('a name in target with an id in detail is refused', () => {
    for (const key of ['identity_id', 'identityId', 'id', 'sub', 'idDigest', 'id_digest', 'identity']) {
      expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { [key]: ID } }), key).toBe(true);
    }
  });

  it('an id in target with a name in detail is refused', () => {
    for (const key of ['name', 'handle', 'handle_name', 'handleName', 'old_name', 'oldName', 'new_name', 'newName']) {
      expect(holds({ ...base, targetKind: 'identity', target: ID, detail: { [key]: 'holger' } }), key).toBe(true);
    }
  });

  // The guard judges VALUES, not only labels (#29 SECURITY F1): an id-shaped string is an id wherever it sits but as the target of an
  // `identity` row, and a key is judged by its normal form (lower case, letters and digits only), so a spelling cannot slip past.
  it('an id as the VALUE of a free key is refused, beside a name target or on its own row kind', () => {
    expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { note: ID } })).toBe(true);
    expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { note: ID.toUpperCase() } })).toBe(true);
    expect(holds({ ...base, targetKind: 'server', target: 'eu', detail: { ref: ID } })).toBe(true);
    expect(holds({ ...base, targetKind: 'suspension', target: '7', detail: { ref: ID } })).toBe(true);
  });

  it('an id in `action`, or as the target of a row that is not an identity row, is refused', () => {
    expect(holds({ actor: 'op', action: ID, targetKind: 'name', target: 'holger' })).toBe(true);
    expect(holds({ ...base, targetKind: 'server', target: ID })).toBe(true);
    expect(holds({ ...base, targetKind: 'name', target: ID })).toBe(true);
  });

  it('keys off the list are judged by their normal form', () => {
    for (const key of ['identity-id', 'identity_digest', 'subject', 'Identity ID', 'userId', 'id ']) {
      expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { [key]: 'x' } }), `id key ${key}`).toBe(true);
    }
    for (const key of ['name ', 'Name', 'handle-name', 'handleText']) {
      expect(holds({ ...base, targetKind: 'identity', target: ID, detail: { [key]: 'x' } }), `name key ${key}`).toBe(true);
    }
  });

  // The 2nd review (#29 at 640c3bab, all four seats): an id is FOUND in a string, not only a string that is one.
  it('an id inside a longer string, padded, hyphenated or in a key, beside a name, is refused', () => {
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
      ['a word beside a hyphen-split id (#30 item 12)', { detail: { note: `add ${dashed}` } }],
      ['a word after it', { detail: { note: `${dashed} by` } }],
      ['in actor, beside a hex word', { actor: `dead-${dashed}` }],
    ];
    for (const [label, over] of forms) expect(holds({ ...base, targetKind: 'name', target: 'holger', ...over } as OperatorEvent), label).toBe(true);
  });

  // The 3rd review (#29 at e409bd5b, BLIND F1, QA F2): any separator splits an id, not only a space or a hyphen.
  it('an id split by any separator, a zero-width or a soft hyphen, beside a name, is refused', () => {
    const groups = [ID.slice(0, 8), ID.slice(8, 16), ID.slice(16, 24), ID.slice(24)];
    for (const sep of ['_', '.', ':', '/', '|', ',', '\u200b', '\u200d', '\u00ad', '\u2060', '\t']) {
      expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { note: groups.join(sep) } }), `separator U+${sep.codePointAt(0)!.toString(16)}`).toBe(true);
    }
  });

  it('33 hex characters, or 31, are not an id; an identity row needs a target that IS an id', () => {
    expect(holds({ ...base, targetKind: 'server', target: 'eu', detail: { sha: 'c'.repeat(33), short: 'c'.repeat(31) } })).toBe(false);
    expect(holds({ ...base, targetKind: 'identity', target: `alice:${ID}` })).toBe(true);
    expect(holds({ ...base, targetKind: 'identity', target: 'holger' })).toBe(true);
  });

  it('a fullwidth name key and a synonym are judged like their plain spelling', () => {
    for (const key of ['\uff4e\uff41\uff4d\uff45', 'nick', 'alias', 'slug', 'title']) {
      expect(holds({ ...base, targetKind: 'identity', target: ID, detail: { [key]: 'x' } }), `name key ${key}`).toBe(true);
    }
    for (const key of ['account_id', 'principal', 'userId', 'owner']) {
      expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { [key]: 'x' } }), `identity key ${key}`).toBe(true);
    }
  });

  it('display_name is a schema fact, not an event key: it is judged as a name there', () => {
    expect(holds({ ...base, targetKind: 'identity', target: ID, detail: { display_name: 'holger' } })).toBe(true);
  });

  it('a detail value that is not a primitive is refused', () => {
    expect(holds({ ...base, targetKind: 'server', target: 'eu', detail: { meta: { name: 'holger' } } as never })).toBe(true);
    expect(holds({ ...base, targetKind: 'server', target: 'eu', detail: { list: ['x'] } as never })).toBe(true);
  });

  it('a row with a name only, or an id only, is not refused', () => {
    expect(holds({ ...base, targetKind: 'name', target: 'holger', detail: { old_name: 'h' } })).toBe(false);
    expect(holds({ ...base, targetKind: 'identity', target: ID, detail: { sub: 'x', reason: 'abuse' } })).toBe(false);
    expect(holds({ ...base, targetKind: 'suspension', target: '7' })).toBe(false);
    expect(holds({ ...base, targetKind: 'server', target: 'eu', detail: { reason: 'rotate', n: 2 } })).toBe(false);
  });
});
