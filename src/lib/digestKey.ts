/**
 * The key of the reissue notes' digests (R14a, amalit-registry#21; Ruth's F4 as answered, Riana's P2-2 and P3-6).
 *
 * ENVELOPE encryption, not a KMS HMAC (which would send the identity id to the KMS, against U12). At open the operator's script asks the
 * KMS for a random 256-bit data key under a symmetric wrapping key made FOR THIS RUN (`--digest-kms-key-id`), with the encryption context
 * `{ run: <new kid> }`. `reissue_runs.digest_key` stores only the ENCRYPTED form. Each host holds the KMS `Decrypt` of that key (granted
 * to the rebuilt hosts only) and computes the digest in its own process: a copy of the database alone holds notes and a blob it cannot
 * open. `reissue-close` (R14b) disables the wrapping key and schedules its deletion, which is what makes the promise's "a key that is
 * destroyed when the procedure ends" true.
 *
 * The plain key lives in memory for the length of one request: it is read from the run row on every call, never cached across calls,
 * zeroed when the call is over, and never logged, set in a setting or written to an event row.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { DecryptCommand, GenerateDataKeyCommand, KMSClient, type DecryptCommandOutput, type GenerateDataKeyCommandOutput } from '@aws-sdk/client-kms';
import type { Config } from '../config.js';
import { RegistryError } from './errors.js';

export const DIGEST_KEY_BYTES = 32;

/** The encryption context of a run's data key: bound to the run, so a blob of another run (or a copy elsewhere) does not decrypt. */
export interface DigestContext {
  run: string;
}

export interface DigestKeyVault {
  /** A fresh data key: its plain form (the caller zeroes it) and its encrypted form (what the run row stores). */
  generate(context: DigestContext): Promise<{ plaintext: Uint8Array; encrypted: Uint8Array }>;
  /** The plain key of an encrypted blob. The caller zeroes it. Throws `INTERNAL` for a blob or context that does not open. */
  decrypt(encrypted: Uint8Array, context: DigestContext): Promise<Uint8Array>;
}

/** What the KMS vault needs of a client: `send` of the two commands it uses. */
export interface DigestKmsClientLike {
  send(command: GenerateDataKeyCommand | DecryptCommand): Promise<unknown>;
}

function internal(): RegistryError {
  return new RegistryError('INTERNAL');
}

function defaultKmsClient(): DigestKmsClientLike {
  const kms = new KMSClient({});
  return { send: (command) => (command instanceof GenerateDataKeyCommand ? kms.send(command) : kms.send(command)) };
}

/**
 * The KMS vault. `keyId` is the run's wrapping key and is needed only to `generate` (the operator's script); a host's `Decrypt` needs
 * none, since a symmetric ciphertext names its key.
 */
export function createKmsDigestVault(opts: { keyId?: string; client?: DigestKmsClientLike } = {}): DigestKeyVault {
  const client = opts.client ?? defaultKmsClient();
  return {
    async generate(context) {
      if (opts.keyId === undefined) throw internal();
      const out = (await client.send(
        new GenerateDataKeyCommand({ KeyId: opts.keyId, KeySpec: 'AES_256', EncryptionContext: { run: context.run } }),
      )) as GenerateDataKeyCommandOutput;
      if (!(out.Plaintext instanceof Uint8Array) || !(out.CiphertextBlob instanceof Uint8Array) || out.Plaintext.length !== DIGEST_KEY_BYTES) throw internal();
      return { plaintext: Uint8Array.from(out.Plaintext), encrypted: Uint8Array.from(out.CiphertextBlob) };
    },
    async decrypt(encrypted, context) {
      const out = (await client.send(new DecryptCommand({ CiphertextBlob: encrypted, EncryptionContext: { run: context.run } }))) as DecryptCommandOutput;
      if (!(out.Plaintext instanceof Uint8Array) || out.Plaintext.length !== DIGEST_KEY_BYTES) throw internal();
      return Uint8Array.from(out.Plaintext);
    },
  };
}

/**
 * The software vault, for development and tests (`SIGNER=software`, which production refuses): AES-256-GCM under a wrapping key held in
 * the process, with the run as additional authenticated data, so it keeps the KMS vault's one property that matters here: the blob does
 * not open under another run.
 */
export function createSoftwareDigestVault(wrappingKey: Uint8Array): DigestKeyVault {
  if (wrappingKey.length !== 32) throw internal();
  const aad = (c: DigestContext): Buffer => Buffer.from(c.run, 'utf8');
  return {
    async generate(context) {
      const plaintext = randomBytes(DIGEST_KEY_BYTES);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', wrappingKey, iv);
      cipher.setAAD(aad(context));
      const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return { plaintext: Uint8Array.from(plaintext), encrypted: Buffer.concat([iv, cipher.getAuthTag(), body]) };
    },
    async decrypt(encrypted, context) {
      try {
        const blob = Buffer.from(encrypted);
        const decipher = createDecipheriv('aes-256-gcm', wrappingKey, blob.subarray(0, 12));
        decipher.setAAD(aad(context));
        decipher.setAuthTag(blob.subarray(12, 28));
        return Uint8Array.from(Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]));
      } catch {
        throw internal();
      }
    },
  };
}

/**
 * The vault the configuration names: the KMS for `kms`; for `software`, a wrapping key derived from the process's own software key.
 *
 * Development only, and a known limit (Chip's N2): the wrapping key follows the signer's key, so a dev host restarted on the NEW key during
 * a reissue cannot open the run's data key (`INTERNAL`). Restart the dev host on the key it opened the run with, or reset the development database and open a new
 * run. The KMS vault has no such limit: its key does not depend on the signer.
 */
export function createDigestVault(config: Pick<Config, 'signer'>): DigestKeyVault {
  const s = config.signer;
  if (s.kind === 'kms') return createKmsDigestVault();
  const d = (s.privateJwk as { d?: unknown }).d;
  return createSoftwareDigestVault(createHash('sha256').update(`amalit-registry reissue digest key\n${typeof d === 'string' ? d : ''}`).digest());
}

/** The note's digest of an identity id: HMAC-SHA-256 of the id's 16 bytes under the run's data key. R14b computes the same. */
export function idDigest(key: Uint8Array, id: string): Buffer {
  if (!/^[0-9a-f]{32}$/.test(id)) throw internal();
  return createHmac('sha256', key).update(Buffer.from(id, 'hex')).digest();
}
