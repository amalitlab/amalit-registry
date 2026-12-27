/**
 * The mains of the three R3b scripts (amalit-registry#6). Each runs ONE operation and ONE operator event in the SAME transaction
 * (a refusal rolls both back: a failed script writes no event and changes nothing). U10: no command takes a name and an id
 * together; `suspension-lift` takes a server id and an identity id, and the identity id is NOT written into the event.
 * Printed: `ok`, and for `server-key-replace` one line per kid still `active` (`active <kid> created <date>`) and one per kid left
 * `retired` (`retired <kid> created <date> retired <date>`; dates are for recognising a key, never for judging its age), so a second key a thief added shows, and a key it added and retired. A refusal `key-unnamed` (an active or
 * retired key named in none of --revoke, --retire, --keep) prints the same lines for the keys left unnamed. A kid is a public thumbprint, never a key.
 */
import { readFileSync } from 'node:fs';
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { keyLine } from '../lib/keyLine.js';
import { recordOperatorEvent, type OperatorEvent } from '../lib/recordOperatorEvent.js';
import { replaceServerKeys } from '../lib/replaceServerKeys.js';
import { revokeServerKey } from '../lib/revokeServerKey.js';
import { liftSuspensionByOperator } from '../lib/liftSuspensionByOperator.js';
import type { Prisma } from '../generated/prisma/index.js';
import type { AdminContext } from './runAdmin.js';

const text = (ctx: AdminContext, key: string): string => {
  const v = ctx.args[key];
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};

/** `--revoke a,b`: absent is none; an empty item (`a,,b`, a trailing comma) names no key and is refused as `key-unknown`. */
const kidList = (ctx: AdminContext, key: string): string[] => {
  const v = ctx.args[key];
  if (v === undefined) return [];
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  const kids = v.split(',');
  if (kids.some((k) => k === '')) throw new OperatorError('key-unknown');
  return kids;
};

/** One operation and its event in one transaction; an `event` that answers `null` records none (nothing changed). */
/** `--keep-retired-before <date>`: `YYYY-MM-DD` (UTC midnight) or an ISO time with `Z` or an offset; anything else is `date-invalid`. */
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
function dateOption(ctx: AdminContext, key: string): Date | undefined {
  const v = ctx.args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new RegistryError('BAD_REQUEST');
  const when = DATE.test(v) ? new Date(v) : null;
  if (when === null || Number.isNaN(when.getTime())) throw new OperatorError('date-invalid');
  // The parser rolls a day the calendar does not have over (`2026-02-31` is 3 March): refuse it instead.
  const [y, m, d] = v.slice(0, 10).split('-').map(Number) as [number, number, number];
  if (new Date(Date.UTC(y, m - 1, d)).getUTCDate() !== d) throw new OperatorError('date-invalid');
  return when;
}

async function run<T>(ctx: AdminContext, op: (tx: Prisma.TransactionClient) => Promise<T>, event: (result: T) => OperatorEvent | null): Promise<T> {
  return ctx.db.$transaction(async (tx) => {
    const result = await op(tx);
    const recorded = event(result);
    if (recorded !== null) await recordOperatorEvent(tx, recorded);
    return result;
  });
}

export async function serverKeyReplace(ctx: AdminContext): Promise<string[]> {
  const serverId = text(ctx, 'id');
  const file = text(ctx, 'public-jwk');
  const revoke = kidList(ctx, 'revoke');
  const retire = kidList(ctx, 'retire');
  const keep = kidList(ctx, 'keep');
  const keepRetiredBefore = dateOption(ctx, 'keep-retired-before');
  let newPublicJwk: unknown;
  try {
    newPublicJwk = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new OperatorError('key-invalid');
  }
  const out = await run(
    ctx,
    (tx) => replaceServerKeys(tx, { serverId, newPublicJwk, revoke, retire, keep, ...(keepRetiredBefore ? { keepRetiredBefore } : {}) }),
    (r) => ({ actor: ctx.actor, action: 'server-key-replace', targetKind: 'server', target: serverId, detail: { added: r.kid, revoked: revoke.length, retired: retire.length, kept: keep.length, ...(keepRetiredBefore ? { keptBefore: r.keptByDate } : {}) } }), // counts of the kids the operator NAMED, not of rows changed
  );
  return out.keys.map(keyLine);
}

export async function serverKeyRevoke(ctx: AdminContext): Promise<void> {
  const serverId = text(ctx, 'id');
  const kid = text(ctx, 'kid');
  // A key that was revoked already is a success that changes nothing, and records no event.
  await run(ctx, (tx) => revokeServerKey(tx, { serverId, kid }), (changed) => (changed ? { actor: ctx.actor, action: 'server-key-revoke', targetKind: 'server_key', target: kid } : null));
}

export async function suspensionLift(ctx: AdminContext): Promise<void> {
  const serverId = text(ctx, 'server');
  const identityId = text(ctx, 'id');
  await run(ctx, (tx) => liftSuspensionByOperator(tx, { serverId, identityId }), () => ({ actor: ctx.actor, action: 'suspension-lift', targetKind: 'suspension', target: serverId }));
}
