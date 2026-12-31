/** `pnpm admin:reissue-issue --judge | --list | --name <n> --server <id> --decision issue|refuse|keep | --server <id> --all-linked --decision keep|refuse`: see `reissueIssue.ts`. */
import { reissueIssueMain } from './reissueIssue.js';
import { runAdmin } from './runAdmin.js';

runAdmin('reissue-issue', reissueIssueMain());
