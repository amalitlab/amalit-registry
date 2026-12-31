/**
 * The vocabulary of operator events (#30 item 9): an event is not free text. An action is one of a fixed list, it fixes the
 * target kind, and each `detail` key it lists has one fixed type. A name has no shape and a re-encoded id is not an id to a
 * pattern, so neither can be kept out of free text by looking at it; the way to keep them out is that there is no free text.
 *
 * The types: a key id (`kid`, the RFC 7638 SHA-256 thumbprint, 43 base64url characters), a count, one of a few words, or a list
 * of setting names from a fixed set. Never a reason, a note, a name or an id.
 *
 * ONE style for an action: the name of the script that writes it, in kebab-case (`server-add`, `registry-key-rotate`). A slice that
 * adds a script adds its action here, in that style, with its details, and a test for each.
 */
import { SERVER_SETTING_KEYS } from './setServer.js';
import type { OperatorEvent } from './recordOperatorEvent.js';

export type DetailSpec =
  | { kind: 'kid'; nullable?: boolean }
  | { kind: 'count' }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'fields'; allowed: readonly string[] }
  /** A comma-separated list of server ids (R14b: the servers a close accepted without `linkedDone`). A server id is not a name. */
  | { kind: 'servers' };

export interface ActionSpec {
  targetKind: OperatorEvent['targetKind'];
  detail: Readonly<Record<string, DetailSpec>>;
}

const SERVER: ActionSpec = { targetKind: 'server', detail: {} };
const NAME: ActionSpec = { targetKind: 'name', detail: {} };

export const EVENT_VOCABULARY: Readonly<Record<string, ActionSpec>> = {
  'server-add': SERVER,
  'server-approve': SERVER,
  'server-suspend': SERVER,
  'server-unsuspend': SERVER,
  'server-revoke': SERVER,
  'server-set': { targetKind: 'server', detail: { fields: { kind: 'fields', allowed: SERVER_SETTING_KEYS } } },
  // R3b (amalit-registry#6): the details are the kid added and counts of the kids the operator named, never an id.
  'server-key-replace': {
    targetKind: 'server',
    detail: { added: { kind: 'kid' }, revoked: { kind: 'count' }, retired: { kind: 'count' }, kept: { kind: 'count' }, keptBefore: { kind: 'count' } }, // #43: `kept` counts the kids named in --keep; #74: `keptBefore` counts the retired keys kept by --keep-retired-before
  },
  'server-key-revoke': { targetKind: 'server_key', detail: {} },
  'suspension-lift': { targetKind: 'suspension', detail: {} },
  // R8a (amalit-registry#13): the target is the identity id (the one kind of row that may hold one); `kind` is the block's, never a reason.
  'identity-block': { targetKind: 'identity', detail: { kind: { kind: 'enum', values: ['suspended', 'deleted'] } } },
  'identity-unblock': { targetKind: 'identity', detail: {} },
  // R12a (amalit-registry#118): `name-restore` writes no name (the target is the word `active`, the detail counts the names restored and retired in the pass, one event for the whole pass);
  // `identity-restore` targets the id it put back, as `identity-block` does.
  'name-restore': { targetKind: 'names', detail: { restored: { kind: 'count' }, retired: { kind: 'count' } } },
  'identity-restore': { targetKind: 'identity', detail: {} },
  // R12b (amalit-registry#127): `feed-raise` records the feed number before and after the raise, two counts and no name or id (the target is the word `last-seq`).
  'feed-raise': { targetKind: 'feed', detail: { from: { kind: 'count' }, to: { kind: 'count' } } },
  'registry-key-add': { targetKind: 'registry_key', detail: { state: { kind: 'enum', values: ['current', 'verify_only'] } } },
  // R14a (amalit-registry#21): `reissue-open` targets the new key; `oldKey` is what the KMS said of the old one (never anything else of it).
  // `reissue-refused` counts, per server, a presenting call refused for a list over 100, an invalid name, a list after `done`, or the cap (Riana's P2-5): no name, no list. One row per server and code for the run, its `count` raised by each further refusal (the events table cannot be grown by repeating a call).
  'reissue-open': { targetKind: 'registry_key', detail: { oldKey: { kind: 'enum', values: ['disabled', 'pending-deletion'] } } },
  'reissue-refused': { targetKind: 'server', detail: { code: { kind: 'enum', values: ['BAD_REQUEST', 'REISSUE_NOTE_LIMIT'] }, count: { kind: 'count' } } },
  // R14b (amalit-registry#22): the target kind is `reissue` and no row holds a name. `reissue-judge` targets the word `run` with the two counts
  // of names; `reissue-issue` targets the server whose notes were settled, with the decision, how many notes it changed and whether it was
  // one name or all of the server's open `linked` notes; `reissue-close` targets `run` with the count of names left without a new receipt and
  // the count of servers accepted without `linkedDone`; `reissue-accept-incomplete` targets the word `linked-done` and lists those servers.
  'reissue-judge': { targetKind: 'reissue', detail: { clean: { kind: 'count' }, review: { kind: 'count' } } },
  'reissue-issue': {
    targetKind: 'reissue',
    detail: { decision: { kind: 'enum', values: ['issue', 'refuse', 'keep'] }, notes: { kind: 'count' }, scope: { kind: 'enum', values: ['one', 'all-linked'] } },
  },
  'reissue-close': { targetKind: 'reissue', detail: { withoutReceipt: { kind: 'count' }, incomplete: { kind: 'count' } } },
  'reissue-accept-incomplete': { targetKind: 'reissue', detail: { servers: { kind: 'servers' } } },
  // R15 (amalit-registry#23): the target is a server id (X for `rehome-open`, `rehome-close` and `--all-single`, B for one decision) and never a
  // name: a name from a settled note has no place in an event. `decision` is a fixed word; `count` counts notes.
  'rehome-open': { targetKind: 'rehome', detail: {} },
  'rehome-issue': { targetKind: 'rehome', detail: { decision: { kind: 'enum', values: ['approve', 'refuse', 'approve-single'] }, count: { kind: 'count' } } },
  'rehome-close': { targetKind: 'rehome', detail: { notes: { kind: 'count' } } },
  'registry-key-rotate': { targetKind: 'registry_key', detail: { retired: { kind: 'kid', nullable: true } } },
  // R5a (amalit-registry#8): the target is the reserved word, and there is no detail.
  // R8b (amalit-registry#14): the push job writes this one, not a script, so it is the exception to "the name of the script that writes it":
  // the registry itself (`actor: 'system'`) flags a server it could not reach for 24 hours. The target is the server; there is no detail.
  'push-failing': SERVER,
  'name-reserve': NAME,
  'name-unreserve': NAME,
  // R11 (amalit-registry#19): one event per import. The target is the state the names were loaded as (`retired` or `reserved`); the
  // details are counts, never a name and never a line number: a name has no shape the guard could see.
  'names-import': {
    targetKind: 'names',
    detail: { inserted: { kind: 'count' }, takenOver: { kind: 'count' }, present: { kind: 'count' }, invalid: { kind: 'count' }, conflicts: { kind: 'count' }, lines: { kind: 'count' } },
  },
};

