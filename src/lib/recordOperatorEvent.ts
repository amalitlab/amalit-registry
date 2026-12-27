/**
 * Writes one `operator_events` row, always inside the transaction of the change it records (it takes a transaction
 * client only). U10: no row holds both a name and an id. The WHOLE row is judged, not only `detail`: a `targetKind` of
 * `name` makes `target` a name, `identity` makes it an id, and the keys of `detail` count by the lists of
 * src/lib/handleIdentityKeys.ts (the schema test's lists, camelCase too). A row that holds both is refused with
 * `BAD_REQUEST`, before anything is written.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { isIdentityKey, isNameKey } from './handleIdentityKeys.js';

export type OperatorTargetKind = 'server' | 'server_key' | 'registry_key' | 'name' | 'identity' | 'suspension' | 'run';

export interface OperatorEvent {
  actor: string;
  action: string;
  targetKind: OperatorTargetKind;
  target: string;
  detail?: Record<string, string | number | boolean | null>;
}

/** True when the row holds a name and an id together (U10). */
export function holdsNameAndId(event: OperatorEvent): boolean {
  const keys = Object.keys(event.detail ?? {});
  const hasName = event.targetKind === 'name' || keys.some(isNameKey);
  const hasId = event.targetKind === 'identity' || keys.some(isIdentityKey);
  return hasName && hasId;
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
