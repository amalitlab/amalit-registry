/**
 * The preflight of the platform-name reservation (amalit-registry#152, widened by #165 to every name with `.amalit.` inside it): every row of `handles` whose name the reservation now refuses
 * ({@link isPlatformReservedName}), with its state, so that none is broken silently. READ ONLY: it writes nothing and changes no row; the
 * reservation refuses new claims and removes no holding, so a name listed here as `active`, `pending` or `retired` keeps answering as it does.
 *
 * Run it on a disposable copy. On a production registry it needs its own register row.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { PLATFORM_FIXED_NAMES, PLATFORM_HOLDER_LIKE_PATTERNS } from './platformNames.js';

export interface PlatformNameHolder {
  name: string;
  state: string;
}

export async function platformNameHolders(db: Prisma.TransactionClient): Promise<PlatformNameHolder[]> {
  return db.$queryRaw<PlatformNameHolder[]>`
    SELECT name, state::text AS state FROM handles
    WHERE lower(name) LIKE ANY(${[...PLATFORM_HOLDER_LIKE_PATTERNS]}::text[]) OR lower(name) = ANY(${[...PLATFORM_FIXED_NAMES]}::text[])
    ORDER BY name`;
}