const KID = /^[A-Za-z0-9_-]{43}$/;
const SERVER_ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;

/** Null when `value` is of the type `spec` fixes, else the code word `detail-value` (never the value itself). */
export function detailValueError(spec: DetailSpec, value: unknown): 'detail-value' | null {
  const ok = ((): boolean => {
    switch (spec.kind) {
      case 'kid':
        return value === null ? spec.nullable === true : typeof value === 'string' && KID.test(value);
      case 'count':
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      case 'enum':
        return typeof value === 'string' && spec.values.includes(value);
      case 'servers': {
        if (typeof value !== 'string' || value === '') return false;
        const ids = value.split(',');
        // A server id may be 32 characters of [a-z0-9]: one that is 32 hex has an identity id's shape and is refused here as well.
        return ids.every((id) => SERVER_ID.test(id) && !/^[0-9a-f]{32}$/.test(id)) && new Set(ids).size === ids.length;
      }
      case 'fields': {
        if (typeof value !== 'string') return false;
        const names = value.split(',');
        return names.every((n) => spec.allowed.includes(n)) && new Set(names).size === names.length;
      }
    }
  })();
  return ok ? null : 'detail-value';
}

/** Null when the event fits the vocabulary, else the code word of the first thing that does not: it never holds a refused value. */
export function eventShapeError(event: Pick<OperatorEvent, 'action' | 'targetKind' | 'detail'>): 'action' | 'target-kind' | 'detail-key' | 'detail-value' | null {
  if (!Object.hasOwn(EVENT_VOCABULARY, event.action)) return 'action';
  const spec = EVENT_VOCABULARY[event.action]!;
  if (spec.targetKind !== event.targetKind) return 'target-kind';
  const detail = event.detail ?? {};
  const keys = Object.keys(detail);
  if (keys.some((k) => !Object.hasOwn(spec.detail, k))) return 'detail-key';
  for (const k of keys) {
    const bad = detailValueError(spec.detail[k]!, (detail as Record<string, unknown>)[k]);
    if (bad !== null) return bad;
  }
  return null;
}
