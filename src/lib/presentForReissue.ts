/**
 * `presentForReissue` (R14a, amalit-registry#21; plan R14 step 2): a joined server presents what it holds, and the registry checks and
 * NOTES. It issues nothing: the thief could forge any receipt (R14b judges, issues and closes).
 *
 * One transaction. The run row is read `FOR SHARE` first (Riana's P3-2): `judgeReissue` takes it `FOR UPDATE`, so a present cannot insert a
 * note after the judge read the notes (the judging closes the window: a `held` after it is the judged phase's, never a note), and a
 * server's own calls are serialised by an advisory lock, so a list it sends beside its `done` cannot slip in. No run is `REISSUE_CLOSED`. The phase `judged` (R14b, amalit-registry#22) is {@link presentJudged}, at the end.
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
 * holds more names than the cap presents all of them. An invalid name, a list over 100, or a `gone` or `orphaned` list from a server that
 * sent `done` is `BAD_REQUEST` for the whole call. After `done`, `held` is still taken until the judging, but only under the run's NEW key
 * (#22 point 4; {@link noteHeld}). Each such refusal is counted per server in `operator_events` (a code, no name, no list), outside the
 * refused transaction.
 *
 * The digest of a user's id is made in this process with the run's data key (decrypted for this call only, zeroed after): U4 and U5, no
 * name, id, digest or receipt in a log or an error.
 */
import { decodeProtectedHeader } from 'jose';
import { verifyReceipt, type ReceiptClaims, type RegistryKeyView } from '@amalit/registry-client';
import type { Prisma, PrismaClient } from '../generated/prisma/index.js';
import { idDigest, type DigestKeyVault } from './digestKey.js';
import { RegistryError } from './errors.js';
import { signReceipt } from './receipt.js';
import { recordOperatorEvent } from './recordOperatorEvent.js';
import type { DigestSigner } from './signer.js';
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
  /** R14b: the host's receipt signer, which issues in the judged phase. It must be the run's NEW key (a restarted host), else `INTERNAL`. */
  signer?: DigestSigner | Promise<DigestSigner>;
}

export interface PresentInput {
  caller: { serverId: string };
  held?: string[];
  gone?: string[];
  orphaned?: string[];
  done?: boolean;
  /** R14b, judged phase only: old-key receipts the caller stores for accounts it RECEIVED by link, up to {@link MAX_LIST}. */
  linked?: string[];
  /** R14b, judged phase only: the caller's `linked` answers are complete (none is `pending`). */
  linkedDone?: boolean;
}

/** `REISSUE_CLOSED` (judged phase only, Bo 8256415278): a good receipt under another key than the exposed one; the noting window is closed. */
export type RefusalCode = 'RECEIPT_INVALID' | 'NOT_HOLDER' | 'RECEIPT_STALE' | 'REISSUE_CLOSED';
/**
 * One `held` receipt's answer. Presenting: `noted`, or `refused` with a code. Judged (R14b): `issued` with the new receipt; `review` (the
 * name is under the operator's review); `refused` with no code (the operator refused it); or `refused` with a code, as in presenting
 * (`RECEIPT_INVALID` also for a receipt that matches no note).
 */
export type HeldResult =
  | { status: 'noted' }
  | { status: 'refused'; code: RefusalCode }
  | { status: 'issued'; receipt: string }
  | { status: 'review' }
  | { status: 'refused' };
