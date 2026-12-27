/**
 * The mains of `identity-block` and `identity-unblock` (R8a, amalit-registry#13). Each runs ONE operation and ONE operator event
 * in the SAME transaction (a refusal rolls both back). `targetKind: 'identity'`, `target: <the id>`, `detail: { kind }`. No name is
 * taken or written (U10), and nothing is printed but `ok` (the id is not echoed, U4).
 *
 * `--as deleted` is Proposed (the word is Holger's to confirm); the scripts do what the issue says. An existing `deleted` block set
 * again with `--as suspended` becomes `suspended`; `identity-unblock` removes whichever block there is, and the id turns `active`
 * (and `lifted` is written) unless a server's suspension is still open.
 */
import { RegistryError } from '../lib/errors.js';
import { clearOperatorBlock, setOperatorBlock } from '../lib/operatorBlocks.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import type { AdminContext } from './runAdmin.js';

const ID = /^[0-9a-f]{32}$/;

function only(ctx: AdminContext, allowed: readonly string[]): void {
  if (Object.keys(ctx.args).some((k) => k !== 'actor' && !allowed.includes(k))) throw new RegistryError('BAD_REQUEST');
}
function idOf(ctx: AdminContext): string {
  const id = ctx.args.id;
  if (typeof id !== 'string' || !ID.test(id)) throw new RegistryError('BAD_REQUEST');
  return id;
}

export async function identityBlock(ctx: AdminContext): Promise<void> {
  only(ctx, ['id', 'as']);
  const identityId = idOf(ctx);
  const kind = ctx.args.as;
  if (kind !== 'suspended' && kind !== 'deleted') throw new RegistryError('BAD_REQUEST');
  await ctx.db.$transaction(async (tx) => {
    await setOperatorBlock(tx, { identityId, kind });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'identity-block', targetKind: 'identity', target: identityId, detail: { kind } });
  });
}

export async function identityUnblock(ctx: AdminContext): Promise<void> {
  only(ctx, ['id']);
  const identityId = idOf(ctx);
  await ctx.db.$transaction(async (tx) => {
    await clearOperatorBlock(tx, { identityId });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'identity-unblock', targetKind: 'identity', target: identityId });
  });
}
