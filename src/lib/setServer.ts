/**
 * `setServer`: changes the settings of a server in ANY state. The type offers only `listed`, `canSuspend`, `canClaimPlatformRoots`, `claimLimitPerDay`,
 * `pushUrl`, `displayName` and `region`; it can never change `handle_prefix`, `id`, `base_url` or `state`, and any other key (a
 * script or a cast can send one) is refused with `setting-unknown`, before anything is written.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { normalisePushUrl, stateOfServer } from './serverInput.js';

export interface ServerSettings {
  listed?: boolean;
  canSuspend?: boolean;
  canClaimPlatformRoots?: boolean;
  claimLimitPerDay?: number;
  pushUrl?: string;
  displayName?: string;
  region?: string;
}

export const SERVER_SETTING_KEYS = ['listed', 'canSuspend', 'canClaimPlatformRoots', 'claimLimitPerDay', 'pushUrl', 'displayName', 'region'] as const;

export async function setServer(tx: Prisma.TransactionClient, id: string, changes: ServerSettings): Promise<void> {
  const given = Object.keys(changes);
  if (given.some((k) => !(SERVER_SETTING_KEYS as readonly string[]).includes(k))) throw new OperatorError('setting-unknown');
  if (given.length === 0) throw new OperatorError('nothing-to-set');
  const c = changes as Record<string, unknown>;
  const bool = (v: unknown): boolean => { if (typeof v !== 'boolean') throw new OperatorError('setting-invalid'); return v; };
  const text = (v: unknown): string => { if (typeof v !== 'string' || v.trim() === '') throw new OperatorError('setting-invalid'); return v; };
  const data: Prisma.ServerUpdateInput = {};
  if ('listed' in c) data.listed = bool(c.listed);
  if ('canSuspend' in c) data.canSuspend = bool(c.canSuspend);
  if ('canClaimPlatformRoots' in c) data.canClaimPlatformRoots = bool(c.canClaimPlatformRoots);
  if ('claimLimitPerDay' in c) {
    if (typeof c.claimLimitPerDay !== 'number' || !Number.isInteger(c.claimLimitPerDay) || c.claimLimitPerDay < 0) throw new OperatorError('setting-invalid');
    data.claimLimitPerDay = c.claimLimitPerDay;
  }
  if ('pushUrl' in c) { data.pushUrl = normalisePushUrl(text(c.pushUrl)); }
  if ('displayName' in c) data.displayName = text(c.displayName);
  if ('region' in c) data.region = text(c.region);
  let changed: { count: number };
  try {
    changed = await tx.server.updateMany({ where: { id }, data });
  } catch (err) {
    // Another server holds the one place (the partial unique index `servers_one_platform_claimant`, which Prisma reports as P2002): a reason word, never the other server's id (U5).
    if (data.canClaimPlatformRoots === true && (err as { code?: unknown }).code === 'P2002') throw new OperatorError('platform-claimant-exists');
    throw err;
  }
  if (changed.count !== 1) await stateOfServer(tx, id);
}
