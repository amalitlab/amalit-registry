/**
 * The frame of every operator script (`pnpm admin:<name>`). It parses `--key value` and `--flag`, reads the actor from
 * `--actor` or the variable `OPERATOR` and refuses to run without one (the refusal opens no database and writes
 * nothing), runs `main` and prints `ok` or `failed: <CODE>`, and sets the exit code. A message is never printed: a
 * failure shows its code, or an operator operation's reason word, only (U5).
 *
 * A script that records an event passes `ctx.actor` to recordOperatorEvent inside its own transaction.
 */
import { ConfigError } from '../config.js';
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { getDb } from '../lib/db.js';
import type { PrismaClient } from '../generated/prisma/index.js';

export interface AdminContext {
  db: PrismaClient;
  actor: string;
  args: Record<string, string | true>;
}

export function parseArgs(argv: readonly string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--') || a.length === 2) throw new RegistryError('BAD_REQUEST');
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

/** The testable core: returns the exit code and the one line printed. */
export async function executeAdmin(
  main: (ctx: AdminContext) => Promise<void>,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; line: string }> {
  try {
    const args = parseArgs(argv);
    const fromArg = typeof args.actor === 'string' ? args.actor.trim() : '';
    const actor = fromArg || (env.OPERATOR ?? '').trim();
    if (!actor) throw new RegistryError('BAD_REQUEST');
    const url = env.DATABASE_URL;
    if (!url) throw new RegistryError('INTERNAL');
    const db = getDb(url);
    try {
      await main({ db, actor, args });
    } finally {
      await db.$disconnect();
    }
    return { code: 0, line: 'ok' };
  } catch (err) {
    // A refused configuration names its variables, as the boot does, and never a value (U5).
    if (err instanceof ConfigError) return { code: 1, line: `failed: config.invalid: ${err.variables.join(' ')}` };
    const code = err instanceof OperatorError ? err.reason : err instanceof RegistryError ? err.code : 'INTERNAL';
    return { code: 1, line: `failed: ${code}` };
  }
}

export function runAdmin(_name: string, main: (ctx: AdminContext) => Promise<void>): void {
  void executeAdmin(main, process.argv.slice(2), process.env).then(({ code, line }) => {
    console.log(line);
    process.exitCode = code;
  });
}
