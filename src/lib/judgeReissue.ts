/**
 * `judgeReissue` (R14b, amalit-registry#22; plan R14 step 3): once every joined server has presented and said `done`, every note gets a
 * verdict. ONE transaction, which takes the run row `FOR UPDATE` (Riana's P3-2: `presentForReissue` holds it `FOR SHARE`, so no note can be
 * written beside a judging that has read the notes).
 *
 * Refusals, each an {@link OperatorError}: no run (`reissue-not-open`); a run already judged (`reissue-not-presenting`); a server is
 * `suspended` (`reissue-server-suspended`: lift or revoke it first); a `joined` server has not sent `done` (`reissue-servers-not-done`, whose
 * lines name those servers: server ids are not names).
 *
 * The rules, by NAME: a name goes to review when
 *  1. `two-ids`: it has `held` notes with different ids (or a user and an org receipt);
 *  2. `two-servers`: it has notes of any kind from more than one server;
 *  3. `id-two-names`: the digest of one of its held ids is also on a held note of another name (both names go);
 *  4. `gone-or-orphaned`: some server sent it as `gone` or `orphaned` (no expected holder);
 *  5. `deleted-id`: the digest of one of its held ids equals `HMAC(digest_key, id)` of an identity whose state is `deleted`.
 * Every note of a review name is `review`; every note of any other name is `clean`. The reasons are kept on the note as fixed words for the
 * operator's list (`reissue-issue --list`), never a name, an id or a count.
 *
 * Rules 1 to 4 run set-based in SQL over `reissue_notes` (no note is loaded into this process). Rule 5 needs digests the notes do not hold:
 * they are computed here in batches of {@link DELETED_BATCH}, sent once as the parameter of one comparison, and dropped. They are never
 * written anywhere, and the data key is zeroed when the judging ends (U4, U5; Riana's P3-6).
 *
 * The rules count servers and ids, never rows: one server's notes for one id under two keys (an exposed and a new-key receipt, #140's
 * `exposed` flag) are one holder, and the name stays `clean`. A new-key note beside an exposed-key note of another server or another id is
 * a conflict by rules 1 and 2 (#22 point 4), so the exposed-key note is never issued without the operator.
 *
 * It returns the counts of NAMES clean and under review, and per server the counts of its notes and of the reasons (Riana's P2-5: a server
 * that flooded the table stands out) and of its held notes under a key other than the exposed one (`unexposed`: among them those sent
 * after `done` under the new key, counted here rather than by an event per note, Victor 8255084259). Nothing in the result is a name.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { idDigest, type DigestKeyVault } from './digestKey.js';
import { OperatorError } from './operatorError.js';

/** The reasons a note goes to review, in the order they are listed. `linked-mismatch` is the one reason of a `linked` note. */
export const REVIEW_REASONS = ['two-ids', 'two-servers', 'id-two-names', 'gone-or-orphaned', 'deleted-id', 'linked-mismatch'] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export const DELETED_BATCH = 1000;

export interface JudgeResult {
  /** Names whose notes are all `clean`. */
  clean: number;
  /** Names that went to review. */
  review: number;
  /** Per server, in server id order: its notes by verdict, and how often each reason is on them. */
  servers: Array<{ serverId: string; clean: number; review: number; unexposed: number; reasons: Partial<Record<ReviewReason, number>> }>;
}

interface RunRow {
  phase: string;
  new_kid: string;
  digest_key: Uint8Array;
}

