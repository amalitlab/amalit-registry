/** `pnpm admin:name-reserve`: see nameScripts.ts. */
import { nameReserve } from './nameScripts.js';
import { runAdmin } from './runAdmin.js';

runAdmin('name-reserve', nameReserve);