/** One `linked` receipt's answer (R14b). `invalid` and `refuse` never meet: an invalid receipt is never the operator's `refuse` (Ruth's L1). */
export type LinkedResult = { status: 'matches' | 'pending' | 'review' | 'keep' | 'refuse' } | { status: 'invalid'; code: 'RECEIPT_INVALID' };
export interface PresentResult {
  held?: HeldResult[];
  linked?: LinkedResult[];
  done: boolean;
  /** R14b: in the judged phase only, whether the caller has sent `linkedDone`. */
  linkedDone?: boolean;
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
      // Chip's N3, Baloo: the update-then-insert below has no unique index to lean on (a row is per run, and the run is not a column), so two
      // first refusals of one server and code at once could each insert. A transaction advisory lock on the pair serialises them: the second
      // waits, then its update finds the first's row. No migration, so the previous image runs against this one.
      await deps.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'reissue-refused\n' + input.caller.serverId + '\n' + code}, 0))`;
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
  const { held = [], gone = [], orphaned = [], linked = [] } = input;
  const run = (await tx.$queryRaw<RunRow[]>`SELECT old_kid, new_kid, digest_key, phase FROM reissue_runs FOR SHARE`)[0];
  if (!run) throw new RegistryError('REISSUE_CLOSED');
  // After the run is known: a long list outside a reissue is `REISSUE_CLOSED`, not `BAD_REQUEST`.
  if (held.length > MAX_LIST || gone.length > MAX_LIST || orphaned.length > MAX_LIST || linked.length > MAX_LIST) throw new RegistryError('BAD_REQUEST');
  const server = input.caller.serverId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reissue:${server}`}, 0))`;
  if (run.phase === 'judged') return presentJudged(tx, deps, run, server, input);
  if (run.phase !== 'presenting') throw new RegistryError('REISSUE_CLOSED');
  // `linked` and `linkedDone` belong to the judged phase (the delta: "`linked` while presenting is BAD_REQUEST").
  if (input.linked !== undefined || input.linkedDone !== undefined) throw new RegistryError('BAD_REQUEST');
  const alreadyDone = (await tx.reissueDone.count({ where: { serverId: server } })) > 0;
  // After `done`, only `held` stays open, and only for receipts under the run's NEW key (#22 point 4: Bo 8255032959, Riana 8255024760):
  // a name claimed during the run is noted before the judging. `gone` and `orphaned` are what `done` closes.
  if (alreadyDone && (gone.length > 0 || orphaned.length > 0)) throw new RegistryError('BAD_REQUEST');

  // Names first, whole call: one invalid name refuses everything before any note is written.
  for (const name of [...gone, ...orphaned]) if (validateRootName(name) === 'invalid') throw new RegistryError('BAD_REQUEST');

  const out: PresentResult = { done: alreadyDone };
  if (input.held !== undefined) out.held = await noteHeld(tx, deps, run, server, held, alreadyDone);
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

/**
 * The keys a receipt may be checked against during a run, for ONE verifier (Riana's P2-4) with a wider view (Victor's FIT item 2, Bo and
 * Riana's answer): the run's `old_kid` (the exposed key, shown as `verify_only` so the shared check accepts it here and nowhere else), and
 * every `verify_only` or `current` key (an older key still valid, or the new one). A real receipt under an older key must be noted too, or a
 * forged one for the same name would come out uncontested in R14b. `revoked`, `reissue_only` (other than this run's) and unknown keys are
 * not in the view: `RECEIPT_INVALID`. The view never leaves this module.
 */
async function runKeyView(tx: Prisma.TransactionClient, run: RunRow): Promise<RegistryKeyView[]> {
  return (await tx.registryKey.findMany({ where: { OR: [{ kid: run.old_kid }, { state: { in: ['verify_only', 'current'] } }] } })).map((k) => ({
    kid: k.kid,
    publicJwk: k.publicJwk as RegistryKeyView['publicJwk'],
    state: k.kid === run.old_kid ? ('verify_only' as const) : (k.state as 'verify_only' | 'current'),
  }));
}

interface Checked {
  claims: ReceiptClaims;
  /** The receipt was signed by the run's `old_kid`, the exposed key. */
  exposed: boolean;
  kid: string | undefined;
}

async function verifyInRun(receipt: string, view: RegistryKeyView[], issuer: string, run: RunRow): Promise<Checked | null> {
  try {
    const claims = await verifyReceipt(receipt, view, { issuer });
    const { kid } = decodeProtectedHeader(receipt);
    return { claims, exposed: kid === run.old_kid, kid };
  } catch {
    return null;
  }
}

/** The three checks of a `held` receipt, in order: a signature by a key of the view, the name `active`, the caller the holder. */
async function checkHeld(tx: Prisma.TransactionClient, view: RegistryKeyView[], issuer: string, run: RunRow, server: string, receipt: string): Promise<Checked | RefusalCode> {
  const checked = await verifyInRun(receipt, view, issuer, run);
  if (checked === null) return 'RECEIPT_INVALID';
  const active = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM handles WHERE name = ${checked.claims.name} AND state = 'active'`;
  if (active.length === 0) return 'RECEIPT_STALE';
  if (checked.claims.holder.server !== server) return 'NOT_HOLDER';
  return checked;
}