export async function judgeReissue(tx: Prisma.TransactionClient, vault: DigestKeyVault): Promise<JudgeResult> {
  const run = (await tx.$queryRaw<RunRow[]>`SELECT phase, new_kid, digest_key FROM reissue_runs FOR UPDATE`)[0];
  if (!run) throw new OperatorError('reissue-not-open');
  if (run.phase !== 'presenting') throw new OperatorError('reissue-not-presenting');
  if ((await tx.server.count({ where: { state: 'suspended' } })) > 0) throw new OperatorError('reissue-server-suspended');
  const notDone = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM servers WHERE state = 'joined' AND id NOT IN (SELECT server_id FROM reissue_done) ORDER BY id`;
  if (notDone.length > 0) throw new OperatorError('reissue-servers-not-done', [], [`not done: ${notDone.map((s) => s.id).join(', ')}`]);

  // Rules 1 to 4, by name, in one statement. `linked` notes are written only after the judging and are not judged here.
  await tx.$executeRaw`
    WITH n AS (SELECT name, server_id, kind, id_digest, receipt_kind FROM reissue_notes WHERE kind <> 'linked'),
    two_ids AS (
      SELECT name FROM n WHERE kind = 'held' GROUP BY name
      HAVING count(DISTINCT receipt_kind || ':' || encode(COALESCE(id_digest, ''::bytea), 'hex')) > 1
    ),
    two_servers AS (SELECT name FROM n GROUP BY name HAVING count(DISTINCT server_id) > 1),
    id_two_names AS (
      SELECT DISTINCT h.name FROM n h JOIN n o ON o.kind = 'held' AND o.id_digest = h.id_digest AND o.name <> h.name
      WHERE h.kind = 'held' AND h.id_digest IS NOT NULL
    ),
    no_holder AS (SELECT DISTINCT name FROM n WHERE kind IN ('gone', 'orphaned')),
    r AS (
      SELECT names.name, array_remove(ARRAY[
        CASE WHEN EXISTS (SELECT 1 FROM two_ids x WHERE x.name = names.name) THEN 'two-ids' END,
        CASE WHEN EXISTS (SELECT 1 FROM two_servers x WHERE x.name = names.name) THEN 'two-servers' END,
        CASE WHEN EXISTS (SELECT 1 FROM id_two_names x WHERE x.name = names.name) THEN 'id-two-names' END,
        CASE WHEN EXISTS (SELECT 1 FROM no_holder x WHERE x.name = names.name) THEN 'gone-or-orphaned' END
      ]::TEXT[], NULL) AS reasons
      FROM (SELECT DISTINCT name FROM n) names
    )
    UPDATE reissue_notes t SET reasons = r.reasons FROM r WHERE t.name = r.name AND t.kind <> 'linked'`;

  // Rule 5: only when a held user note exists, since only those carry a digest.
  const anyDigest = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM reissue_notes WHERE kind = 'held' AND id_digest IS NOT NULL LIMIT 1`;
  if (anyDigest.length > 0) await markDeletedIds(tx, vault, run);

  await tx.$executeRaw`
    UPDATE reissue_notes SET verdict = CASE WHEN kind IN ('gone', 'orphaned') OR cardinality(reasons) > 0 THEN 'review' ELSE 'clean' END
    WHERE kind <> 'linked'`;
  await tx.$executeRaw`UPDATE reissue_runs SET phase = 'judged'`;
  return counts(tx);
}

/** Rule 5. The digests of `deleted` ids exist only in this function's memory and as the parameter of one comparison per batch. */
async function markDeletedIds(tx: Prisma.TransactionClient, vault: DigestKeyVault, run: RunRow): Promise<void> {
  const key = await vault.decrypt(run.digest_key, { run: run.new_kid });
  try {
    let after = '';
    for (;;) {
      const batch = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM identities WHERE state = 'deleted' AND id > ${after} ORDER BY id LIMIT ${DELETED_BATCH}`;
      if (batch.length === 0) break;
      after = batch[batch.length - 1]!.id;
      const digests = batch.map((row) => idDigest(key, row.id));
      await tx.$executeRaw`
        UPDATE reissue_notes t SET reasons = array_append(t.reasons, 'deleted-id')
        WHERE t.kind <> 'linked' AND NOT ('deleted-id' = ANY (t.reasons))
          AND t.name IN (SELECT name FROM reissue_notes WHERE kind = 'held' AND id_digest = ANY (${digests}::bytea[]))`;
      for (const d of digests) d.fill(0);
      if (batch.length < DELETED_BATCH) break;
    }
  } finally {
    key.fill(0);
  }
}

async function counts(tx: Prisma.TransactionClient): Promise<JudgeResult> {
  const [names] = await tx.$queryRaw<{ clean: bigint; review: bigint }[]>`
    SELECT count(DISTINCT name) FILTER (WHERE verdict = 'clean') AS clean, count(DISTINCT name) FILTER (WHERE verdict = 'review') AS review
    FROM reissue_notes WHERE kind <> 'linked'`;
  const perServer = await tx.$queryRaw<{ server_id: string; clean: bigint; review: bigint; unexposed: bigint }[]>`
    SELECT server_id, count(*) FILTER (WHERE verdict = 'clean') AS clean, count(*) FILTER (WHERE verdict = 'review') AS review,
      count(*) FILTER (WHERE kind = 'held' AND NOT exposed) AS unexposed
    FROM reissue_notes WHERE kind <> 'linked' GROUP BY server_id ORDER BY server_id`;
  const perReason = await tx.$queryRaw<{ server_id: string; reason: ReviewReason; n: bigint }[]>`
    SELECT server_id, reason, count(*) AS n FROM reissue_notes, unnest(reasons) AS reason
    WHERE kind <> 'linked' GROUP BY server_id, reason`;
  return {
    clean: Number(names?.clean ?? 0),
    review: Number(names?.review ?? 0),
    servers: perServer.map((s) => {
      const reasons: Partial<Record<ReviewReason, number>> = {};
      for (const reason of REVIEW_REASONS) {
        const row = perReason.find((r) => r.server_id === s.server_id && r.reason === reason);
        if (row) reasons[reason] = Number(row.n);
      }
      return { serverId: s.server_id, clean: Number(s.clean), review: Number(s.review), unexposed: Number(s.unexposed), reasons };
    }),
  };
}
