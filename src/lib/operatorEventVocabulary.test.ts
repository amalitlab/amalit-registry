import { describe, expect, it } from 'vitest';
import { detailValueError, EVENT_VOCABULARY, eventShapeError, type DetailSpec } from './operatorEventVocabulary.js';

const ID = '0123456789abcdef0123456789abcdef';
const KID = 'NzbLsXh8uDCcd-6MNwXF4W_7noWpkC5uhUXmDp3f1Kk';

// #30 item 9: an event is not free text. The action is one of a fixed list, it fixes the target kind, and each `detail` key has one
// fixed type (a key id, a count, one of a few words, or a list of setting names). A name has no shape, so a name or an id cannot be
// kept out of free text by looking at it: there is no free text.
describe('the vocabulary of operator events', () => {
  it('holds exactly the actions the scripts write, in ONE style: the action is the script name', () => {
    expect(Object.keys(EVENT_VOCABULARY).sort()).toEqual([
      'feed-raise',
      'identity-block',
      'identity-restore',
      'identity-unblock',
      'name-reserve',
      'name-restore',
      'name-unreserve',
      'names-import',
      'push-failing',
      'registry-key-add',
      'registry-key-rotate',
      'rehome-close',
      'rehome-issue',
      'rehome-open',
      'reissue-accept-incomplete',
      'reissue-close',
      'reissue-issue',
      'reissue-judge',
      'reissue-open',
      'reissue-refused',
      'server-add',
      'server-approve',
      'server-key-replace',
      'server-key-revoke',
      'server-revoke',
      'server-set',
      'server-suspend',
      'server-unsuspend',
      'suspension-lift',
    ]);
    for (const action of Object.keys(EVENT_VOCABULARY)) expect(action, action).toMatch(/^[a-z]+(-[a-z]+)+$/);
  });

  it('each action fixes its target kind', () => {
    for (const [action, kind] of Object.entries({
      'server-add': 'server', 'server-approve': 'server', 'server-suspend': 'server', 'server-unsuspend': 'server', 'server-revoke': 'server', 'server-set': 'server',
      'registry-key-add': 'registry_key', 'registry-key-rotate': 'registry_key',
      'server-key-replace': 'server', 'server-key-revoke': 'server_key', 'suspension-lift': 'suspension',
      'name-reserve': 'name', 'name-unreserve': 'name', 'names-import': 'names',
    })) {
      expect(EVENT_VOCABULARY[action]!.targetKind, action).toBe(kind);
      expect(eventShapeError({ action, targetKind: kind as never })).toBeNull();
      for (const wrong of ['name', 'identity', 'suspension', 'run', kind === 'server' ? 'registry_key' : 'server'].filter((k) => k !== kind)) {
        expect(eventShapeError({ action, targetKind: wrong as never }), `${action} on ${wrong}`).toBe('target-kind');
      }
    }
  });

  it('accepts the R14b actions (amalit-registry#22) with the details they write, on the target kind `reissue` only, and refuses a name in any of them', () => {
    expect(eventShapeError({ action: 'reissue-judge', targetKind: 'reissue', detail: { clean: 3, review: 1 } })).toBeNull();
    expect(eventShapeError({ action: 'reissue-issue', targetKind: 'reissue', detail: { decision: 'issue', notes: 1, scope: 'one' } })).toBeNull();
    expect(eventShapeError({ action: 'reissue-issue', targetKind: 'reissue', detail: { decision: 'keep', notes: 100, scope: 'all-linked' } })).toBeNull();
    expect(eventShapeError({ action: 'reissue-close', targetKind: 'reissue', detail: { withoutReceipt: 0, incomplete: 2 } })).toBeNull();
    expect(eventShapeError({ action: 'reissue-accept-incomplete', targetKind: 'reissue', detail: { servers: 'b,eu-1' } })).toBeNull();
    for (const action of ['reissue-judge', 'reissue-issue', 'reissue-close', 'reissue-accept-incomplete']) {
      for (const wrong of ['name', 'server', 'run', 'registry_key']) expect(eventShapeError({ action, targetKind: wrong as never }), `${action} on ${wrong}`).toBe('target-kind');
      expect(eventShapeError({ action, targetKind: 'reissue', detail: { name: 'alice' } }), action).toBe('detail-key');
    }
    for (const decision of ['maybe', 'Issue', '', 'alice']) {
      expect(eventShapeError({ action: 'reissue-issue', targetKind: 'reissue', detail: { decision } }), decision).toBe('detail-value');
    }
    for (const servers of ['', 'b,b', 'b,,c', 'Alice Smith', ID, 'b, c', 1]) {
      expect(eventShapeError({ action: 'reissue-accept-incomplete', targetKind: 'reissue', detail: { servers: servers as never } }), String(servers)).toBe('detail-value');
    }
  });

  it('refuses an action that is not in the list, including free text and the old spelling', () => {
    for (const action of ['x', '', 'ban holger', `ban ${ID}`, ID, 'server_add', 'registry_key.add', 'registry_key.rotate', 'Server-Add', 'server-add ', 'server-key-replace ']) {
      expect(eventShapeError({ action, targetKind: 'server' }), JSON.stringify(action)).toBe('action');
    }
  });

  it('accepts the details the scripts write today', () => {
    expect(eventShapeError({ action: 'server-set', targetKind: 'server', detail: { fields: 'listed,region' } })).toBeNull();
    expect(eventShapeError({ action: 'server-set', targetKind: 'server', detail: { fields: 'claimLimitPerDay' } })).toBeNull();
    expect(eventShapeError({ action: 'registry-key-add', targetKind: 'registry_key', detail: { state: 'current' } })).toBeNull();
    expect(eventShapeError({ action: 'registry-key-add', targetKind: 'registry_key', detail: { state: 'verify_only' } })).toBeNull();
    expect(eventShapeError({ action: 'registry-key-rotate', targetKind: 'registry_key', detail: { retired: KID } })).toBeNull();
    expect(eventShapeError({ action: 'registry-key-rotate', targetKind: 'registry_key', detail: { retired: null } })).toBeNull();
    expect(eventShapeError({ action: 'server-add', targetKind: 'server' })).toBeNull();
    expect(eventShapeError({ action: 'server-add', targetKind: 'server', detail: {} })).toBeNull();
  });

  it('accepts the R3b actions with the details they write', () => {
    expect(eventShapeError({ action: 'server-key-replace', targetKind: 'server', target: 'eu', detail: { added: KID, revoked: 0, retired: 2, kept: 1 } } as never)).toBeNull();
    expect(eventShapeError({ action: 'server-key-replace', targetKind: 'server', target: 'eu', detail: { added: KID, revoked: 0, retired: 0, kept: 1, keptBefore: 3 } } as never)).toBeNull();
    expect(eventShapeError({ action: 'server-key-revoke', targetKind: 'server_key' })).toBeNull();
    expect(eventShapeError({ action: 'suspension-lift', targetKind: 'suspension' })).toBeNull();
    for (const detail of [{ added: ID, revoked: 0, retired: 0 }, { added: KID, revoked: -1, retired: 0 }, { added: KID, revoked: '1', retired: 0 }, { added: KID, kept: -1 }, { added: KID, kept: '1' }, { added: KID, keptBefore: -1 }, { added: KID, keptBefore: '1' }, { added: KID, reason: 'x' }]) {
      expect(eventShapeError({ action: 'server-key-replace', targetKind: 'server', detail: detail as never }), JSON.stringify(detail)).not.toBeNull();
    }
    expect(eventShapeError({ action: 'suspension-lift', targetKind: 'suspension', detail: { identity: ID } })).toBe('detail-key');
    // The replace event always carries the kid it added (#45 delta review): a null `added` is refused, unlike `retired` of a rotation.
    expect(eventShapeError({ action: 'server-key-replace', targetKind: 'server', detail: { added: null, revoked: 0, retired: 0 } as never })).toBe('detail-value');
  });

  it('refuses a detail key the action does not list, and any detail on an action that lists none', () => {
    for (const detail of [{ reason: 'ban holger' }, { note: 'x' }, { name: 'holger' }, { id: ID }, { [ID]: 1 }]) {
      for (const [action, targetKind] of [['server-add', 'server'], ['server-set', 'server'], ['registry-key-add', 'registry_key']] as const) {
        expect(eventShapeError({ action, targetKind, detail: detail as never }), `${action} ${JSON.stringify(detail)}`).toBe('detail-key');
      }
    }
    expect(eventShapeError({ action: 'registry-key-add', targetKind: 'registry_key', detail: { retired: KID } })).toBe('detail-key');
  });

  it('refuses free text where a typed value belongs: a reason, a name, an id, a re-encoded id', () => {
    const b64 = Buffer.from(ID, 'hex').toString('base64');
    for (const value of ['ban holger', 'holger', ID, b64, Buffer.from(ID, 'hex').toString('base64url'), 'x'.repeat(43), 'a b', '']) {
      expect(eventShapeError({ action: 'registry-key-add', targetKind: 'registry_key', detail: { state: value } }), `state ${value}`).toBe('detail-value');
    }
    for (const value of ['ban holger', ID, b64, '', 'short']) {
      expect(eventShapeError({ action: 'registry-key-rotate', targetKind: 'registry_key', detail: { retired: value } }), `retired ${value}`).toBe('detail-value');
    }
    for (const value of ['ban holger', ID, '', 'listed,unknown', 'listed,,region', 'listed,listed', ' listed', 'listed ', 'Listed', 'name', 'handle_prefix']) {
      expect(eventShapeError({ action: 'server-set', targetKind: 'server', detail: { fields: value } }), `fields ${value}`).toBe('detail-value');
    }
  });

  it('refuses a value of the wrong JavaScript type, and a value that is not a primitive', () => {
    for (const value of [1, true, {}, [], undefined]) {
      expect(eventShapeError({ action: 'registry-key-add', targetKind: 'registry_key', detail: { state: value as never } }), String(value)).toBe('detail-value');
      expect(eventShapeError({ action: 'server-set', targetKind: 'server', detail: { fields: value as never } }), String(value)).toBe('detail-value');
    }
    for (const value of [1, true, ['x'], {}]) {
      expect(eventShapeError({ action: 'registry-key-rotate', targetKind: 'registry_key', detail: { retired: value as never } }), JSON.stringify(value)).toBe('detail-value');
    }
  });

  it('a refusal is a code word: it never holds the value that was refused', () => {
    for (const bad of [ID, 'ban holger']) {
      const reason = eventShapeError({ action: bad, targetKind: 'server', detail: { note: bad } as never });
      expect(reason).toBe('action');
      const detail = eventShapeError({ action: 'server-set', targetKind: 'server', detail: { fields: bad } });
      expect(detail).toBe('detail-value');
      expect(`${reason}${detail}`).not.toContain(bad);
    }
  });
});

