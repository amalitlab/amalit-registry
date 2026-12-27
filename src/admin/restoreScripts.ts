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
import { raiseFeed } from '../lib/raiseFeed.js';
import { restoreIdentity } from '../lib/restoreIdentity.js';
import { restoreHostHolds } from '../lib/restoreHost.js';
import { restoreName } from '../lib/restoreName.js';
import type { AdminContext } from './runAdmin.js';

/** The script's own environment says restore state AND a host is in it (it holds the restore-state lock): the shell alone is not enough. */
async function inRestoreState(ctx: AdminContext): Promise<void> {
  if (!restoreStateOf(ctx.env.RESTORE_STATE) || !(await restoreHostHolds(ctx.db))) throw new OperatorError('not-in-restore-state');
}
function only(ctx: AdminContext, allowed: readonly string[]): void {
  if (Object.keys(ctx.args).some((k) => k !== 'actor' && !allowed.includes(k))) throw new RegistryError('BAD_REQUEST');
}
const text = (ctx: AdminContext, key: string): string => {
  const v = ctx.args[key];
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};

const MAX_BATCH_LINES = 100_000;
const MAX_LINE_LENGTH = 400;

/** One pass of names: `--name <name> [--retire <old>]` (a pass of one) or `--batch`, a line of standard input each: `<name>` or `<name> <old name>`. */
async function namesOfPass(ctx: AdminContext): Promise<{ name: string; retire?: string }[]> {
  if (ctx.args.batch === undefined) {
    only(ctx, ['name', 'retire']);
    const name = text(ctx, 'name');
    return [ctx.args.retire === undefined ? { name } : { name, retire: text(ctx, 'retire') }];
  }
  only(ctx, ['batch']);
  if (ctx.args.batch !== true) throw new RegistryError('BAD_REQUEST');
  const lines = (await ctx.stdin()).split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 0 || lines.length > MAX_BATCH_LINES) throw new RegistryError('BAD_REQUEST');
  const items = lines.map((line) => {
    const words = line.split(/\s+/);
    if (line.length > MAX_LINE_LENGTH || words.length > 2) throw new RegistryError('BAD_REQUEST');
    return words.length === 2 ? { name: words[0]!, retire: words[1]! } : { name: words[0]! };
  });
  // Sorted before anything is written: the order of a server's report is not kept (the rows land in name order).
  return items.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

/**
 * The whole pass is ONE transaction with ONE event that counts (`restored`, `retired`): so every name of the pass shares one
 * transaction id and one time, and nothing in the database ties a restored name to its own moment or to the id put back next to it
 * (PRIVACY P2-1). A line that cannot be done rolls the whole pass back.
 */
export async function nameRestore(ctx: AdminContext): Promise<void> {
  await inRestoreState(ctx);
  const pass = await namesOfPass(ctx);
  await ctx.db.$transaction(
    async (tx) => {
      let retired = 0;
      for (const item of pass) retired += (await restoreName(tx, item)).retired;
      await recordOperatorEvent(tx, { actor: ctx.actor, action: 'name-restore', targetKind: 'names', target: 'active', detail: { restored: pass.length, retired } });
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
}

export async function identityRestore(ctx: AdminContext): Promise<void> {
  await inRestoreState(ctx);
  only(ctx, ['id']);
  const id = text(ctx, 'id');
  await ctx.db.$transaction(async (tx) => {
    await restoreIdentity(tx, { id });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'identity-restore', targetKind: 'identity', target: id });
  });
}

/**
 * `admin:feed-raise --to <n>` (R12b, amalit-registry#127): before the operator re-applies suspensions after a restore, raises the feed
 * number to `<n>`, past the highest position any joined server reports (the runbook: that position plus 1,000,000). It only moves up, in
 * the restore state only, and writes one event with the two numbers (no name, no id), in the same transaction as the raise.
 */
export async function feedRaise(ctx: AdminContext): Promise<void> {
  await inRestoreState(ctx);
  only(ctx, ['to']);
  const raw = ctx.args.to;
  if (typeof raw !== 'string' || !/^[0-9]{1,16}$/.test(raw)) throw new RegistryError('BAD_REQUEST');
  const to = Number(raw);
  await ctx.db.$transaction(async (tx) => {
    const raised = await raiseFeed(tx, to);
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'feed-raise', targetKind: 'feed', target: 'last-seq', detail: { from: raised.from, to: raised.to } });
  });
}
