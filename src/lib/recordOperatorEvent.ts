/**
 * Writes one `operator_events` row, always inside the transaction of the change it records (it takes a transaction
 * client only). U10: no row holds both a name and an id. The WHOLE row is judged, by values and by labels (see
 * {@link holdsNameAndId}); a row that holds both is refused with `BAD_REQUEST`, before anything is written.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { isIdentityKey, isIdShaped, isNameKey } from './handleIdentityKeys.js';

export type OperatorTargetKind = 'server' | 'server_key' | 'registry_key' | 'name' | 'identity' | 'suspension' | 'run';

export interface OperatorEvent {
  actor: string;
  action: string;
  targetKind: OperatorTargetKind;
  target: string;
  detail?: Record<string, string | number | boolean | null>;
}

/**
 * True when the row holds a name and an id together (U10). The row is judged by its VALUES as well as its labels:
 *  - an id is an id-shaped string anywhere in the row (`action`, `target`, a `detail` value), or the `identity` target kind, or a
 *    `detail` key that names an identity (normal form, see handleIdentityKeys.ts);
 *  - a name is the `name` target kind, or a `detail` key that names one;
 *  - an id-shaped string is allowed in ONE place only: the `target` of an `identity` row, so no other row can carry an id
 *    beside a name the guard cannot see (a name has no shape);
 *  - a `detail` value that is not a string, number, boolean or null is refused: JSON from a script can nest a key the flat type
 *    forbids.
 * A residual the guard cannot close: a free-text value (a `reason`) that happens to be a name has no shape to match.
 */
export function holdsNameAndId(event: OperatorEvent): boolean {
  const detail = event.detail ?? {};
  const keys = Object.keys(detail);
  const values = Object.values(detail);
  if (values.some((v) => v !== null && typeof v === 'object')) return true;
  const strings = [event.action, ...(event.targetKind === 'identity' ? [] : [event.target]), ...values.filter((v): v is string => typeof v === 'string')];
  const idShapedOutsideIdentityTarget = strings.some(isIdShaped);
  const hasName = event.targetKind === 'name' || keys.some(isNameKey);
  const hasId = event.targetKind === 'identity' || idShapedOutsideIdentityTarget || keys.some(isIdentityKey);
  return idShapedOutsideIdentityTarget || (hasName && hasId);
}

export async function recordOperatorEvent(tx: Prisma.TransactionClient, event: OperatorEvent): Promise<void> {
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
