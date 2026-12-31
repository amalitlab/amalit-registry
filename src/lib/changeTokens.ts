/**
 * The change tokens (R8b, amalit-registry#14, B7, U12): `get(change)` returns the token for a change, and signs it only the first time
 * it is asked for, so the KMS signs ONCE PER CHANGE however many servers get it, however often a failing server is retried, and
 * whichever host runs the push.
 *
 * Three layers, in the order they are tried: the signing already under way in this process (`inFlight`, so three loops that ask for
 * one change at once cause one signature); the newest {@link DEFAULT_CAPACITY} tokens in memory; and the `change_tokens` table
 * (Ruth's P3), which holds every token ever signed. The table is what keeps the promise past the cache and across a takeover: a
 * server lifted after a long suspension, or a new host, reads old tokens and signs nothing, and a server that answers 503 for a day
 * costs the KMS nothing. The issue's "tokens are not stored in the database" is changed on purpose; the row holds nothing the feed
 * row does not, since the token is that row signed.
 *
 * Two hosts may sign the same change at the same time (a takeover): both insert with `ON CONFLICT DO NOTHING`, and both return the
 * token that was stored first, so the one change has one token from then on. Both would verify; the registry never compares tokens.
 * A signing failure is thrown and nothing is stored or cached: it is the registry's own failure, not a server's (Victor's delta 2).
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { signChange, signNoop, type ChangeInput } from './signChange.js';
import type { DigestSigner } from './signer.js';

export const DEFAULT_CAPACITY = 10_000;

export class ChangeTokens {
  private readonly memory = new Map<number, string>();
  private readonly inFlight = new Map<number, Promise<string>>();
  private readonly capacity: number;

  constructor(private readonly deps: { db: PrismaClient; signer: DigestSigner; issuer: string; capacity?: number }) {
    this.capacity = deps.capacity ?? DEFAULT_CAPACITY;
  }

  get(change: ChangeInput): Promise<string> {
    const cached = this.memory.get(change.seq);
    if (cached !== undefined) return Promise.resolve(cached);
    let pending = this.inFlight.get(change.seq);
    if (!pending) {
      pending = this.load(change).finally(() => this.inFlight.delete(change.seq));
      this.inFlight.set(change.seq, pending);
    }
    return pending;
  }

  /** A no-op token, signed now under the host's own (current) key: it bypasses the memory and the table by design (see {@link signNoop}). */
  noop(seq: number): Promise<string> {
    return signNoop(this.deps.signer, this.deps.issuer, seq);
  }

  private async load(change: ChangeInput): Promise<string> {
    const { db } = this.deps;
    const stored = await db.$queryRaw<{ token: string }[]>`SELECT token FROM change_tokens WHERE seq = ${change.seq}`;
    let token = stored[0]?.token;
    if (token === undefined) {
      const signed = await signChange(this.deps.signer, this.deps.issuer, change);
      await db.$executeRaw`INSERT INTO change_tokens (seq, token) VALUES (${change.seq}, ${signed}) ON CONFLICT (seq) DO NOTHING`;
      // The token that was stored first wins, so a change has one token even when two hosts signed it at once.
      token = (await db.$queryRaw<{ token: string }[]>`SELECT token FROM change_tokens WHERE seq = ${change.seq}`)[0]?.token ?? signed;
    }
    this.remember(change.seq, token);
    return token;
  }

  private remember(seq: number, token: string): void {
    this.memory.set(seq, token);
    // The oldest insertion goes first: the newest changes are the ones asked for again.
    while (this.memory.size > this.capacity) this.memory.delete(this.memory.keys().next().value as number);
  }
}