// The kinds a detail value can have. Two of them (`kid` and `count`) are used by the first actions of the next slices (R3b writes
// `{ added: kid, revoked: count, retired: count }`); they are pinned here so that slice adds an action, not a new kind of value.
describe('the types of a detail value', () => {
  const ok = (spec: DetailSpec, value: unknown): boolean => detailValueError(spec, value) === null;

  it('kid: exactly 43 base64url characters (a SHA-256 thumbprint), and null only where the action allows it', () => {
    expect(ok({ kind: 'kid' }, KID)).toBe(true);
    expect(ok({ kind: 'kid' }, null)).toBe(false);
    expect(ok({ kind: 'kid', nullable: true }, null)).toBe(true);
    for (const bad of [KID.slice(1), `${KID}A`, KID.replace('-', '+'), KID.replace('_', '/'), `${KID.slice(0, 42)}=`, ID, 'holger', '', 5]) {
      expect(ok({ kind: 'kid', nullable: true }, bad), String(bad)).toBe(false);
    }
  });

  it('count: a whole number from 0 up to what a counter can hold', () => {
    for (const good of [0, 1, 7, 1_000_000, Number.MAX_SAFE_INTEGER]) expect(ok({ kind: 'count' }, good), String(good)).toBe(true);
    for (const bad of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', '', null, true, undefined]) {
      expect(ok({ kind: 'count' }, bad), String(bad)).toBe(false);
    }
  });

  it('enum: one of the listed words, exactly', () => {
    const spec: DetailSpec = { kind: 'enum', values: ['a', 'b'] };
    expect(ok(spec, 'a')).toBe(true);
    for (const bad of ['c', 'A', 'a ', 'ab', '', 1, null]) expect(ok(spec, bad), String(bad)).toBe(false);
  });

  it('fields: a comma list of listed names, each at most once, none empty', () => {
    const spec: DetailSpec = { kind: 'fields', allowed: ['x', 'y'] };
    expect(ok(spec, 'x')).toBe(true);
    expect(ok(spec, 'y,x')).toBe(true);
    for (const bad of ['', ',', 'x,', 'x,,y', 'x,x', 'z', 'x, y', 'X', 1, null]) expect(ok(spec, bad), String(bad)).toBe(false);
  });
  // R5a (amalit-registry#8): the target is the reserved word; there is no detail.
  it.each(['name-reserve', 'name-unreserve'])('%s: target kind name, no detail key, no other target kind', (action) => {
    expect(EVENT_VOCABULARY[action]).toEqual({ targetKind: 'name', detail: {} });
    expect(eventShapeError({ action, targetKind: 'name' })).toBeNull();
    expect(eventShapeError({ action, targetKind: 'name', detail: {} })).toBeNull();
    expect(eventShapeError({ action, targetKind: 'server' })).toBe('target-kind');
    expect(eventShapeError({ action, targetKind: 'name', detail: { why: 'x' } })).toBe('detail-key');
  });

  // R11 (amalit-registry#19): one event per import; the target is the state asked for; the details are counts, never a name or a line.
  it('names-import: target kind names, six count details, no other detail key, no other target kind', () => {
    expect(EVENT_VOCABULARY['names-import']).toEqual({
      targetKind: 'names',
      detail: { inserted: { kind: 'count' }, takenOver: { kind: 'count' }, present: { kind: 'count' }, invalid: { kind: 'count' }, conflicts: { kind: 'count' }, lines: { kind: 'count' } },
    });
    const detail = { inserted: 9, takenOver: 1, present: 2, invalid: 3, conflicts: 4, lines: 20 };
    expect(eventShapeError({ action: 'names-import', targetKind: 'names', detail })).toBeNull();
    expect(eventShapeError({ action: 'names-import', targetKind: 'name', detail })).toBe('target-kind');
    expect(eventShapeError({ action: 'names-import', targetKind: 'names', detail: { ...detail, skipped: 1 } })).toBe('detail-key');
    expect(eventShapeError({ action: 'names-import', targetKind: 'names', detail: { ...detail, invalid: 'Bad Name' } })).toBe('detail-value');
    expect(eventShapeError({ action: 'names-import', targetKind: 'names', detail: { ...detail, lines: -1 } })).toBe('detail-value');
  });
});