/** The digest key, decrypted at most once per call and zeroed by the caller's `finally`. */
class KeyOnce {
  private key: Uint8Array | undefined;
  constructor(private readonly vault: DigestKeyVault, private readonly run: RunRow) {}
  async digest(claims: ReceiptClaims): Promise<Buffer | null> {
    if (claims.kind !== 'user') return null;
    this.key ??= await this.vault.decrypt(this.run.digest_key, { run: this.run.new_kid });
    return idDigest(this.key, claims.sub!);
  }
  zero(): void {
    this.key?.fill(0);
  }
}

/**
 * Notes each `held` receipt. After the caller's `done` (`newKeyOnly`), only a receipt under the run's new key is noted: a good receipt
 * under the exposed or an older key is `REISSUE_CLOSED` for that item (Bo 8256415278: a good receipt is never answered `RECEIPT_INVALID`),
 * an unknown key or a bad receipt `RECEIPT_INVALID`. What is noted is real evidence of a holder (the thief cannot sign with the new key),
 * with `exposed` false. No event is written per such note (Victor 8255084259: its time would tell when a name was taken); the judging counts them.
 */
async function noteHeld(tx: Prisma.TransactionClient, deps: PresentDeps, run: RunRow, server: string, held: string[], newKeyOnly: boolean): Promise<HeldResult[]> {
  const view = await runKeyView(tx, run);
  const key = new KeyOnce(deps.vault, run);
  const results: HeldResult[] = [];
  try {
    for (const receipt of held) {
      const checked = await checkHeld(tx, view, deps.issuer, run, server, receipt);
      if (typeof checked === 'string') {
        results.push({ status: 'refused', code: checked });
        continue;
      }
      const { claims, exposed, kid } = checked;
      if (newKeyOnly && kid !== run.new_kid) {
        results.push({ status: 'refused', code: 'REISSUE_CLOSED' });
        continue;
      }
      const digest = await key.digest(claims);
      await tx.$executeRaw`
        INSERT INTO reissue_notes (name, server_id, kind, id_digest, receipt_kind, exposed)
        VALUES (${claims.name}, ${server}, 'held', ${digest}, ${claims.kind}, ${exposed})
        ON CONFLICT (name, server_id, kind, COALESCE(id_digest, ''::bytea), exposed) DO NOTHING`;
      const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM reissue_notes WHERE server_id = ${server} AND kind = 'held' AND name = ${claims.name}`;
      if (n > BigInt(MAX_HELD_NOTES_PER_NAME)) throw new RegistryError('REISSUE_NOTE_LIMIT');
      results.push({ status: 'noted' });
    }
  } finally {
    key.zero();
  }
  return results;
}

/**
 * The judged phase (R14b, amalit-registry#22; plan R14 step 4 and the delta "`linked` in the judged phase"). `gone`, `orphaned` and `done`
 * are `BAD_REQUEST` here.
 *
 * `held`: the same three checks as when presenting; then, only for a receipt under the EXPOSED key, the caller's own exposed `held` note
 * with the receipt's name and digest (an org receipt: the name, the kind `org` and no digest). A receipt under another key (the new one, or
 * an older one still valid) is `refused` `REISSUE_CLOSED` for that item (Bo 8256415278): it is still good, so there is nothing to replace,
 * and the judging closed the window in which it would have been noted; never `RECEIPT_INVALID`, which would tell the server to drop it. No note: `refused` `RECEIPT_INVALID`. `clean` or `settled`: a new receipt with the SAME `name`,
 * `kind`, `sub` and `holder`, signed by this host's signer, which must be the run's new key (`INTERNAL` otherwise: a host that has not
 * restarted issues nothing). `review` (or a note never judged): `review`. `refused`: `refused`, no code. Each ask signs anew and nothing is
 * stored about what was issued.
 *
 * `linked` (QAIN = narrow): each receipt is checked under the old key only (else `invalid`, never `refuse`: Ruth's L1), and for a name
 * that is `active` (else `invalid`, nothing stored: amalit-registry#144); then the HOLDER's
 * notes are looked for: kind `held`, the receipt's name, the receipt's holder as server, the same digest (an org receipt: no digest on either,
 * L4), under whatever key (Victor's FIT on #141: name, id and holder are the same, so the account is genuine). One of them `clean` or
 * `settled`: `matches`, nothing stored. Else one still under review: `pending`, nothing stored. Anything else is a mismatch: one
 * `linked` note per name and caller (verdict `review`, inserted once), and the answer is that note's verdict: `review`, `keep` or `refuse`.
 * This is the only row `linked` writes. A server's `linked` notes are capped by `maxNotesPerServer` (amalit-registry#144: its own `linked`
 * notes only; `REISSUE_NOTE_LIMIT` past it, the whole call rolled back).
 *
 * `linkedDone: true` is recorded beside `done` (Bo's point 5); `reissue-close` waits for it from every joined server.
 */
async function presentJudged(tx: Prisma.TransactionClient, deps: PresentDeps, run: RunRow, server: string, input: PresentInput): Promise<PresentResult> {
  if (input.gone !== undefined || input.orphaned !== undefined || input.done !== undefined) throw new RegistryError('BAD_REQUEST');
  const out: PresentResult = { done: (await tx.reissueDone.count({ where: { serverId: server } })) > 0, linkedDone: false };
  const view = await runKeyView(tx, run);
  const key = new KeyOnce(deps.vault, run);
  try {
    if (input.held !== undefined) {
      let signer: DigestSigner | undefined;
      out.held = [];
      for (const receipt of input.held) {
        const checked = await checkHeld(tx, view, deps.issuer, run, server, receipt);
        if (typeof checked === 'string') {
          out.held.push({ status: 'refused', code: checked });
          continue;
        }
        const { claims, exposed } = checked;
        if (!exposed) {
          out.held.push({ status: 'refused', code: 'REISSUE_CLOSED' });
          continue;
        }
        const verdict = await heldVerdict(tx, claims.name, server, claims.kind, await key.digest(claims));
        if (verdict === undefined) out.held.push({ status: 'refused', code: 'RECEIPT_INVALID' });
        else if (verdict === 'clean' || verdict === 'settled') {
          signer ??= await newKeySigner(deps, run);
          const fresh = await signReceipt(signer, deps.issuer, {
            name: claims.name,
            kind: claims.kind,
            ...(claims.kind === 'user' ? { sub: claims.sub! } : {}),
            holder: { server: claims.holder.server, kid: claims.holder.kid },
          });
          out.held.push({ status: 'issued', receipt: fresh });
        } else if (verdict === 'refused') out.held.push({ status: 'refused' });
        else out.held.push({ status: 'review' });
      }
    }
    if (input.linked !== undefined) {
      // A `linked` receipt is one under the exposed key (a server presents only those): the old key alone, as the delta says.
      const oldOnly = view.filter((k) => k.kid === run.old_kid);
      out.linked = [];
      for (const receipt of input.linked) out.linked.push(await answerLinked(tx, oldOnly, deps.issuer, run, key, server, receipt));
      // The cap of #140's `gone` and `orphaned` notes, applied to `linked` (amalit-registry#144): this server's `linked` notes only, so
      // another server's notes and its own presenting-phase notes never count against it. Past it the whole call is refused and rolled back.
      if (out.linked.some((r) => r.status !== 'invalid' && r.status !== 'matches' && r.status !== 'pending')) {
        const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM reissue_notes WHERE server_id = ${server} AND kind = 'linked'`;
        if (n > BigInt(deps.maxNotesPerServer)) throw new RegistryError('REISSUE_NOTE_LIMIT');
      }
    }
  } finally {
    key.zero();
  }
  if (input.linkedDone === true) await tx.$executeRaw`INSERT INTO reissue_linked_done (server_id) VALUES (${server}) ON CONFLICT (server_id) DO NOTHING`;
  out.linkedDone = (await tx.reissueLinkedDone.count({ where: { serverId: server } })) > 0;
  return out;
}

