/** `pnpm admin:registry-key-add --kms-key-id <id>` (or `--software` in development): see `registryKeys.ts`. */
import { createKmsSigner } from '../lib/signerKms.js';
import { registryKeyAddMain } from './registryKeys.js';
import { runAdmin } from './runAdmin.js';

runAdmin('registry-key-add', registryKeyAddMain((kmsKeyId) => createKmsSigner({ kmsKeyId })));
