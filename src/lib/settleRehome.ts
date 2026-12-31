/**
 * `listRehomeNotes`, `settleRehomeNote` and `closeRehome` (R15, amalit-registry#23): the operator's side of a rehome. The registry never
 * issues on its own judgement: a receipt is issued only for a note the operator approved (`verdict: 'approved'`), and `approve` makes any
 * other server's note for the same name `refused`, so one name never gets two new holders.
 *
 * The run row is locked `FOR UPDATE` first, so a settle, a close and a present (which reads it `FOR SHARE`) are serialised. No name or
 * server is ever put in an error: the reasons are fixed words (U5).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';

export interface RehomeNoteRow {
  name: string;
  serverId: string;
  verdict: string;
}

async function lockRun(tx: Prisma.TransactionClient): Promise<{ serverId: string }> {
  const rows = await tx.$queryRaw<{ server_id: string }[]>`SELECT server_id FROM rehome_runs FOR UPDATE`;
  if (rows.length === 0) throw new OperatorError('rehome-not-open');
  return { serverId: rows[0]!.server_id };
}

export async function listRehomeNotes(tx: Prisma.TransactionClient): Promise<RehomeNoteRow[]> {
  await lockRun(tx);
  const notes = await tx.rehomeNote.findMany({ orderBy: [{ name: 'asc' }, { serverId: 'asc' }] });
  return notes.map((n) => ({ name: n.name, serverId: n.serverId, verdict: n.verdict }));
}

export async function settleRehomeNote(tx: Prisma.TransactionClient, input: { name: string; serverId: string; decision: 'approve' | 'refuse' }): Promise<void> {
  await lockRun(tx);
  const note = await tx.rehomeNote.findUnique({ where: { name_serverId: { name: input.name, serverId: input.serverId } } });
  if (!note) throw new OperatorError('rehome-note-unknown');
  // Once a name is approved for a server, that is final for the run: B may already hold its receipt, which cannot be taken back, so no later
  // decision (a refusal, or an approval of another server) is accepted for the name.
  const approved = await tx.rehomeNote.count({ where: { name: input.name, verdict: 'approved' } });
  if (approved > 0) throw new OperatorError('rehome-name-settled');
  if (input.decision === 'refuse') {
    await tx.rehomeNote.update({ where: { name_serverId: { name: input.name, serverId: input.serverId } }, data: { verdict: 'refused' } });
    return;
  }
  await tx.rehomeNote.update({ where: { name_serverId: { name: input.name, serverId: input.serverId } }, data: { verdict: 'approved' } });
  await tx.rehomeNote.updateMany({ where: { name: input.name, serverId: { not: input.serverId } }, data: { verdict: 'refused' } });
}

/**
 * `--all-single`: approves every `noted` note whose name has no other note, but only if the total number of notes is the one the operator listed (`--expect`). A name from two servers is `review` and is left. The notes are
 * judged in SQL, in one statement, and the count is all the script records.
 */
export async function approveSingleRehomeNotes(tx: Prisma.TransactionClient, expect: number): Promise<number> {
  await lockRun(tx);
  // The operator approves what they listed: notes are never deleted during a run, so the same total is the same notes.
  if ((await tx.rehomeNote.count()) !== expect) throw new OperatorError('rehome-notes-changed');
  return tx.$executeRaw`
    UPDATE rehome_notes n SET verdict = 'approved'
    WHERE n.verdict = 'noted' AND NOT EXISTS (SELECT 1 FROM rehome_notes o WHERE o.name = n.name AND o.server_id <> n.server_id)`;
}

/** `rehome-close`: deletes every note and the run's row. Returns how many notes were deleted. */
export async function closeRehome(tx: Prisma.TransactionClient): Promise<number> {
  await lockRun(tx);
  const deleted = await tx.$executeRaw`DELETE FROM rehome_notes`;
  await tx.$executeRaw`DELETE FROM rehome_runs`;
  return deleted;
}
