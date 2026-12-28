/** `pnpm check:host`: run by the operator on the host (R12, amalit-registry#20); prints one line per check, exits 1 on any FAIL. See `checkHost.ts`. */
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { getDb } from '../src/lib/db.js';
import { readDatabaseSettings } from '../src/lib/assertDatabaseKeepsNoHistory.js';
import { createSigner } from '../src/lib/signer.js';
import { runCheckHost } from './checkHost.js';

async function main(): Promise<number> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch {
    process.stdout.write('FAIL settings: the configuration is refused (run the service start to see which variables)\n');
    return 1;
  }
  const db = getDb(config.databaseUrl);
  try {
    return await runCheckHost({
      db,
      readSettings: () => readDatabaseSettings(db),
      signer: () => createSigner(config),
      describeKey: config.signer.kind === 'kms'
        ? async () => {
            const out = await new KMSClient({}).send(new DescribeKeyCommand({ KeyId: (config.signer as { kmsKeyId: string }).kmsKeyId }));
            const meta = out.KeyMetadata;
            return { keySpec: meta?.KeySpec, keyUsage: meta?.KeyUsage, origin: meta?.Origin, keyState: meta?.KeyState };
          }
        : null,
      hostNow: () => Date.now(),
    }, (line) => process.stdout.write(`${line}\n`));
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), () => {
    process.stdout.write('FAIL error\n');
    process.exit(1);
  });
}
