/**
 * `raiseFeed` (R12b, amalit-registry#127): after a restore the feed number goes back (the restore takes `feed_state.last_seq` from 50
 * to 40, and changes 41 to 50 are lost). A suspension the operator re-applies then gets 41, a number a server at 50 has already
 * passed, and `seqStep` answers `skip` for it: it is never applied. So before anything is re-applied the operator raises `last_seq`
 * past the highest position any server holds (the runbook: the highest reported position plus 1,000,000, which also covers a server that
 * did not answer), and the next change gets a number above every position.
 *
 * It only moves UP: a number at or below the current one is refused (`feed-not-raised`). The feed row is locked FOR UPDATE, as
 * `refreshIdentityState` locks it to take the next number, so a raise and a change are serialised and no number is used twice; the lock
 * order (the feed row last) is the feed's own. Two limits guard a typo that could not be undone, because nothing moves the number down:
 * one raise is at most {@link MAX_FEED_RAISE} (it can be run again), and the number never passes {@link MAX_FEED_NUMBER}, far under the
 * largest integer a token can carry.
 *
 * The numbers between the old end and the raised one are never issued. A server accepts that: `seqStep` judges a PUSHED change (a gap
 * makes it pull the feed), and a PULLED answer is complete, applied in order whatever numbers are missing (amalit-server#8929). Nothing is
 * written to `identity_changes` here (`refreshIdentityState` is its one writer); only `last_seq` moves.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';

/** The most one run may raise the feed by. */
export const MAX_FEED_RAISE = 1_000_000_000;
/** The feed number never passes this (a token carries a safe integer; this leaves room). */
export const MAX_FEED_NUMBER = 1_000_000_000_000_000;

export async function raiseFeed(tx: Prisma.TransactionClient, to: number): Promise<{ from: number; to: number }> {
  if (!Number.isSafeInteger(to) || to < 1) throw new RegistryError('BAD_REQUEST');
  const [{ last_seq }] = await tx.$queryRaw<{ last_seq: bigint }[]>`SELECT last_seq FROM feed_state WHERE id = 1 FOR UPDATE`;
  const from = Number(last_seq);
  if (to <= from) throw new OperatorError('feed-not-raised');
  if (to - from > MAX_FEED_RAISE || to > MAX_FEED_NUMBER) throw new OperatorError('feed-raise-too-far');
  await tx.$executeRaw`UPDATE feed_state SET last_seq = ${to}::bigint WHERE id = 1`;
  return { from, to };
}
