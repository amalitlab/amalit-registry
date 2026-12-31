/** `pnpm admin:reissue-open --kms-key-id <new> --old-kms-key-id <old> --digest-kms-key-id <wrap> --confirm reissue`: see `reissueOpen.ts`. */
import { createReissueKms, reissueOpenMain } from './reissueOpen.js';
import { runAdmin } from './runAdmin.js';

runAdmin('reissue-open', reissueOpenMain(createReissueKms()));
