/**
 * Writes one `operator_events` row, always inside the transaction of the change it records. It takes the client of a
 * transaction only, and says so in the type (a full `PrismaClient` is a type error) and at run time (a client that has
 * `$transaction` is refused before anything is written): an event written outside the change's own transaction would outlive a
 * rollback, or be lost with a commit (#30 item 4).
 *
 * Two checks, in this order, each refusing with `BAD_REQUEST` before anything is written:
 *  1. the VOCABULARY (operatorEventVocabulary.ts, #30 item 9): the action is one of a fixed list and fixes the target kind, and
 *     each `detail` key is one that action lists, with a value of that key's fixed type. There is no free text in an event, so
 *     a name, a reason or an id has no place to hide. This is the check that closes the gap no pattern can;
 *  2. U10: no row holds both a name and an id. The WHOLE row is judged, by values and by labels (see {@link holdsNameAndId}).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { containsId, isIdentityKey, isIdShaped, isNameKey } from './handleIdentityKeys.js';
import { eventShapeError } from './operatorEventVocabulary.js';

export type OperatorTargetKind = 'server' | 'server_key' | 'registry_key' | 'name' | 'names' | 'identity' | 'suspension' | 'run' | 'feed' | 'rehome' | 'reissue';

export interface OperatorEvent {
  actor: string;
  action: string;
  targetKind: OperatorTargetKind;
  target: string;
  detail?: Record<string, string | number | boolean | null>;
}

/**
 * True when the row holds a name and an id together (U10). The row is judged by its VALUES as well as its labels:
 *  - an id is FOUND (handleIdentityKeys `containsId`) in `actor`, `action`, a `detail` key or value, and in `target` unless the
 *    row is an `identity` row; any id found there is refused, with or without a name beside it, because a name has no shape the
 *    guard can see;
 *  - an `identity` row's `target` must BE an id (32 hex), nothing else;
 *  - a name is the `name` target kind, or a `detail` key that names one; an id is the `identity` kind or a `detail` key that
 *    names one (normal form, see handleIdentityKeys.ts);
 *  - a `detail` value that is not a string, number, boolean or null is refused: JSON from a script can nest a key the flat type
 *    forbids.
 * A residual the guard cannot close: a free-text value that happens to be a name has no shape to match. A key id (`kid`) or a
 * request id of exactly 32 hex characters is refused: write them with a prefix.
 */
export function holdsNameAndId(event: OperatorEvent): boolean {
  const detail = event.detail ?? {};
  const keys = Object.keys(detail);
  const values = Object.values(detail);
  if (values.some((v) => v !== null && typeof v === 'object')) return true;
  const identityRow = event.targetKind === 'identity';
  if (identityRow && !isIdShaped(event.target)) return true;
  const strings = [event.actor, event.action, ...(identityRow ? [] : [event.target]), ...keys, ...values.filter((v): v is string => typeof v === 'string')];
  if (strings.some(containsId)) return true;
  const hasName = event.targetKind === 'name' || keys.some(isNameKey);
  const hasId = identityRow || keys.some(isIdentityKey);
  return hasName && hasId;
}

/** The client of a transaction: `$transaction` is absent from it, and a `PrismaClient` has one, so a `PrismaClient` does not fit. */
export type TransactionOnly = Prisma.TransactionClient & { $transaction?: never };

export async function recordOperatorEvent(tx: TransactionOnly, event: OperatorEvent): Promise<void> {
  if (typeof (tx as { $transaction?: unknown }).$transaction === 'function') {
    throw new Error('recordOperatorEvent takes the client of a transaction, not a PrismaClient');
  }
  if (eventShapeError(event) !== null) throw new RegistryError('BAD_REQUEST');
  if (holdsNameAndId(event)) throw new RegistryError('BAD_REQUEST');
  await tx.operatorEvent.create({
    data: {
      actor: event.actor,
      action: event.action,
      targetKind: event.targetKind,
      target: event.target,
      detail: event.detail ?? undefined,
    },
  });
}
