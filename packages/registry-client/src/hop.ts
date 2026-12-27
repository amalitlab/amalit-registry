/**
 * The hop (plan A6, D-2026-12-25-003): a compact JWS, `typ` `amalit-hop+jwt`, `EdDSA`, that one server signs when it hands a
 * person on to the next. It names the person (`sub`) and the receipt (`rcpt`, its hash), and the server it is for (`aud`).
 * A link carries the hops of the chain, the last one its own.
 */
import type { KeyObject, webcrypto } from 'node:crypto';
import { CompactSign } from 'jose';
import { RegistryClientError } from './errors.js';
import { receiptHash } from './receipt.js';
import { ID, SERVER_ID } from './schemas.js';
import { TYP } from './typ.js';

export interface BuildHopInput {
  issuer: string;
  kid: string;
  privateKey: webcrypto.CryptoKey | KeyObject;
  audience: string;
  /** The identity id in the receipt. */
  sub: string;
  /** The receipt, compact: the hop names it by its hash. */
  receipt: string;
  now?: Date;
}

/** One hop. Throws `RegistryClientError('HOP_INPUT_INVALID')` for an input that is not a server id, an identity id or a receipt. */
export async function buildHop(input: BuildHopInput): Promise<string> {
  if (!SERVER_ID.test(input.issuer) || !SERVER_ID.test(input.audience) || !ID.test(input.sub)) throw new RegistryClientError('HOP_INPUT_INVALID');
  let rcpt: string;
  try {
    rcpt = receiptHash(input.receipt);
  } catch {
    throw new RegistryClientError('HOP_INPUT_INVALID');
  }
  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const claims = { v: 1, iss: input.issuer, aud: input.audience, sub: input.sub, rcpt, iat };
  return new CompactSign(new TextEncoder().encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: 'EdDSA', typ: TYP.hop, kid: input.kid })
    .sign(input.privateKey);
}
