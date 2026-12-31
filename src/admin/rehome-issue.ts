/** `pnpm admin:rehome-issue`: see rehomeScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { rehomeIssue } from './rehomeScripts.js';

runAdmin('rehome-issue', rehomeIssue);
