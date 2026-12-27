/**
 * The KMS signer (A7, U12): AWS KMS through `@aws-sdk/client-kms`. Everything AWS-specific is in this file, so another
 * KMS can replace it behind `DigestSigner`.
 *
 * Request shapes as the AWS KMS API reference gives them (checked for #4): `GetPublicKey` returns `PublicKey` as a
 * DER-encoded X.509 SubjectPublicKeyInfo, with `KeySpec` `ECC_NIST_P256`, `KeyUsage` `SIGN_VERIFY` and the
 * `SigningAlgorithms` the key allows. `Sign` with `MessageType: 'DIGEST'` "skips the hashing step", and the message's
 * length "must match the length of hashed messages for the specified signing algorithm" (32 bytes for
 * `ECDSA_SHA_256`). For ECDSA the returned `Signature` is DER (ANSI X9.62, RFC 3279 2.2.3); a JWS needs the raw 64
 * bytes R || S, each left-padded to 32 bytes ({@link derToRawSignature}).
 *
 * The client takes its region and credentials from the environment as the AWS SDK does (`AWS_REGION`, the default
 * credential chain).
 */
import { createPublicKey } from 'node:crypto';
import { GetPublicKeyCommand, KMSClient, SignCommand, type GetPublicKeyCommandOutput, type SignCommandOutput } from '@aws-sdk/client-kms';
import { p256 } from '@noble/curves/nist.js';
import { RegistryError } from './errors.js';
import { kidOf, pointOf, publicP256Of } from './p256Jwk.js';
import { assertDigest } from './digest.js';
import type { DigestSigner } from './signer.js';

/** What the signer needs of a KMS client: `send` of the two commands it uses. */
export interface KmsClientLike {
  send(command: GetPublicKeyCommand | SignCommand): Promise<unknown>;
}

function internal(): RegistryError {
  return new RegistryError('INTERNAL');
}

/**
 * Reads the KMS key's public half and returns a signer for it. Refuses a key that is not a P-256 signing key with
 * ECDSA_SHA_256. Each signature is checked against that public half before it is returned, so a KMS answer from
 * another key, or a conversion gone wrong, never becomes a token.
 */
export async function createKmsSigner(config: { kmsKeyId: string }, client: KmsClientLike = defaultClient()): Promise<DigestSigner> {
  const out = (await client.send(new GetPublicKeyCommand({ KeyId: config.kmsKeyId }))) as GetPublicKeyCommandOutput;
  if (out.KeySpec !== 'ECC_NIST_P256' || out.KeyUsage !== 'SIGN_VERIFY' || !out.SigningAlgorithms?.includes('ECDSA_SHA_256')) throw internal();
  if (!(out.PublicKey instanceof Uint8Array)) throw internal();
  let exported: unknown;
  try {
    exported = createPublicKey({ key: Buffer.from(out.PublicKey), format: 'der', type: 'spki' }).export({ format: 'jwk' });
  } catch {
    throw internal();
  }
  const publicJwk = publicP256Of(exported);
  if (!publicJwk) throw internal();
  const point = pointOf(publicJwk);

  return Object.freeze({
    kid: await kidOf(publicJwk),
    publicJwk: Object.freeze(publicJwk),
    async signDigest(digest: Uint8Array): Promise<Uint8Array> {
      assertDigest(digest);
      const message = Uint8Array.from(digest);
      const res = (await client.send(
        new SignCommand({ KeyId: config.kmsKeyId, Message: message, MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' }),
      )) as SignCommandOutput;
      if (!(res.Signature instanceof Uint8Array)) throw internal();
      // KMS does not normalise S. A receipt must have one form (its hash names it in a hop), so S is made low here,
      // and verifyReceipt refuses a high S.
      const raw = lowS(derToRawSignature(res.Signature));
      if (!p256.verify(raw, message, point, { prehash: false, lowS: true })) throw internal();
      return raw;
    },
  });
}

function defaultClient(): KmsClientLike {
  const kms = new KMSClient({});
  // The two arms look alike but call different overloads of `send`: TypeScript resolves an overload per argument
  // type, and a union of the two commands matches none of them.
  return { send: (command) => (command instanceof SignCommand ? kms.send(command) : kms.send(command)) };
}

/** The order of P-256. */
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** R || S with S replaced by n - S when it is in the upper half: the same signature, in its one low-S form. */
export function lowS(raw: Uint8Array): Uint8Array {
  const s = BigInt(`0x${Buffer.from(raw.subarray(32)).toString('hex')}`);
  if (s <= N / 2n) return raw;
  const out = Uint8Array.from(raw);
  out.set(Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex'), 32);
  return out;
}

/**
 * DER `SEQUENCE { INTEGER r, INTEGER s }` to the 64 bytes R || S, each left-padded to 32 bytes. Strict: one SEQUENCE
 * with short-form lengths and nothing after it, two minimal positive INTEGERs of at most 32 significant bytes, neither
 * zero. Anything else throws.
 */
export function derToRawSignature(der: Uint8Array): Uint8Array {
  // A P-256 signature is at most 2 + 2 * (2 + 33) = 72 bytes, so every length is short-form.
  if (!(der instanceof Uint8Array) || der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) throw internal();
  const out = new Uint8Array(64);
  let at = 2;
  for (const offset of [0, 32]) {
    if (der[at] !== 0x02) throw internal();
    const len = der[at + 1]!;
    at += 2;
    if (len < 1 || len > 33 || at + len > der.length) throw internal();
    let int = der.subarray(at, at + len);
    at += len;
    if (int[0]! & 0x80) throw internal(); // negative
    if (int.length > 1 && int[0] === 0 && !(int[1]! & 0x80)) throw internal(); // a needless leading zero
    if (int[0] === 0 && int.length > 1) int = int.subarray(1);
    if (int.length > 32 || int.every((b) => b === 0)) throw internal();
    out.set(int, offset + 32 - int.length);
  }
  if (at !== der.length) throw internal();
  return out;
}
