/** `pnpm admin:suspension-lift`: see serverKeyScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { suspensionLift } from './serverKeyScripts.js';

runAdmin('suspension-lift', suspensionLift);
