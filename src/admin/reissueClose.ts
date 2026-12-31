/**
 * `pnpm admin:reissue-close --digest-kms-key-id <wrap> --confirm close [--accept-incomplete]` (R14b, amalit-registry#22; plan R14 step 5).
 * The rules are in `src/lib/closeReissue.ts`. In this order:
 *
 *  1. `--confirm close`, else `confirm-mismatch` (no database, no KMS);
 *  2. the wrapping key named is the run's (Riana's P2-2): the KMS opens the run's encrypted data key and names the key that wrapped it, which
 *     must be the key `--digest-kms-key-id` names (`digest-key-mismatch`, before anything is closed). Without a run: `reissue-not-open`;
 *  3. one transaction: `closeReissue` (the old key `revoked`; the notes, the done lists and the run row deleted), one `reissue-close` event
 *     row, and with `--accept-incomplete` one `reissue-accept-incomplete` row that lists the servers accepted without `linkedDone`;
 *  4. the wrapping key is disabled and its deletion scheduled in {@link DELETION_DAYS} days, the KMS minimum and longer than the 3-day backup
 *     window, so a backup's copy of the run row cannot be opened after that. If the KMS refuses, the run is closed already and the script
 *     answers `digest-key-not-disabled` with the two commands to run by hand.
 *
 * It prints how many names stayed without a good receipt (a count, no name), that there is no way back for them (Victor 8255480641), and
 * what follows: every chain that names an old receipt ends, and people link again from the holder.
 */
import { DecryptCommand, DescribeKeyCommand, DisableKeyCommand, KMSClient, ScheduleKeyDeletionCommand } from '@aws-sdk/client-kms';
import { closeReissue } from '../lib/closeReissue.js';
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import type { AdminContext } from './runAdmin.js';

export const DELETION_DAYS = 7;

/** What the close needs of the KMS, so a test can stand in for it. */
export interface CloseKms {
  /** The ARN of the key `kmsKeyId` names (a key id, ARN or alias). */
  keyArn(kmsKeyId: string): Promise<string>;
  /** The ARN of the key that wrapped `encrypted` (a symmetric ciphertext names its key). The plain key is dropped at once. */
  blobKeyArn(encrypted: Uint8Array, context: { run: string }): Promise<string>;
  disable(kmsKeyId: string): Promise<void>;
  scheduleDeletion(kmsKeyId: string, days: number): Promise<void>;
}

export function createCloseKms(): CloseKms {
  const client = new KMSClient({});
  return {
    async keyArn(kmsKeyId) {
      const arn = (await client.send(new DescribeKeyCommand({ KeyId: kmsKeyId }))).KeyMetadata?.Arn;
      if (typeof arn !== 'string') throw new RegistryError('INTERNAL');
      return arn;
    },
    async blobKeyArn(encrypted, context) {
      const out = await client.send(new DecryptCommand({ CiphertextBlob: encrypted, EncryptionContext: { run: context.run } }));
      out.Plaintext?.fill(0);
      if (typeof out.KeyId !== 'string') throw new RegistryError('INTERNAL');
      return out.KeyId;
    },
    async disable(kmsKeyId) {
      await client.send(new DisableKeyCommand({ KeyId: kmsKeyId }));
    },
    async scheduleDeletion(kmsKeyId, days) {
      await client.send(new ScheduleKeyDeletionCommand({ KeyId: kmsKeyId, PendingWindowInDays: days }));
    },
  };
}

const text = (value: string | true | undefined): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export function reissueCloseMain(kms: CloseKms) {
  return async ({ db, actor, args }: AdminContext): Promise<readonly string[]> => {
    if (args.confirm !== 'close') throw new OperatorError('confirm-mismatch');
    const wrapId = text(args['digest-kms-key-id']);
    if (wrapId === null) throw new RegistryError('BAD_REQUEST');
    const acceptIncomplete = args['accept-incomplete'] === true;

    const run = await db.reissueRun.findFirst();
    if (!run) throw new OperatorError('reissue-not-open');
    const named = await kms.keyArn(wrapId);
    const wrapped = await kms.blobKeyArn(run.digestKey, { run: run.newKid });
    if (named !== wrapped) throw new OperatorError('digest-key-mismatch');

    const closed = await db.$transaction(async (tx) => {
      const result = await closeReissue(tx, { acceptIncomplete });
      if (result.incomplete.length > 0) {
        await recordOperatorEvent(tx, { actor, action: 'reissue-accept-incomplete', targetKind: 'reissue', target: 'linked-done', detail: { servers: result.incomplete.join(',') } });
      }
      await recordOperatorEvent(tx, {
        actor,
        action: 'reissue-close',
        targetKind: 'reissue',
        target: 'run',
        detail: { withoutReceipt: result.withoutReceipt, incomplete: result.incomplete.length },
      });
      return result;
    });

    try {
      await kms.disable(wrapId);
      await kms.scheduleDeletion(wrapId, DELETION_DAYS);
    } catch {
      throw new OperatorError('digest-key-not-disabled', [], [
        `The run is closed and ${closed.oldKid} is revoked, but the KMS refused to destroy the digest key's wrapping key. Run, as an operator with the rights:`,
        `  aws kms disable-key --key-id ${wrapId}`,
        `  aws kms schedule-key-deletion --key-id ${wrapId} --pending-window-in-days ${DELETION_DAYS}`,
      ]);
    }

    const n = closed.withoutReceipt;
    return [
      `reissue closed: ${closed.oldKid} is revoked; the notes, the done lists and the run are deleted`,
      `${n} ${n === 1 ? 'name' : 'names'} stayed without a good receipt: there is no way back for ${n === 1 ? 'it' : 'them'} (rehome and a later reissue refuse a receipt under the revoked key)`,
      'Not counted: names whose new receipt was ready but never fetched (the registry keeps no record of what it issued).',
      ...(closed.incomplete.length > 0 ? [`accepted without linkedDone: ${closed.incomplete.join(', ')}`] : []),
      `The digest key's wrapping key is disabled and scheduled for deletion in ${DELETION_DAYS} days (longer than the 3-day backup window).`,
      'Every chain whose hops name an old receipt ends here: people link again from the holder.',
    ];
  };
}
