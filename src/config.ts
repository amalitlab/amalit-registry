/**
 * The registry's configuration, read once from the environment at boot and checked with zod.
 *
 * A missing or malformed variable throws {@link ConfigError}, whose message lists the variable NAMES and never a value:
 * a value can be a database password, and `src/index.ts` prints the message before it exits.
 */
import { z } from 'zod';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  /** The service's own database role. */
  databaseUrl: string;
  /** The registry's public address, with no trailing slash: later the `iss` of receipts and the signed requests' audience. */
  publicUrl: string;
  /** The address of the published promise, served by `GET /v1/info`. */
  promiseUrl: string;
  port: number;
  logLevel: LogLevel;
  /** `production` turns on the production-only refusals of later slices. */
  nodeEnv: string | undefined;
}

export class ConfigError extends Error {
  constructor(readonly variables: readonly string[]) {
    super(`missing or malformed: ${variables.join(', ')}`);
    this.name = 'ConfigError';
  }
}

const DEFAULT_PROMISE_URL = 'https://github.com/amalitlab/amalit-registry/blob/main/docs/PROMISE.md';

/** An absolute address of one of `protocols`, with no user, password, query or fragment. */
function isAddress(value: string, protocols: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return protocols.includes(url.protocol) && url.hostname !== '' && !url.username && !url.password && !url.search && !url.hash;
}

// Every rule answers true or false only: no zod message can carry the value it saw.
const schema = z.object({
  DATABASE_URL: z.string().refine((v) => {
    try {
      const url = new URL(v);
      return (url.protocol === 'postgresql:' || url.protocol === 'postgres:') && url.hostname !== '';
    } catch {
      return false;
    }
  }),
  REGISTRY_PUBLIC_URL: z.string().refine((v) => isAddress(v, ['https:', 'http:']) && !v.endsWith('/')),
  PROMISE_URL: z.string().refine((v) => isAddress(v, ['https:', 'http:'])).default(DEFAULT_PROMISE_URL),
  PORT: z.string().regex(/^[0-9]{1,5}$/).transform(Number).refine((n) => n <= 65535).default(4100),
  LOG_LEVEL: z.string().transform((v) => v.toLowerCase()).pipe(z.enum(LOG_LEVELS)).optional(),
  NODE_ENV: z.string().optional(),
});

const VARIABLES = Object.keys(schema.shape) as (keyof typeof schema.shape)[];

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // An empty or blank variable counts as unset, so that `FOO=` in an env file takes the default or is named missing.
  const present: Record<string, string> = {};
  for (const name of VARIABLES) {
    const value = env[name];
    if (value !== undefined && value.trim() !== '') present[name] = value.trim();
  }
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const names = new Set(parsed.error.issues.map((issue) => String(issue.path[0])));
    throw new ConfigError([...names].sort());
  }
  const v = parsed.data;
  return {
    databaseUrl: v.DATABASE_URL,
    publicUrl: v.REGISTRY_PUBLIC_URL,
    promiseUrl: v.PROMISE_URL,
    port: v.PORT,
    logLevel: v.LOG_LEVEL ?? (env.VITEST ? 'silent' : 'info'),
    nodeEnv: v.NODE_ENV,
  };
}

/**
 * `loadConfig`, or on a refusal `config.invalid: <names>` on stderr and exit code 1. Used by `src/index.ts`, and by
 * `scripts/docker-start.sh` before it runs a migration, so a refused configuration changes no database.
 */
export function loadConfigOrExit(env: NodeJS.ProcessEnv): Config {
  try {
    return loadConfig(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`config.invalid: ${err.variables.join(' ')}\n`);
    process.exit(1);
  }
}
