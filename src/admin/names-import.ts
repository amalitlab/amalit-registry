/** `pnpm admin:names-import --file <path> --as retired|reserved [--skip-invalid] [--dry-run]`: see namesImportScript.ts. */
import { namesImport } from './namesImportScript.js';
import { runAdmin } from './runAdmin.js';

runAdmin('names-import', namesImport);