/** The verdict of `server`'s EXPOSED held note for the name and id (the only kind that is issued anew), `undefined` when there is none. A note never judged reads as `review`. */
async function heldVerdict(tx: Prisma.TransactionClient, name: string, server: string, kind: 'user' | 'org', digest: Buffer | null): Promise<string | undefined> {
  const rows = await tx.$queryRaw<{ verdict: string | null }[]>`
    SELECT verdict FROM reissue_notes
    WHERE kind = 'held' AND exposed AND name = ${name} AND server_id = ${server} AND receipt_kind = ${kind}
      AND COALESCE(id_digest, ''::bytea) = COALESCE(${digest}::bytea, ''::bytea)`;
  if (rows.length === 0) return undefined;
  return rows[0]!.verdict ?? 'review';
}

/**
 * The holder's standing for a `linked` receipt: its held notes for the name and id under ANY key. `matches` when one is `clean` or
 * `settled`, `pending` when none is but one is under review (or never judged), `undefined` otherwise (none, or all refused).
 */
async function holderStanding(tx: Prisma.TransactionClient, name: string, holder: string, kind: 'user' | 'org', digest: Buffer | null): Promise<'matches' | 'pending' | undefined> {
  const rows = await tx.$queryRaw<{ verdict: string | null }[]>`
    SELECT verdict FROM reissue_notes
    WHERE kind = 'held' AND name = ${name} AND server_id = ${holder} AND receipt_kind = ${kind}
      AND COALESCE(id_digest, ''::bytea) = COALESCE(${digest}::bytea, ''::bytea)`;
  if (rows.some((r) => r.verdict === 'clean' || r.verdict === 'settled')) return 'matches';
  if (rows.some((r) => r.verdict === null || r.verdict === 'review')) return 'pending';
  return undefined;
}

