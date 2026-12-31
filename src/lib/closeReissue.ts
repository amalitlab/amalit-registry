/**
 * `closeReissue` (R14b, amalit-registry#22; plan R14 step 5): the end of a reissue. ONE transaction, which takes the run row `FOR UPDATE`.
 *
 * Refusals, each an {@link OperatorError}: no run (`reissue-not-open`); not judged yet (`reissue-not-judged`); a `linked` note still under
 * review (`reissue-linked-open`: the operator settles it first, one server at a time with `--all-linked`); a `joined` server that has not
 * sent `linkedDone` (`reissue-linked-incomplete`, whose lines name those servers), unless `acceptIncomplete`, which closes anyway and
 * returns them for the script's event row. A server sends `linkedDone` only once none of its answers is `pending`, so this also covers a
 * `pending` case left at the close (Ruth's L2).
 *
 * Then: the old key becomes `revoked`, so a receipt under it fails everywhere (it already left the JWKS at the open, Riana's P2-1); every
 * row of `reissue_notes`, `reissue_done`, `reissue_linked_done`, `reissue_told` and `reissue_runs` is deleted, the encrypted digest key
 * with the run's row. The wrapping key that could open it is the script's to destroy (`reissue-close`, Riana's P2-2). After this no table
 * holds a name beside an id or a digest of one (U1), and the registry keeps no list of what it issued.
 *
 * It returns the number of names that stayed without a good receipt, as a count only: names for which no server has an exposed held note
 * `clean` or `settled` (a new receipt was issuable) and no server has a held note under another key (its receipt is still good; Victor's
 * FIT on #141). There is no way back for those names after the close: their receipts are under the revoked key, which neither `rehome`
 * nor a later reissue accepts (Victor 8255480641), so the operator closes only once the servers have fetched their new receipts.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';

export interface CloseOptions {
  /** Close although a joined server has not sent `linkedDone` (the script's `--accept-incomplete`). */
  acceptIncomplete?: boolean;
}

export interface CloseResult {
  oldKid: string;
  withoutReceipt: number;
  /** The joined servers accepted without `linkedDone`, in id order (empty unless `acceptIncomplete`). */
  incomplete: string[];
}

export async function closeReissue(tx: Prisma.TransactionClient, opts: CloseOptions = {}): Promise<CloseResult> {
  const run = (await tx.$queryRaw<{ phase: string; old_kid: string }[]>`SELECT phase, old_kid FROM reissue_runs FOR UPDATE`)[0];
  if (!run) throw new OperatorError('reissue-not-open');
  if (run.phase !== 'judged') throw new OperatorError('reissue-not-judged');
  const open = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM reissue_notes WHERE kind = 'linked' AND verdict = 'review' LIMIT 1`;
  if (open.length > 0) throw new OperatorError('reissue-linked-open');
  const missing = (
    await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM servers WHERE state = 'joined' AND id NOT IN (SELECT server_id FROM reissue_linked_done) ORDER BY id`
  ).map((s) => s.id);
  if (missing.length > 0 && opts.acceptIncomplete !== true) {
    throw new OperatorError('reissue-linked-incomplete', [], [`linked not done: ${missing.join(', ')}`]);
  }

  const [left] = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM (
      SELECT name FROM reissue_notes WHERE kind <> 'linked' GROUP BY name
      HAVING NOT bool_or(kind = 'held' AND ((exposed AND verdict IN ('clean', 'settled')) OR NOT exposed))
    ) AS names`;

  await tx.registryKey.update({ where: { kid: run.old_kid }, data: { state: 'revoked' } });
  await tx.$executeRaw`DELETE FROM reissue_notes`;
  await tx.$executeRaw`DELETE FROM reissue_done`;
  await tx.$executeRaw`DELETE FROM reissue_linked_done`;
  await tx.$executeRaw`DELETE FROM reissue_told`;
  await tx.$executeRaw`DELETE FROM reissue_runs`;
  return { oldKid: run.old_kid, withoutReceipt: Number(left?.n ?? 0), incomplete: opts.acceptIncomplete === true ? missing : [] };
}
