/**
 * The mains of the six server scripts (R3a). Each runs ONE operation and ONE operator event in the SAME transaction (a refusal
 * rolls both back, so a failed script writes no event and changes nothing). `targetKind: 'server'`, `target: <server id>`. U10: no
 * command takes a name and an id together (`--name` of server-add is the server's display name, beside its server id, which is
 * not a person's id). A script of R3a prints neither a key nor a thumbprint nor an identity id.
 */
import { readFileSync } from 'node:fs';
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import { addServer } from '../lib/addServer.js';
import { approveServer } from '../lib/approveServer.js';
import { suspendServer } from '../lib/suspendServer.js';
import { liftServerSuspension } from '../lib/liftServerSuspension.js';
import { revokeServer } from '../lib/revokeServer.js';
import { setServer, type ServerSettings } from '../lib/setServer.js';
import type { Prisma } from '../generated/prisma/index.js';
import type { AdminContext } from './runAdmin.js';

const text = (ctx: AdminContext, key: string): string => {
  const v = ctx.args[key];
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};
const optional = (ctx: AdminContext, key: string): string | undefined => {
  const v = ctx.args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};

/** The operation and its one event, in one transaction. `timeoutMs` is raised for a revoke (many identities). */
async function run(ctx: AdminContext, action: string, target: string, op: (tx: Prisma.TransactionClient) => Promise<void>, detail?: Record<string, string>, timeoutMs = 10_000): Promise<void> {
  await ctx.db.$transaction(
    async (tx) => {
      await op(tx);
      await recordOperatorEvent(tx, { actor: ctx.actor, action, targetKind: 'server', target, ...(detail ? { detail } : {}) });
    },
    { timeout: timeoutMs, maxWait: timeoutMs },
  );
}

export async function serverAdd(ctx: AdminContext): Promise<void> {
  const id = text(ctx, 'id');
  const input = {
    id,
    displayName: text(ctx, 'name'),
    baseUrl: text(ctx, 'url'),
    region: text(ctx, 'region'),
    prefixCode: text(ctx, 'prefix-code'),
    pushUrl: optional(ctx, 'push-url'),
    note: optional(ctx, 'note'),
  };
  const file = text(ctx, 'public-jwk');
  let publicJwk: unknown;
  try {
    publicJwk = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new OperatorError('key-invalid');
  }
  await run(ctx, 'server-add', id, (tx) => addServer(tx, { ...input, publicJwk }));
}

export async function serverApprove(ctx: AdminContext): Promise<void> {
  const id = text(ctx, 'id');
  await run(ctx, 'server-approve', id, (tx) => approveServer(tx, id));
}

export async function serverSuspend(ctx: AdminContext): Promise<void> {
  const id = text(ctx, 'id');
  await run(ctx, 'server-suspend', id, (tx) => suspendServer(tx, id));
}

export async function serverUnsuspend(ctx: AdminContext): Promise<void> {
  const id = text(ctx, 'id');
  await run(ctx, 'server-unsuspend', id, (tx) => liftServerSuspension(tx, id));
}

export async function serverRevoke(ctx: AdminContext): Promise<void> {
  const id = text(ctx, 'id');
  if (ctx.args.confirm !== id) throw new OperatorError('confirm-mismatch');
  await run(ctx, 'server-revoke', id, (tx) => revokeServer(tx, id), undefined, 300_000);
}

const FLAGS: Record<string, keyof ServerSettings> = {
  listed: 'listed',
  'can-suspend': 'canSuspend',
  'can-claim-platform-roots': 'canClaimPlatformRoots',
  'claim-limit-per-day': 'claimLimitPerDay',
  'push-url': 'pushUrl',
  name: 'displayName',
  region: 'region',
};

export async function serverSet(ctx: AdminContext): Promise<void> {
  const id = text(ctx, 'id');
  const changes: Record<string, unknown> = {};
  for (const [flag, value] of Object.entries(ctx.args)) {
    if (flag === 'id' || flag === 'actor') continue;
    const key = FLAGS[flag];
    if (key === undefined) throw new OperatorError('setting-unknown');
    if (typeof value !== 'string') throw new OperatorError('setting-invalid');
    if (key === 'listed' || key === 'canSuspend' || key === 'canClaimPlatformRoots') {
      if (value !== 'true' && value !== 'false') throw new OperatorError('setting-invalid');
      changes[key] = value === 'true';
    } else if (key === 'claimLimitPerDay') {
      if (!/^\d{1,9}$/.test(value)) throw new OperatorError('setting-invalid');
      changes[key] = Number(value);
    } else {
      changes[key] = value;
    }
  }
  // The event names the fields changed, never their values.
  await run(ctx, 'server-set', id, (tx) => setServer(tx, id, changes as ServerSettings), { fields: Object.keys(changes).sort().join(',') });
}
