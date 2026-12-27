/**
 * The two key scripts' `main`s, apart from their entry files so a test can run them through `executeAdmin`. They parse
 * arguments and print; the rules are in `src/lib/addRegistryKey.ts` and `src/lib/rotateRegistryKey.ts`.
 *
 * How the work is divided between the two scripts is a choice of #4 (the plan names them, not their division).
 */
import { loadConfig } from '../config.js';
import { addRegistryKey } from '../lib/addRegistryKey.js';
import { RegistryError } from '../lib/errors.js';
import { rotateRegistryKey } from '../lib/rotateRegistryKey.js';
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import type { AdminContext } from './runAdmin.js';

type PublicKeyOf = Pick<DigestSigner, 'kid' | 'publicJwk'>;

function text(value: string | true | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** The software signer of the environment's configuration; `loadConfig` refuses it in production. */
async function softwareKey(): Promise<PublicKeyOf> {
  const { signer } = loadConfig(process.env);
  if (signer.kind !== 'software') throw new RegistryError('BAD_REQUEST');
  return createSoftwareSigner(signer.privateJwk);
}

/**
 * `pnpm admin:registry-key-add --kms-key-id <id>`: reads the public half from the KMS and adds it. For development,
 * `--software` adds the public half of `SOFTWARE_SIGNER_JWK` instead (refused in production), so `pnpm dev` with
 * `SIGNER=software` can pass its boot check. Exactly one of the two.
 */
export function registryKeyAddMain(fromKms: (kmsKeyId: string) => Promise<PublicKeyOf>, fromSoftware: () => Promise<PublicKeyOf> = softwareKey) {
  return async ({ db, actor, args }: AdminContext): Promise<void> => {
    let key: PublicKeyOf;
    if (args.software !== undefined) {
      // `--software` is a flag, and not together with `--kms-key-id`.
      if (args.software !== true || args['kms-key-id'] !== undefined) throw new RegistryError('BAD_REQUEST');
      key = await fromSoftware();
    } else {
      const kmsKeyId = text(args['kms-key-id']);
      if (kmsKeyId === null) throw new RegistryError('BAD_REQUEST');
      key = await fromKms(kmsKeyId);
    }
    const { kid, state } = await addRegistryKey(db, { publicJwk: key.publicJwk, actor });
    console.log(`registry key ${kid}: ${state}`);
    if (state === 'verify_only') console.log(`published ahead, signing nothing yet: make it current with pnpm admin:registry-key-rotate --kid ${kid}`);
  };
}

/** `pnpm admin:registry-key-rotate --kid <kid>`. */
export async function registryKeyRotateMain({ db, actor, args }: AdminContext): Promise<void> {
  const kid = text(args.kid);
  if (kid === null) throw new RegistryError('BAD_REQUEST');
  const { retired } = await rotateRegistryKey(db, { kid, actor });
  console.log(`registry key ${kid}: current`);
  if (retired) console.log(`registry key ${retired}: verify_only, still published`);
  console.log(
    'Restart each registry host with KMS_KEY_ID set to the new key. Until a host restarts it signs with the old key, whose receipts still verify; a host that restarts with the old KMS_KEY_ID refuses to start (signer.not_current).',
  );
}
