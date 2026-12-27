/**
 * The frame of every operator script (`pnpm admin:<name>`). It parses `--key value` and `--flag`, reads the actor from
 * `--actor` or the variable `OPERATOR` and refuses to run without one (the refusal opens no database and writes
 * nothing), runs `main` and prints `ok` or `failed: <CODE>`, and sets the exit code. A message is never printed: a
 * failure shows its code, or an operator operation's reason word, only (U5). A script may return extra lines to print after
 * `ok` (server-key-replace prints the kids still active).
 *
 * A script that records an event passes `ctx.actor` to recordOperatorEvent inside its own transaction.
 */
import { ConfigError } from '../config.js';
import { RegistryError } from '../lib/errors.js';
import { keyLine } from '../lib/keyLine.js';
import { OperatorError } from '../lib/operatorError.js';
import { getDb } from '../lib/db.js';
import type { PrismaClient } from '../generated/prisma/index.js';

export interface AdminContext {
  db: PrismaClient;
  actor: string;
  args: Record<string, string | true>;
  /** The environment the script runs in: the put-back scripts read `RESTORE_STATE` from it. */
  env: NodeJS.ProcessEnv;
  /** All of standard input as text, read when asked (the put-back batch). */
  stdin: () => Promise<string>;
}

/** The process's standard input, read whole. */
export async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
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
  main: (ctx: AdminContext) => Promise<void | readonly string[]>,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  stdin: () => Promise<string> = readProcessStdin,
): Promise<{ code: number; line: string; more?: string[] }> {
  try {
    const args = parseArgs(argv);
    const fromArg = typeof args.actor === 'string' ? args.actor.trim() : '';
    const actor = fromArg || (env.OPERATOR ?? '').trim();
    if (!actor) throw new RegistryError('BAD_REQUEST');
    const url = env.DATABASE_URL;
    if (!url) throw new RegistryError('INTERNAL');
    const db = getDb(url);
    let more: readonly string[] | void;
    try {
      more = await main({ db, actor, args, env, stdin });
    } finally {
      await db.$disconnect();
    }
    return { code: 0, line: 'ok', ...(more && more.length > 0 ? { more: [...more] } : {}) };
  } catch (err) {
    // A refused configuration names its variables, as the boot does, and never a value (U5).
    if (err instanceof ConfigError) return { code: 1, line: `failed: config.invalid: ${err.variables.join(' ')}` };
    const code = err instanceof OperatorError ? err.reason : err instanceof RegistryError ? err.code : 'INTERNAL';
    const kids = err instanceof OperatorError ? err.kids : [];
    const lines = err instanceof OperatorError ? err.lines : [];
    const more = [...kids.map(keyLine), ...lines];
    return { code: 1, line: `failed: ${code}`, ...(more.length > 0 ? { more } : {}) };
  }
}

export function runAdmin(_name: string, main: (ctx: AdminContext) => Promise<void | readonly string[]>): void {
  void executeAdmin(main, process.argv.slice(2), process.env).then(({ code, line, more }) => {
    console.log(line);
    for (const extra of more ?? []) console.log(extra);
    process.exitCode = code;
  });
}