async function answerLinked(tx: Prisma.TransactionClient, view: RegistryKeyView[], issuer: string, run: RunRow, key: KeyOnce, server: string, receipt: string): Promise<LinkedResult> {
  const checked = await verifyInRun(receipt, view, issuer, run);
  if (checked === null) return { status: 'invalid', code: 'RECEIPT_INVALID' };
  const { claims } = checked;
  // A name that is not `active` needs no review and may not be used to fill the table (Riana's P2-5 for `gone` and `orphaned`, applied to
  // `linked` by amalit-registry#144): `invalid`, nothing stored. Its account has no name to keep, so the server dropping it loses nothing.
  const active = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM handles WHERE name = ${claims.name} AND state = 'active'`;
  if (active.length === 0) return { status: 'invalid', code: 'RECEIPT_INVALID' };
  const digest = await key.digest(claims);
  const holder = await holderStanding(tx, claims.name, claims.holder.server, claims.kind, digest);
  if (holder !== undefined) return { status: holder };
  // A mismatch: no holder note, another id or holder, or the holder's note refused. One `linked` note per name and caller.
  await tx.$executeRaw`
    INSERT INTO reissue_notes (name, server_id, kind, id_digest, receipt_kind, verdict, reasons)
    VALUES (${claims.name}, ${server}, 'linked', ${digest}, ${claims.kind}, 'review', ARRAY['linked-mismatch']::TEXT[])
    ON CONFLICT (name, server_id) WHERE kind = 'linked' DO NOTHING`;
  const [note] = await tx.$queryRaw<{ verdict: string }[]>`SELECT verdict FROM reissue_notes WHERE kind = 'linked' AND name = ${claims.name} AND server_id = ${server}`;
  if (note?.verdict === 'keep') return { status: 'keep' };
  if (note?.verdict === 'refused') return { status: 'refuse' };
  return { status: 'review' };
}

async function newKeySigner(deps: PresentDeps, run: RunRow): Promise<DigestSigner> {
  if (deps.signer === undefined) throw new RegistryError('INTERNAL');
  const signer = await deps.signer;
  if (signer.kid !== run.new_kid) throw new RegistryError('INTERNAL');
  return signer;
}
