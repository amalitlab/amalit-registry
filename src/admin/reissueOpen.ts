/**
 * `pnpm admin:reissue-open --kms-key-id <new> --old-kms-key-id <old> --digest-kms-key-id <wrap> --confirm reissue` (R14a, amalit-registry#21).
 * The `main` is apart from its entry file so a test can run it through `executeAdmin` with a fake KMS; the rules are in
 * `src/lib/openReissue.ts`.
 *
 * In this order, and nothing is written before the last two steps:
 *  1. `--confirm reissue`, else `confirm-mismatch` (no database, no KMS);
 *  2. Ruth's F1, Riana's P1-1(a): the KMS says the OLD key is not `Enabled` (`Disabled` or `PendingDeletion`), else `old-key-enabled`. The state is
 *     global, so it proves the thief's `Sign` is cut, which a probe from a rebuilt host would not. It proves it of the key NAMED, so the operator
 *     must name the key the `current` row stands for;
 *  3. the new key's public half is read from the KMS (U12: the key is made there, and only its public half is read), as `registry-key-add` does;
 *  4. a data key for the notes' digests is made under the run's wrapping key, OUTSIDE the transaction, and only its encrypted form goes on
 *     (the plain one is zeroed at once);
 *  5. one transaction: `openReissue`, and one `operator_events` row (`reissue-open`, target the new kid, detail what the KMS said of the old key).
 *
 * It then prints what to do next. A host that has not restarted still signs receipts under the old key for a short time (the sign-time check
 * refuses it from its next signature, so it signs none); a receipt made so is under a `reissue_only` key and fails everywhere, and the server's
 * claim then fails and is retried.
 */
import { DescribeKeyCommand, KMSClient, type DescribeKeyCommandOutput } from '@aws-sdk/client-kms';
import { createKmsDigestVault, type DigestKeyVault } from '../lib/digestKey.js';
import { RegistryError } from '../lib/errors.js';
import { openReissue } from '../lib/openReissue.js';
import { OperatorError } from '../lib/operatorError.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import { createKmsSigner } from '../lib/signerKms.js';
import type { PublicP256Jwk } from '../lib/p256Jwk.js';
import type { AdminContext } from './runAdmin.js';

/** What the script needs of a KMS, so a test can stand in for it. */
export interface ReissueKms {
  /** The `KeyState` of a key (`Enabled`, `Disabled`, `PendingDeletion`, ...). */
  keyState(kmsKeyId: string): Promise<string>;
  /** The public half of a signing key. */
  publicKey(kmsKeyId: string): Promise<{ kid: string; publicJwk: PublicP256Jwk }>;
  /** The vault whose wrapping key is `kmsKeyId`. */
  vault(kmsKeyId: string): DigestKeyVault;
}

export function createReissueKms(): ReissueKms {
  const client = new KMSClient({});
  return {
    async keyState(kmsKeyId) {
      const out: DescribeKeyCommandOutput = await client.send(new DescribeKeyCommand({ KeyId: kmsKeyId }));
      const state = out.KeyMetadata?.KeyState;
      if (typeof state !== 'string') throw new RegistryError('INTERNAL');
      return state;
    },
    publicKey: (kmsKeyId) => createKmsSigner({ kmsKeyId }),
    vault: (kmsKeyId) => createKmsDigestVault({ keyId: kmsKeyId }),
  };
}

function text(value: string | true | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function reissueOpenMain(kms: ReissueKms) {
  return async ({ db, actor, args }: AdminContext): Promise<readonly string[]> => {
    if (args.confirm !== 'reissue') throw new OperatorError('confirm-mismatch');
    const newId = text(args['kms-key-id']);
    const oldId = text(args['old-kms-key-id']);
    const digestId = text(args['digest-kms-key-id']);
    if (newId === null || oldId === null || digestId === null) throw new RegistryError('BAD_REQUEST');

    const state = await kms.keyState(oldId);
    if (state !== 'Disabled' && state !== 'PendingDeletion') throw new OperatorError('old-key-enabled');
    const newKey = await kms.publicKey(newId);

    const made = await kms.vault(digestId).generate({ run: newKey.kid });
    made.plaintext.fill(0);

    const { oldKid } = await db.$transaction(async (tx) => {
      const opened = await openReissue(tx, { newKid: newKey.kid, newPublicJwk: { ...newKey.publicJwk }, encryptedDigestKey: made.encrypted });
      await recordOperatorEvent(tx, {
        actor,
        action: 'reissue-open',
        targetKind: 'registry_key',
        target: newKey.kid,
        detail: { oldKey: state === 'Disabled' ? 'disabled' : 'pending-deletion' },
      });
      return opened;
    });
    return [
      `reissue open: ${oldKid} is reissue_only, ${newKey.kid} is current`,
      `The KMS says the old key is ${state}: its Sign is cut (F1). The checklist: (1) the exposed hosts' credentials are revoked; (2) the new key's policy grants only the rebuilt hosts; (3) the digest key's Decrypt is granted to the rebuilt hosts only.`,
      `Restart every host with KMS_KEY_ID set to the new key (${newKey.kid}). The boot check compares the signer with the current key and refuses a host that still has the old one.`,
      'A host that has not restarted yet signs nothing under the old key (its sign-time check refuses it). A receipt it made just before the open is under a reissue_only key and fails everywhere; the server\'s claim then fails and is retried.',
      'Every pending name was released: a claim that confirmed before the open fails its commit and is retried under the new key.',
      'The servers are told by one no-op token signed with the new key (the push job). A server that is behind on the feed gets 401 on pushes carrying old-key tokens until its next pull; that is expected.',
    ];
  };
}
