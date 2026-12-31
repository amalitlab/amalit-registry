/** `pnpm admin:reissue-close --digest-kms-key-id <wrap> --confirm close [--accept-incomplete]`: see `reissueClose.ts`. */
import { createCloseKms, reissueCloseMain } from './reissueClose.js';
import { runAdmin } from './runAdmin.js';

runAdmin('reissue-close', reissueCloseMain(createCloseKms()));
