/**
 * `addServer`: inserts a `pending` server with `handle_prefix = 'tmp-' + prefixCode + '-'` (the closing hyphen keeps `tmp-eu-`
 * apart from `tmp-eu1-`) and its first key (`active`, `kid` = the RFC 7638 thumbprint). A refusal throws an OperatorError.
 * The shape checks come first, then the rows already there; a unique violation of a race maps to the same words.
 */
import { calculateJwkThumbprint } from 'jose';
import { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { publicKeyOf } from './ed25519Jwk.js';
import { normaliseBaseUrl, normalisePushUrl } from './serverInput.js';

export interface AddServerInput {
  id: string;
  displayName: string;
  baseUrl: string;
  region: string;
  prefixCode: string;
  publicJwk: unknown;
  pushUrl?: string | null;
  note?: string | null;
}

const ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
const CODE = /^[a-z0-9]{2,8}$/;

export async function addServer(tx: Prisma.TransactionClient, input: AddServerInput): Promise<void> {
  if (!ID.test(input.id)) throw new OperatorError('id-invalid');
  if (!CODE.test(input.prefixCode)) throw new OperatorError('prefix-invalid');
  const key = publicKeyOf(input.publicJwk);
  const baseUrl = normaliseBaseUrl(input.baseUrl);
  const pushUrl = input.pushUrl ? normalisePushUrl(input.pushUrl) : null;
  const kid = await calculateJwkThumbprint(key);
  const handlePrefix = `tmp-${input.prefixCode}-`;

  if ((await tx.server.count({ where: { OR: [{ id: input.id }, { baseUrl }] } })) > 0) throw new OperatorError('server-exists');
  if ((await tx.server.count({ where: { handlePrefix } })) > 0) throw new OperatorError('prefix-taken');
  if ((await tx.serverKey.count({ where: { kid } })) > 0) throw new OperatorError('key-known');

  try {
    await tx.server.create({
      data: {
        id: input.id,
        displayName: input.displayName,
        baseUrl,
        region: input.region,
        handlePrefix,
        pushUrl,
        note: input.note ?? null,
      },
    });
    await tx.serverKey.create({ data: { kid, serverId: input.id, publicJwk: key, state: 'active' } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const target = JSON.stringify(err.meta?.target ?? '');
      throw new OperatorError(target.includes('handle_prefix') ? 'prefix-taken' : target.includes('kid') ? 'key-known' : 'server-exists');
    }
    throw err;
  }
}
