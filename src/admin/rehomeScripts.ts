/**
 * The mains of the three rehome scripts (R15, amalit-registry#23). Each runs ONE operation and ONE `operator_events` row in the SAME
 * transaction (a refusal rolls both back). `targetKind: 'rehome'`, `target: <server id>`: X for `rehome-open`, `rehome-close` and
 * `--all-single`, B for one decision. An event holds no name (U10) and no command takes a name and an id together (U4, U5, U10).
 *
 * `rehome-issue --list` prints the notes (name, server, verdict) and writes no event: the operator reads it to judge, with B's admin.
 * `rehome-issue --name <name> --server <B> --decision approve|refuse` settles ONE note. The operator approves each name, also one that came
 * from a single server, because a hop made later with X's stolen key can be backdated and cannot be told from a real one; `--all-single`
 * approves every `noted` name that came from one server, in one event, and leaves a name from two servers in review. It needs `--expect <total>`, the total `--list` printed: if a note arrived since, it refuses (`rehome-notes-changed`).
 */
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { openRehome } from '../lib/openRehome.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import { approveSingleRehomeNotes, closeRehome, listRehomeNotes, settleRehomeNote } from '../lib/settleRehome.js';
import type { AdminContext } from './runAdmin.js';

const text = (ctx: AdminContext, key: string): string => {
  const v = ctx.args[key];
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};

export async function rehomeOpen(ctx: AdminContext): Promise<readonly string[]> {
  const server = text(ctx, 'server');
  await ctx.db.$transaction(async (tx) => {
    await openRehome(tx, { serverId: server });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'rehome-open', targetKind: 'rehome', target: server });
  });
  return [
    'rehome open: a joined server may now present receipts of the revoked server.',
    'Next: each joined server presents on its own (POST /v1/receipts/rehome). Read the notes with `pnpm admin:rehome-issue --list`, check each case with the presenting server\'s admin (a hop made with the stolen key of the revoked server can be backdated and cannot be told from a real one), then settle each name.',
    'Close with `pnpm admin:rehome-close --confirm close` when done: it deletes every note.',
  ];
}

export async function rehomeIssue(ctx: AdminContext): Promise<readonly string[]> {
  if (ctx.args.list === true) {
    const notes = await ctx.db.$transaction((tx) => listRehomeNotes(tx));
    return [`total ${notes.length}`, ...notes.map((n) => `${n.name}\t${n.serverId}\t${n.verdict}`)];
  }
  if (ctx.args['all-single'] === true) {
    const expect = ctx.args.expect;
    if (typeof expect !== 'string' || !/^\d{1,9}$/.test(expect)) throw new RegistryError('BAD_REQUEST');
    const count = await ctx.db.$transaction(async (tx) => {
      const run = (await tx.rehomeRun.findFirst())?.serverId;
      if (run === undefined) throw new OperatorError('rehome-not-open');
      const n = await approveSingleRehomeNotes(tx, Number(expect));
      await recordOperatorEvent(tx, { actor: ctx.actor, action: 'rehome-issue', targetKind: 'rehome', target: run, detail: { decision: 'approve-single', count: n } });
      return n;
    });
    return [`approved ${count} notes of names from one server; a name from two servers stays in review.`];
  }
  const name = text(ctx, 'name');
  const server = text(ctx, 'server');
  const decision = text(ctx, 'decision');
  if (decision !== 'approve' && decision !== 'refuse') throw new RegistryError('BAD_REQUEST');
  await ctx.db.$transaction(async (tx) => {
    await settleRehomeNote(tx, { name, serverId: server, decision });
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'rehome-issue', targetKind: 'rehome', target: server, detail: { decision } });
  });
  return [decision === 'approve' ? 'approved one note; the server gets its new receipt the next time it presents.' : 'refused one note.'];
}

export async function rehomeClose(ctx: AdminContext): Promise<readonly string[]> {
  if (ctx.args.confirm !== 'close') throw new OperatorError('confirm-mismatch');
  const notes = await ctx.db.$transaction(async (tx) => {
    const run = (await tx.rehomeRun.findFirst())?.serverId;
    if (run === undefined) throw new OperatorError('rehome-not-open');
    const n = await closeRehome(tx);
    await recordOperatorEvent(tx, { actor: ctx.actor, action: 'rehome-close', targetKind: 'rehome', target: run, detail: { notes: n } });
    return n;
  });
  return [`rehome closed: ${notes} notes deleted.`];
}
