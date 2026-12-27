/** `pnpm admin:registry-key-rotate --kid <kid>`: see `registryKeys.ts`. */
import { registryKeyRotateMain } from './registryKeys.js';
import { runAdmin } from './runAdmin.js';

runAdmin('registry-key-rotate', registryKeyRotateMain);
