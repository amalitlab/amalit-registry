/**
 * The identity pool and the first boot's padding (R5b, U3, B6).
 *
 * {@link seedIdentities} makes the registry's first 1,024 ids, once, under `pg_advisory_xact_lock` with the check and the insert in
 * ONE transaction: a host that boots at the same time WAITS for the lock (it does not skip, as `withLock` does), finds the table
 * full and adds nothing. No host mints its own batch before its seed has returned ({@link startIdentities}), so two hosts that boot
 * together cannot leave the table with a few hundred ids: the promise counts on "at least about 1,000" from the first day
 * (D-2026-12-25-010). These 1,024 rows are padding and are never handed out (a choice of R5b; the plan only says "the first boot mints
 * 1,024 ids").
 *
 * {@link IdentityPool} keeps one batch of ids in memory, SHUFFLED, and hands them out one at a time. Below 64 left it mints a new
 * batch in the background; when it is empty, `take` waits for a mint, and an id comes out only after the whole new batch is committed
 * and shuffled. Ids lost at a restart stay unused `active` rows. A failed insert hands out nothing.
 */
import { randomBytes, randomInt } from 'node:crypto';
import type { PrismaClient } from '../generated/prisma/index.js';
import { reportError } from './errorReport.js';
import { BATCH_SIZE, mintIdentityBatch } from './mintIdentityBatch.js';
import { lockKey } from './withLock.js';

export const SEED_IDS = 1024;
const LOW_WATER = 64;
const SEED_LOCK = lockKey('identity-seed');

export async function seedIdentities(db: PrismaClient): Promise<void> {
  await db.$transaction(
    async (tx) => {
      // A transaction lock that WAITS: the second boot comes here after the first has committed, and sees its rows.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SEED_LOCK}::bigint)`;
      const [row] = await tx.$queryRaw<{ any: boolean }[]>`SELECT EXISTS (SELECT 1 FROM identities) AS any`;
      if (row?.any) return;
      const ids = Array.from({ length: SEED_IDS }, () => randomBytes(16).toString('hex'));
      await tx.$executeRaw`INSERT INTO identities (id) SELECT unnest(${ids}::text[])`;
    },
    { maxWait: 60_000, timeout: 60_000 },
  );
}

export interface PoolOptions {
  batchSize?: number;
  /** A new batch is minted when fewer than this many ids are left. */
  low?: number;
  /** For tests: how a batch is made. */
  mint?: (db: PrismaClient, size: number) => Promise<string[]>;
}

/** A Fisher-Yates shuffle with the platform's CSPRNG. */
function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

export class IdentityPool {
  private ids: string[] = [];
  private minting: Promise<void> | null = null;
  private readonly batchSize: number;
  private readonly low: number;
  private readonly mint: (db: PrismaClient, size: number) => Promise<string[]>;

  constructor(
    private readonly db: PrismaClient,
    opts: PoolOptions = {},
  ) {
    this.batchSize = opts.batchSize ?? BATCH_SIZE;
    this.low = opts.low ?? LOW_WATER;
    this.mint = opts.mint ?? mintIdentityBatch;
  }

  size(): number {
    return this.ids.length;
  }

  /** Mints the first batch: the boot waits for it before the port opens. */
  async init(): Promise<void> {
    await this.refill();
  }

  /** One mint at a time; every caller that comes while one runs waits for that one. */
  private refill(): Promise<void> {
    if (!this.minting) {
      const run = (async () => {
        const batch = await this.mint(this.db, this.batchSize); // committed ...
        this.ids = shuffle([...this.ids, ...batch]); // ... and shuffled together with what was left, before the first id of it is handed out
      })();
      this.minting = run.finally(() => {
        this.minting = null;
      });
    }
    return this.minting;
  }

  /** An id nobody was given: from memory; waits for a mint when the pool is empty, and rejects when that mint fails. */
  async take(): Promise<string> {
    while (this.ids.length === 0) await this.refill();
    const id = this.ids.pop()!;
    // Below the low-water mark a mint starts in the background; a failure is reported and the pool goes on with what it has.
    if (this.ids.length < this.low && !this.minting) void this.refill().catch((err: unknown) => reportError(err));
    return id;
  }
}

/** One boot: the padding first (waiting for the lock), then this host's pool and its first batch. */
export async function startIdentities(db: PrismaClient, opts: PoolOptions = {}): Promise<IdentityPool> {
  await seedIdentities(db);
  const pool = new IdentityPool(db, opts);
  await pool.init();
  return pool;
}
