/**
 * `pnpm admin:reissue-issue` (R14b, amalit-registry#22; plan R14 step 4). Three modes, exactly one per run (the modes are a Choice of the
 * issue, not of the plan, which says the script "lists the names under review, by name and server, and settles one"):
 *
 *  - `--judge`: runs `judgeReissue` and prints the counts of names clean and under review, then per server its notes by verdict and by
 *    reason (Riana's P2-5) and how many of its held notes are under a key other than the exposed one. One `operator_events` row
 *    (`reissue-judge`). The transaction is given {@link JUDGE_TIMEOUT_MS}: Prisma's default of 5 seconds would fail a large run every time.
 *  - `--list`: prints the notes under review, one line each: `<name> <server> <kind> <reasons>`. No id and no digest (U10). It changes
 *    nothing and writes no event row. The lines go to the operator's terminal and never through the logger: that is the review the plan asks for.
 *  - `--name <name> --server <id> --decision issue|refuse|keep`: settles one name at one server; `--server <id> --all-linked --decision
 *    keep|refuse` settles every open `linked` note of one server (Ruth's L3). One `operator_events` row (`reissue-issue`): the target is the
 *    server, the detail the decision, the number of notes changed and the scope. The row holds no name.
 *
 * The vault is made from the environment when the judging needs it (the KMS `Decrypt` of the run's data key, granted to the rebuilt hosts).
 */
import { loadConfig } from '../config.js';
import { createDigestVault, type DigestKeyVault } from '../lib/digestKey.js';
import { RegistryError } from '../lib/errors.js';
import { judgeReissue, REVIEW_REASONS } from '../lib/judgeReissue.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import { listReissueReview, settleReissueNote, type SettleInput } from '../lib/settleReissue.js';
import type { AdminContext } from './runAdmin.js';

const text = (value: string | true | undefined): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** The vault of the operator's environment: the KMS for `SIGNER=kms`, the software vault for development and tests. */
export const vaultFromEnv = (env: NodeJS.ProcessEnv): DigestKeyVault => createDigestVault(loadConfig(env));

/** The judging's transaction timeout: it reads every note and hashes every `deleted` identity in batches, once per run. */
export const JUDGE_TIMEOUT_MS = 15 * 60_000;

export function reissueIssueMain(vault: (env: NodeJS.ProcessEnv) => DigestKeyVault = vaultFromEnv) {
  return async ({ db, actor, args, env }: AdminContext): Promise<readonly string[]> => {
    const judge = args.judge === true;
    const list = args.list === true;
    const decide = args.decision !== undefined;
    if ([judge, list, decide].filter(Boolean).length !== 1) throw new RegistryError('BAD_REQUEST');

    if (judge) {
      const result = await db.$transaction(async (tx) => {
        const judged = await judgeReissue(tx, vault(env));
        await recordOperatorEvent(tx, { actor, action: 'reissue-judge', targetKind: 'reissue', target: 'run', detail: { clean: judged.clean, review: judged.review } });
        return judged;
      }, { timeout: JUDGE_TIMEOUT_MS, maxWait: 30_000 });
      return [
        `judged: ${result.clean} clean, ${result.review} under review (names)`,
        ...result.servers.map((s) => {
          const reasons = REVIEW_REASONS.filter((r) => s.reasons[r] !== undefined).map((r) => `${r} ${s.reasons[r]}`);
          return `server ${s.serverId}: ${s.clean} clean, ${s.review} review, ${s.unexposed} under another key${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}`;
        }),
      ];
    }

    if (list) {
      const rows = await db.$transaction((tx) => listReissueReview(tx));
      return rows.length === 0 ? ['nothing under review'] : rows.map((r) => `${r.name} ${r.serverId} ${r.kind} ${r.reasons.join(',')}`);
    }

    const server = text(args.server);
    const decision = text(args.decision);
    if (server === null || decision === null) throw new RegistryError('BAD_REQUEST');
    let input: SettleInput;
    if (args['all-linked'] === true) {
      if (args.name !== undefined || (decision !== 'keep' && decision !== 'refuse')) throw new RegistryError('BAD_REQUEST');
      input = { serverId: server, allLinked: true, decision };
    } else {
      const name = text(args.name);
      if (name === null || (decision !== 'issue' && decision !== 'refuse' && decision !== 'keep')) throw new RegistryError('BAD_REQUEST');
      input = { name, serverId: server, decision };
    }
    const { notes } = await db.$transaction(async (tx) => {
      const settled = await settleReissueNote(tx, input);
      await recordOperatorEvent(tx, {
        actor,
        action: 'reissue-issue',
        targetKind: 'reissue',
        target: server,
        detail: { decision, notes: settled.notes, scope: input.allLinked === true ? 'all-linked' : 'one' },
      });
      return settled;
    });
    return [`settled: ${notes} ${notes === 1 ? 'note' : 'notes'}`];
  };
}
