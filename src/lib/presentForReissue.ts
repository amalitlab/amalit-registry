/**
 * `presentForReissue` (R14a, amalit-registry#21; plan R14 step 2): a joined server presents what it holds, and the registry checks and
 * NOTES. It issues nothing: the thief could forge any receipt (R14b judges, issues and closes).
 *
 * One transaction. The run row is read `FOR SHARE` first (Riana's P3-2): `judgeReissue` takes it `FOR UPDATE`, so a present cannot insert a
 * note after the judge read the notes, and a server's own calls are serialised by an advisory lock, so a `held` after its `done` cannot
 * slip in beside it. No run, or a run past `presenting`, is `REISSUE_CLOSED` (the phase `judged` is R14b's).
 *
 * A `held` receipt is checked, in this order, by the shared `verifyReceipt` against the run's `old_kid` (the exposed key, shown as `verify_only`)
 * and every `verify_only` or `current` key (Victor's FIT item 2: a real receipt under an older key is noted too, so a forged one for its name
 * never looks uncontested); a `revoked` or unknown key is `RECEIPT_INVALID`. Riana's P2-4: one verifier, never a second hand-written one; it
 * refuses a high S, extra claims, a wrong `typ` or `alg`, and another registry's `iss`. The note records whether the key was the exposed one; then the name must be `active`; then the caller must be the holder. A refusal
 * is that item's `status`, `code` (the issue's Choice) and writes nothing. A noted receipt answers `noted` and returns nothing of it.
 * A name from one server with another id is a SECOND note (R14b judges "two ids"); the same note twice is one.
 *
 * `gone` and `orphaned` are names only, taken only for `active` names (Riana's P2-5: a name that is not active needs no review and may
 * not be used to fill the table), at most {@link MAX_LIST} a list. The notes of those two kinds per server are capped by
 * `maxNotesPerServer` (`REISSUE_NOTE_LIMIT`, the whole call refused and rolled back); the cap never applies to `held`, so a server that
 * holds more names than the cap presents all of them. An invalid name, a list over 100, or any list from a server that sent `done` is
 * `BAD_REQUEST` for the whole call. Each such refusal is counted per server in `operator_events` (a code, no name, no list), outside the
 * refused transaction.
 *
 * The digest of a user's id is made in this process with the run's data key (decrypted for this call only, zeroed after): U4 and U5, no
 * name, id, digest or receipt in a log or an error.
 */
import { decodeProtectedHeader } from 'jose';
import { verifyReceipt, type RegistryKeyView } from '@amalit/registry-client';
import type { Prisma, PrismaClient } from '../generated/prisma/index.js';
import { idDigest, type DigestKeyVault } from './digestKey.js';
import { RegistryError } from './errors.js';
import { recordOperatorEvent } from './recordOperatorEvent.js';
import { validateRootName } from './validateRootName.js';

export const MAX_LIST = 100;
/**
 * The most distinct `held` notes one server may hold for ONE name (Riana's P2-A). An honest server needs one (or two when an old and a new receipt exist,
 * or an exposed and an unexposed one); a thief who holds the exposed key can mint a receipt per `sub` and so a row per forged id, without end. Over it the
 * call is refused with `REISSUE_NOTE_LIMIT`, as the cap of `gone` and `orphaned`; the number of names a server may hold stays uncapped.
 */
export const MAX_HELD_NOTES_PER_NAME = 8;

export interface PresentDeps {
  db: PrismaClient;
  vault: DigestKeyVault;
  issuer: string;
  /** Notes of kind `gone` and `orphaned` one server may hold in one run. */
  maxNotesPerServer: number;
}

export interface PresentInput {
  caller: { serverId: string };
  held?: string[];
  gone?: string[];
  orphaned?: string[];
  done?: boolean;
}

export type HeldResult = { status: 'noted' } | { status: 'refused'; code: 'RECEIPT_INVALID' | 'NOT_HOLDER' | 'RECEIPT_STALE' };
export interface PresentResult {
  held?: HeldResult[];
  done: boolean;
}

interface RunRow {
  old_kid: string;
  new_kid: string;
  digest_key: Uint8Array;
  phase: string;
}

export async function presentForReissue(deps: PresentDeps, input: PresentInput): Promise<PresentResult> {
  try {
    return await deps.db.$transaction((tx) => present(tx, deps, input));
  } catch (err) {
    if (err instanceof RegistryError && (err.code === 'BAD_REQUEST' || err.code === 'REISSUE_NOTE_LIMIT')) {
      const code = err.code;
      // One row per server and code for the whole run, with a count (Bruno's P3-3): a server repeating a refused call cannot grow the events table.
      await deps.db.$transaction(async (tx) => {
        const bumped = await tx.$executeRaw`
          UPDATE operator_events SET detail = jsonb_set(detail, '{count}', to_jsonb((detail->>'count')::int + 1))
          WHERE action = 'reissue-refused' AND target = ${input.caller.serverId} AND detail->>'code' = ${code}
            AND created_at >= COALESCE((SELECT opened_at FROM reissue_runs LIMIT 1), now())`;
        if (bumped === 0) await recordOperatorEvent(tx, { actor: 'system', action: 'reissue-refused', targetKind: 'server', target: input.caller.serverId, detail: { code, count: 1 } });
      });
    }
    throw err;
  }
}

