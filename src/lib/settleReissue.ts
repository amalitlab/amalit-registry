/**
 * The operator's manual review of a reissue (R14b, amalit-registry#22; plan R14 step 4, and the delta "`linked` in the judged phase").
 *
 * `listReissueReview` lists the notes still under review: name, server, kind and the reasons, in name and server order. No id and no
 * digest: the plan asks for names and servers, and U10 keeps a name from ever being shown beside an id. The list goes to the operator's
 * terminal (`reissue-issue --list`), never through the logger.
 *
 * `settleReissueNote` records the operator's decision; it does not decide anything itself. Only in phase `judged` (`reissue-not-judged`).
 *  - `issue` (a `held` note): that server's held note for the name becomes `settled` and every other note of the name, of any server and
 *    kind except `linked`, `refused`. Refused when the server has no held note for the name (`reissue-no-held-note`) or two with different
 *    ids (`reissue-ambiguous`): the operator then refuses, and the person links again after the close.
 *  - `refuse`: every note of that server for that name becomes `refused` (`reissue-no-note` when there is none).
 *  - `keep` (a `linked` note): the server's linked note for the name becomes `keep` (`reissue-no-linked-note`).
 *  - `allLinked` (Ruth's L3): one `keep` or `refuse` for every OPEN `linked` note of one server, so a flood of mismatches is one command.
 * A later decision replaces an earlier one until the close. It returns how many notes it changed.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';

export interface ReviewRow {
  name: string;
  serverId: string;
  kind: 'held' | 'gone' | 'orphaned' | 'linked';
  reasons: string[];
}

export type SettleInput =
  | { name: string; serverId: string; decision: 'issue' | 'refuse' | 'keep'; allLinked?: undefined }
  | { serverId: string; allLinked: true; decision: 'keep' | 'refuse'; name?: undefined };

async function requireJudged(tx: Prisma.TransactionClient): Promise<void> {
  const run = (await tx.$queryRaw<{ phase: string }[]>`SELECT phase FROM reissue_runs FOR UPDATE`)[0];
  if (!run) throw new OperatorError('reissue-not-open');
  if (run.phase !== 'judged') throw new OperatorError('reissue-not-judged');
}

export async function listReissueReview(tx: Prisma.TransactionClient): Promise<ReviewRow[]> {
  const rows = await tx.$queryRaw<{ name: string; server_id: string; kind: ReviewRow['kind']; reasons: string[] }[]>`
    SELECT name, server_id, kind, reasons FROM reissue_notes WHERE verdict = 'review' ORDER BY name, server_id, kind`;
  return rows.map((r) => ({ name: r.name, serverId: r.server_id, kind: r.kind, reasons: r.reasons }));
}

export async function settleReissueNote(tx: Prisma.TransactionClient, input: SettleInput): Promise<{ notes: number }> {
  await requireJudged(tx);
  const server = input.serverId;

  if (input.allLinked === true) {
    if (input.decision !== 'keep' && input.decision !== 'refuse') throw new RegistryError('BAD_REQUEST');
    const verdict = input.decision === 'keep' ? 'keep' : 'refused';
    const notes = await tx.$executeRaw`UPDATE reissue_notes SET verdict = ${verdict} WHERE server_id = ${server} AND kind = 'linked' AND verdict = 'review'`;
    return { notes };
  }

  const { name, decision } = input;
  if (decision === 'keep') {
    const notes = await tx.$executeRaw`UPDATE reissue_notes SET verdict = 'keep' WHERE name = ${name} AND server_id = ${server} AND kind = 'linked'`;
    if (notes === 0) throw new OperatorError('reissue-no-linked-note');
    return { notes };
  }
  if (decision === 'refuse') {
    const notes = await tx.$executeRaw`UPDATE reissue_notes SET verdict = 'refused' WHERE name = ${name} AND server_id = ${server}`;
    if (notes === 0) throw new OperatorError('reissue-no-note');
    return { notes };
  }
  if (decision !== 'issue') throw new RegistryError('BAD_REQUEST');

  const [held] = await tx.$queryRaw<{ n: bigint; ids: bigint }[]>`
    SELECT count(*) AS n, count(DISTINCT receipt_kind || ':' || encode(COALESCE(id_digest, ''::bytea), 'hex')) AS ids
    FROM reissue_notes WHERE name = ${name} AND server_id = ${server} AND kind = 'held'`;
  if (!held || held.n === 0n) throw new OperatorError('reissue-no-held-note');
  if (held.ids > 1n) throw new OperatorError('reissue-ambiguous');
  const settled = await tx.$executeRaw`UPDATE reissue_notes SET verdict = 'settled' WHERE name = ${name} AND server_id = ${server} AND kind = 'held'`;
  const refused = await tx.$executeRaw`
    UPDATE reissue_notes SET verdict = 'refused' WHERE name = ${name} AND kind <> 'linked' AND NOT (server_id = ${server} AND kind = 'held')`;
  return { notes: settled + refused };
}
