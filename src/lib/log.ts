/**
 * The registry's one logger: pino, one JSON line per event on stdout, `service: "amalit-registry"`, no pid or hostname.
 *
 * U4: logs are for troubleshooting and hold no name and no id. A request line ({@link logRequest}) takes a closed list
 * of fields, checked by its type and again at run time. An `Error`, under any key (#26), is written as its name, its
 * code and its stack frames, never its message or its other properties, which can hold anything the code that threw put in it (as amalit-server's logger does).
 * There is no key-based redaction: it would hide a leak from the canary (src/test/canary.ts) instead of failing it.
 *
 * `LOG_LEVEL` picks the level, `silent` by default under Vitest; `src/index.ts` sets the checked level of the
 * configuration once it has loaded it.
 */
import { pino, type DestinationStream, type Logger } from 'pino';
import { LOG_LEVELS, type LogLevel } from '../config.js';

export const SERVICE_NAME = 'amalit-registry';

function initialLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = env.LOG_LEVEL?.trim().toLowerCase();
  if (raw && (LOG_LEVELS as readonly string[]).includes(raw)) return raw as LogLevel;
  return env.VITEST ? 'silent' : 'info';
}

/**
 * The stack frames of `err`, without its message. A stack's text starts with `Name: message`, and a message of several
 * lines can hold a line that looks like a frame, so the frames are read only AFTER the message. Where the message is
 * not found in the stack (it was changed after the stack was taken), no frame is kept: the stack then begins with a
 * message this function cannot see the end of.
 */
function framesOf(err: Error): string | undefined {
  if (typeof err.stack !== 'string') return undefined;
  let rest = err.stack;
  if (err.message !== '') {
    const at = rest.indexOf(err.message);
    if (at < 0) return undefined;
    rest = rest.slice(at + err.message.length);
  }
  const frames = rest.split('\n').filter((line) => /^\s+at /.test(line)).join('\n');
  return frames || undefined;
}

/**
 * An error's `code` when it looks like one (`P1001`, `ECONNREFUSED`, `23505`): a short token or a number. Any other
 * value can be a sentence that holds a name, so it is left out.
 */
function codeOf(err: Error): string | number | undefined {
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'number' && Number.isFinite(code)) return code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code)) return code;
  return undefined;
}

/** An error as a line may carry it: name, code and stack frames; never the message (U5, U9). */
export function serializeError(value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  const code = codeOf(value);
  const frames = framesOf(value);
  return {
    name: value.name,
    ...(code !== undefined ? { code } : {}),
    ...(frames ? { stack: frames } : {}),
  };
}

const MAX_DEPTH = 8;
const MAX_VALUES = 10_000;

/**
 * A line's fields with every `Error` in them replaced by {@link serializeError}, so an error's own properties (a
 * Prisma error's `meta` can hold a column value) never reach a line. It fails closed:
 * - arrays, plain objects and class instances are walked (their own enumerable properties, as JSON writes them), so an
 *   `Error` held by any of them is reached;
 * - a value with its own `toJSON` is replaced by what `toJSON` returns, walked the same way (#28), so an `Error` in it
 *   is reached too. `Date` and `Buffer` keep their own `toJSON`, and a `Map` or `Set` is left as is (JSON writes them
 *   as `{}`), matched by their exact prototype, so a subclass is walked like any class (#31), and only without an own
 *   `toJSON` (#32);
 * - a value whose reading throws (a `toJSON`, a getter, a Proxy trap) writes `"[unserializable]"`, and the line still
 *   writes (#31);
 * - a value that is its own ancestor becomes `"[circular]"`, one below {@link MAX_DEPTH} levels `"[too deep]"`, and every
 *   value after the first {@link MAX_VALUES} of a line `"[too many]"` (#28: a shared object is walked each time it is
 *   reached, so a line could otherwise fan out as k^8). A value reached twice without a cycle is walked each time.
 */
export function serializeErrorsIn(value: unknown): unknown {
  return walk(value, 0, new Set(), { left: MAX_VALUES });
}

/** Values JSON writes well by themselves, matched by their exact prototype: a subclass is walked like any class. */
const KEPT_PROTOTYPES: ReadonlySet<object> = new Set([Date.prototype, Buffer.prototype, Map.prototype, Set.prototype]);