async function present(tx: Prisma.TransactionClient, deps: PresentDeps, input: PresentInput): Promise<PresentResult> {
  const { held = [], gone = [], orphaned = [] } = input;
  const run = (await tx.$queryRaw<RunRow[]>`SELECT old_kid, new_kid, digest_key, phase FROM reissue_runs FOR SHARE`)[0];
  if (!run || run.phase !== 'presenting') throw new RegistryError('REISSUE_CLOSED');
  // After the run is known: a long list outside a reissue is `REISSUE_CLOSED`, not `BAD_REQUEST`.
  if (held.length > MAX_LIST || gone.length > MAX_LIST || orphaned.length > MAX_LIST) throw new RegistryError('BAD_REQUEST');
  const server = input.caller.serverId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reissue:${server}`}, 0))`;
  const alreadyDone = (await tx.reissueDone.count({ where: { serverId: server } })) > 0;
  if (alreadyDone && (held.length > 0 || gone.length > 0 || orphaned.length > 0)) throw new RegistryError('BAD_REQUEST');

  // Names first, whole call: one invalid name refuses everything before any note is written.
  for (const name of [...gone, ...orphaned]) if (validateRootName(name) === 'invalid') throw new RegistryError('BAD_REQUEST');

  const out: PresentResult = { done: alreadyDone };
  if (input.held !== undefined) out.held = await noteHeld(tx, deps, run, server, held);
  for (const [kind, names] of [['gone', gone], ['orphaned', orphaned]] as const) {
    for (const name of names) {
      await tx.$executeRaw`
        INSERT INTO reissue_notes (name, server_id, kind)
        SELECT ${name}, ${server}, ${kind} WHERE EXISTS (SELECT 1 FROM handles WHERE name = ${name} AND state = 'active')
        ON CONFLICT (name, server_id, kind, COALESCE(id_digest, ''::bytea), exposed) DO NOTHING`;
    }
  }
  if (gone.length + orphaned.length > 0) {
    const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM reissue_notes WHERE server_id = ${server} AND kind IN ('gone', 'orphaned')`;
    if (n > BigInt(deps.maxNotesPerServer)) throw new RegistryError('REISSUE_NOTE_LIMIT');
  }
  if (input.done === true) {
    await tx.$executeRaw`INSERT INTO reissue_done (server_id) VALUES (${server}) ON CONFLICT (server_id) DO NOTHING`;
    out.done = true;
  }
  return out;
}

async function noteHeld(tx: Prisma.TransactionClient, deps: PresentDeps, run: RunRow, server: string, held: string[]): Promise<HeldResult[]> {
  // ONE verifier (Riana's P2-4) with a wider key view (Victor's FIT item 2, Bo and Riana's answer): the run's `old_kid` (the exposed key, shown as
  // `verify_only` so the shared check accepts it here and nowhere else), and every `verify_only` or `current` key (an older key still valid, or the new
  // one). A real receipt under an older key must be noted too, or a forged one for the same name would come out uncontested in R14b. `revoked`,
  // `reissue_only` (other than this run's) and unknown keys are not in the view: `RECEIPT_INVALID`. The note records whether the key was the exposed one.
  const view: RegistryKeyView[] = (await tx.registryKey.findMany({ where: { OR: [{ kid: run.old_kid }, { state: { in: ['verify_only', 'current'] } }] } })).map((k) => ({
    kid: k.kid,
    publicJwk: k.publicJwk as RegistryKeyView['publicJwk'],
    state: k.kid === run.old_kid ? ('verify_only' as const) : (k.state as 'verify_only' | 'current'),
  }));
  let key: Uint8Array | undefined;
  const results: HeldResult[] = [];
  try {
    for (const receipt of held) {
      const refused = (code: 'RECEIPT_INVALID' | 'NOT_HOLDER' | 'RECEIPT_STALE'): void => void results.push({ status: 'refused', code });
      let claims: Awaited<ReturnType<typeof verifyReceipt>>;
      try {
        claims = await verifyReceipt(receipt, view, { issuer: deps.issuer });
      } catch {
        refused('RECEIPT_INVALID');
        continue;
      }
      const active = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM handles WHERE name = ${claims.name} AND state = 'active'`;
      if (active.length === 0) {
        refused('RECEIPT_STALE');
        continue;
      }
      if (claims.holder.server !== server) {
        refused('NOT_HOLDER');
        continue;
      }
      const exposed = decodeProtectedHeader(receipt).kid === run.old_kid;
      let digest: Buffer | null = null;
      if (claims.kind === 'user') {
        key ??= await deps.vault.decrypt(run.digest_key, { run: run.new_kid });
        digest = idDigest(key, claims.sub!);
      }
      await tx.$executeRaw`
        INSERT INTO reissue_notes (name, server_id, kind, id_digest, receipt_kind, exposed)
        VALUES (${claims.name}, ${server}, 'held', ${digest}, ${claims.kind}, ${exposed})
        ON CONFLICT (name, server_id, kind, COALESCE(id_digest, ''::bytea), exposed) DO NOTHING`;
      const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM reissue_notes WHERE server_id = ${server} AND kind = 'held' AND name = ${claims.name}`;
      if (n > BigInt(MAX_HELD_NOTES_PER_NAME)) throw new RegistryError('REISSUE_NOTE_LIMIT');
      results.push({ status: 'noted' });
    }
  } finally {
    key?.fill(0);
  }
  return results;
}
