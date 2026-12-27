/**
 * The mains of `name-restore` and `identity-restore` (R12a, amalit-registry#118), the put-back scripts of the restore runbook
 * (R12, #20, step 5). Each runs ONE operation and ONE operator event in the SAME transaction (a refusal rolls both back), and each
 * refuses unless the registry is in the restore state (`RESTORE_STATE=true`, the setting the registry reads at start): the servers
 * must not claim names or take identity numbers while the operator puts them back.
 *
 * No name is printed or stored beside an id (U10): `name-restore` takes names only and its event holds no name (`targetKind: 'names'`,
 * `target: 'active'`, `detail: { retired }` a count); `identity-restore` takes one id only, and its event holds that id and no name.
 * Neither prints anything but `ok`, and neither keeps a copy of what it is given: the servers' reports are outside the registry.
 */
import { restoreStateOf } from '../config.js';
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import { restoreIdentity } from '../lib/restoreIdentity.js';
import { restoreName } from '../lib/restoreName.js';
import type { AdminContext } from './runAdmin.js';

function inRestoreState(ctx: AdminContext): void {
  if (!restoreStateOf(ctx.env.RESTORE_STATE)) throw new OperatorError('not-in-restore-state');
}
function only(ctx: AdminContext, allowed: readonly string[]): void {
  if (Object.keys(ctx.args).some((k) => k !== 'actor' && !allowed.includes(k))) throw new RegistryError('BAD_REQUEST');
}
const text = (ctx: AdminContext, key: string): string => {
  const v = ctx.args[key];
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};

export async function nameRestore(ctx: AdminContext): Promise<void> {
  inRestoreState(ctx);
  only(ctx, ['name', 'retire']);
  const name = text(ctx, 'name');
  const retire = ctx.args.retire === undefined ? undefined : text(ctx, 'retire');
  await ctx.db.$transaction(async (tx) => {
    const { retired } = await restoreName(tx, { name, ...(retire === undefined ? {} : { retire }) });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'name-restore', targetKind: 'names', target: 'active', detail: { retired } });
  });
}

export async function identityRestore(ctx: AdminContext): Promise<void> {
  inRestoreState(ctx);
  only(ctx, ['id']);
  const id = text(ctx, 'id');
  await ctx.db.$transaction(async (tx) => {
    await restoreIdentity(tx, { id });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'identity-restore', targetKind: 'identity', target: id });
  });
}
