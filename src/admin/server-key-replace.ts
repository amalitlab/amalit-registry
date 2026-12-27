/** `pnpm admin:server-key-replace`: see serverKeyScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverKeyReplace } from './serverKeyScripts.js';

runAdmin('server-key-replace', serverKeyReplace);