function walk(value: unknown, depth: number, path: Set<object>, budget: { left: number }): unknown {
  if (budget.left <= 0) return '[too many]';
  budget.left -= 1;
  // Reading a value can run its code (a getter, a Proxy trap, a toJSON): whatever throws is "[unserializable]", and
  // the line still writes.
  try {
    return walkValue(value, depth, path, budget);
  } catch {
    return '[unserializable]';
  }
}

function walkValue(value: unknown, depth: number, path: Set<object>, budget: { left: number }): unknown {
  if (value instanceof Error) return serializeError(value);
  if (value === null || typeof value !== 'object') return value;
  // Kept only without an own toJSON (#32): one given its own is walked like any value with a toJSON.
  if (KEPT_PROTOTYPES.has(Object.getPrototypeOf(value) as object) && !Object.hasOwn(value, 'toJSON')) return value;
  if (path.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[too deep]';
  path.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') return walk(toJSON.call(value), depth + 1, path, budget);
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, path, budget));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = walk(item, depth + 1, path, budget);
    return out;
  } finally {
    path.delete(value);
  }
}

// Synchronous writes, so that a line written just before `process.exit` is not lost.
let stdout: DestinationStream | null = null;
let redirected: { write(line: string): void } | null = null;
const destination: DestinationStream = {
  write: (line: string) => {
    (redirected ?? (stdout ??= pino.destination({ dest: 1, sync: true }))).write(line);
  },
};

/**
 * pino's `formatters.log`: the line's fields with every `Error` serialized. pino spreads what this returns into the
 * line, so it is always a plain object: fields that cannot be read at all become `{ fields: "[unserializable]" }`, and
 * the line keeps its `msg` and level (#32).
 */
function logFields(fields: Record<string, unknown>): Record<string, unknown> {
  const walked = serializeErrorsIn(fields);
  if (walked !== null && typeof walked === 'object' && Object.getPrototypeOf(walked) === Object.prototype) return walked as Record<string, unknown>;
  return { fields: '[unserializable]' };
}

/** The root logger. Nothing builds a second one. */
export const log: Logger = pino(
  {
    level: initialLevel(),
    base: { service: SERVICE_NAME },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }), log: logFields },
    serializers: { err: serializeError, error: serializeError },
    // pino takes an error's message as the line's message when the call gives none: give it the error's name instead.
    hooks: {
      logMethod(args, method) {
        const [first, second] = args as unknown[];
        if (typeof second !== 'string') {
          if (first instanceof Error) return method.call(this, { err: first }, first.name);
          const err = (first as { err?: unknown } | null)?.err;
          if (err instanceof Error && (first as { msg?: unknown }).msg === undefined) return method.call(this, first as object, err.name);
        }
        return method.apply(this, args);
      },
    },
  },
  destination,
);

/**
 * Sends every line to `stream` instead of stdout (tests), at `level` if given. Returns the undo, which restores the
 * previous stream and level.
 */
export function redirectLogOutput(stream: { write(line: string): void }, level?: LogLevel): () => void {
  const previousStream = redirected;
  const previousLevel = log.level;
  redirected = stream;
  if (level) log.level = level;
  return () => {
    redirected = previousStream;
    log.level = previousLevel;
  };
}

/** The fields of a request line (U4), and no others. */
export interface RequestLogFields {
  /** Made by the server, never taken from a header. */
  requestId: string;
  /** The route's pattern, or `unmatched`: never the URL, which can carry a query string. */
  route: string;
  status: number;
  /** `OK`, or the error code answered. */
  code: string;
  ms: number;
  /** The calling server, from the signed request (R4); never on `/v1/names/*` or `/v1/receipts/*`. */
  server?: string;
}

/** Writes one request line. Only the listed fields are copied, so an object with more properties adds nothing. */
export function logRequest(fields: RequestLogFields): void {
  const line: RequestLogFields = { requestId: fields.requestId, route: fields.route, status: fields.status, code: fields.code, ms: fields.ms };
  if (fields.server !== undefined) line.server = fields.server;
  log.info(line);
}
