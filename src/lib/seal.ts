/**
 * The seal (R5b, plan A2, U6): a signed receipt kept in the `handles` row between the confirm and the end of the window, unreadable
 * to anyone who reads the table. The key is not stored anywhere: it is derived from the reservation TOKEN, which the registry keeps
 * only as a hash (`reservation_hash`), so a copy of the database holds the seal and the hash and cannot open the one with the other.
 *
 * AES-256-GCM, a random 12-byte nonce, the NAME (UTF-8) as associated data, so a seal moved to another name's row does not open.
 * The key is HKDF-SHA-256 of the 32-byte token with the label `amalit-seal-v1` as the `info` input and an empty salt (a choice of
 * R5b; the plan does not say). The stored bytes are the nonce, the ciphertext and the 16-byte tag, in that order. The plaintext is the
 * JSON of {@link SealPayload}.
 *
 * Every failure of {@link openSeal} (a short seal, a changed byte, another token or name, a plaintext that is not a payload) is the
 * same `INTERNAL` with no text: nothing of the seal, the token or the name leaves in an error (U4, U5).
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { RegistryError } from './errors.js';

export interface SealPayload {
  /** The signed receipt, in its compact form. */
  receipt: string;
  /** Used by R6 (a rename) only: the NAME that is given up, retired in the same transaction as the commit. */
  retire?: string;
}

const LABEL = 'amalit-seal-v1';
const TOKEN_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const payloadSchema = z.strictObject({ receipt: z.string().min(1), retire: z.string().min(1).optional() });

function keyOf(token: Buffer): Buffer {
  if (!Buffer.isBuffer(token) || token.length !== TOKEN_BYTES) throw new RegistryError('INTERNAL');
  return Buffer.from(hkdfSync('sha256', token, Buffer.alloc(0), LABEL, 32));
}

/** Seals `payload` for the row of `name`. `token` is the 32 bytes of the reservation token. */
export function sealReceipt(token: Buffer, name: string, payload: SealPayload): Buffer {
  const key = keyOf(token);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const plain = JSON.stringify(payload.retire === undefined ? { receipt: payload.receipt } : { receipt: payload.receipt, retire: payload.retire });
  return Buffer.concat([nonce, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

/** Opens a seal, or throws `RegistryError('INTERNAL')` on ANY failure. */
export function openSeal(token: Buffer, name: string, sealBytes: Uint8Array): SealPayload {
  try {
    const key = keyOf(token);
    // A `bytea` column comes back from Prisma as a Uint8Array, not a Buffer.
    const seal = Buffer.from(sealBytes);
    if (seal.length < NONCE_BYTES + TAG_BYTES + 1) throw new Error('short');
    const decipher = createDecipheriv('aes-256-gcm', key, seal.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(name, 'utf8'));
    decipher.setAuthTag(seal.subarray(seal.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(seal.subarray(NONCE_BYTES, seal.length - TAG_BYTES)), decipher.final()]).toString('utf8');
    const parsed = payloadSchema.parse(JSON.parse(plain));
    return parsed.retire === undefined ? { receipt: parsed.receipt } : { receipt: parsed.receipt, retire: parsed.retire };
  } catch {
    throw new RegistryError('INTERNAL');
  }
}
