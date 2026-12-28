/**
 * `pnpm smoke --registry <url> --server-id <id> --key-file <jwk file> [--push-port <n>] [--push-wait-seconds <n>]` (R12, amalit-registry#20):
 * a name end to end through `RegistryClient`, and, when the server may suspend and `--push-port` is given, a pushed change.
 *
 * Steps, one line each (`ok <step>`): `info`, `directory`, `reserve`, `confirm`, `commit`, `receipt` (verified against the directory's
 * registry keys), `name active`, then `suspend`, `push suspended` (listens on the port, verifies the pushed token with `verifyChange`,
 * answers 204), `unsuspend`, `push lifted`. The first failure prints `FAIL <step>` (a fixed code word at most) and the run ends with
 * exit 1. It prints no name, no id, no token and no key id: the output of a run on the production host is kept in the issue.
 *
 * Each run leaves ONE `active` name behind (`smoke-` and 12 hex characters; a retired name is never freed). Do not run it in a loop.
 * The key file holds the server's private JWK and its `kid`: `{ "kid": "...", "kty": "OKP", "crv": "Ed25519", "x": "...", "d": "..." }`.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { RegistryClient, RegistryClientError, verifyChange, verifyReceipt, type RegistryKeyView } from '@amalit/registry-client';

type Out = (line: string) => void;
type JsonWebKey = import('node:crypto').JsonWebKey;

const FLAGS = new Set(['registry', 'server-id', 'key-file', 'push-port', 'push-wait-seconds']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

interface Args { registry: string; serverId: string; keyFile: string; pushPort: number | null; pushWaitSeconds: number }

/** Strict: every flag is one of the five, once, with a value; `registry` is https, or http on a loopback address only. */
function parseArgs(argv: readonly string[]): Args | null {
  const found = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || !flag.startsWith('--') || !FLAGS.has(flag.slice(2)) || value === undefined || found.has(flag.slice(2))) return null;
    found.set(flag.slice(2), value);
  }
  const registry = found.get('registry');
  const serverId = found.get('server-id');
  const keyFile = found.get('key-file');
  if (registry === undefined || serverId === undefined || keyFile === undefined) return null;
  let url: URL;
  try {
    url = new URL(registry);
  } catch {
    return null;
  }
  if (url.origin !== registry || !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) return null;
  const number = (raw: string | undefined, fallback: number | null, max: number): number | null | undefined => {
    if (raw === undefined) return fallback;
    return /^[0-9]{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= max ? Number(raw) : undefined;
  };
  const pushPort = number(found.get('push-port'), null, 65535);
  const wait = number(found.get('push-wait-seconds'), 30, 600);
  if (pushPort === undefined || wait === undefined || wait === null) return null;
  return { registry, serverId, keyFile, pushPort, pushWaitSeconds: wait };
}

function readKey(file: string): { kid: string; privateJwk: JsonWebKey } | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const { kid, ...jwk } = parsed;
    return typeof kid === 'string' && typeof jwk.d === 'string' ? { kid, privateJwk: jwk as JsonWebKey } : null;
  } catch {
    return null;
  }
}

/** The fixed word of a refusal, nothing else: never a message, which could carry a value. */
function codeOf(err: unknown): string {
  if (err instanceof RegistryClientError) return String((err as { code?: unknown }).code ?? 'ERROR').replace(/[^A-Z_]/g, '').slice(0, 40) || 'ERROR';
  return 'ERROR';
}

/** Listens on `port` and collects the verified changes of the pushed bodies; answers 204 to each body it could read. */
class PushTarget {
  private readonly server: Server;
  private readonly waiting: { match: (c: { id?: string; change: string }) => boolean; resolve: () => void }[] = [];
  private readonly seen: { id?: string; change: string }[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly keys: () => readonly RegistryKeyView[], private readonly issuer: string) {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.chain = this.chain.then(async () => {
          let tokens: unknown;
          try {
            tokens = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { changes?: unknown }).changes;
          } catch {
            tokens = undefined;
          }
          if (!Array.isArray(tokens)) return void res.writeHead(400).end();
          for (const token of tokens) {
            try {
              const v = await verifyChange(String(token), this.keys(), { issuer: this.issuer });
              if (v.change !== 'noop') this.seen.push({ id: v.id, change: v.change });
            } catch {
              return void res.writeHead(400).end();
            }
          }
          res.writeHead(204).end();
          for (const w of [...this.waiting]) if (this.seen.some(w.match)) w.resolve();
        });
      });
    });
  }

  listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '0.0.0.0', () => resolve());
    });
  }

  /** True when a verified change that matches arrives within `seconds`. */
  async got(match: (c: { id?: string; change: string }) => boolean, seconds: number): Promise<boolean> {
    if (this.seen.some(match)) return true;
    return new Promise<boolean>((resolve) => {
      const entry = { match, resolve: () => { clearTimeout(timer); resolve(true); } };
      const timer = setTimeout(() => { this.waiting.splice(this.waiting.indexOf(entry), 1); resolve(false); }, seconds * 1000);
      this.waiting.push(entry);
    });
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

export async function runSmoke(argv: readonly string[], out: Out): Promise<number> {
  const args = parseArgs(argv);
  const key = args ? readKey(args.keyFile) : null;
  if (!args || !key) {
    out('FAIL arguments');
    return 1;
  }
  const fail = (step: string, err?: unknown): number => {
    out(err === undefined ? `FAIL ${step}` : `FAIL ${step}: ${codeOf(err)}`);
    return 1;
  };
  const ok = (step: string): void => out(`ok ${step}`);

  let client: RegistryClient;
  try {
    client = new RegistryClient({ registryUrl: args.registry, allowInsecureHttp: args.registry.startsWith('http:'), serverId: args.serverId, key });
  } catch {
    out('FAIL arguments');
    return 1;
  }

  let keys: RegistryKeyView[] = [];
  let target: PushTarget | null = null;
  try {
    try {
      await client.info();
    } catch (err) {
      return fail('info', err);
    }
    ok('info');
    try {
      const answer = await client.directory();
      if (answer.notModified) return fail('directory');
      keys = answer.directory.registryKeys as RegistryKeyView[];
    } catch (err) {
      return fail('directory', err);
    }
    ok('directory');

    // A name of this run alone: `smoke-` and 12 random hex characters (never 32 hex, never `tmp-`).
    const name = `smoke-${randomBytes(6).toString('hex')}`;
    let reservation: string;
    try {
      reservation = (await client.reserve(name)).reservation;
    } catch (err) {
      return fail('reserve', err);
    }
    ok('reserve');
    let id: string | undefined;
    try {
      id = (await client.confirm({ reservation, kind: 'user' })).id;
    } catch (err) {
      return fail('confirm', err);
    }
    ok('confirm');
    let receipt: string;
    try {
      receipt = (await client.commit(reservation)).receipt;
    } catch (err) {
      return fail('commit', err);
    }
    ok('commit');
    try {
      const claims = await verifyReceipt(receipt, keys, { issuer: args.registry });
      if (claims.name !== name || claims.holder.server !== args.serverId) return fail('receipt');
    } catch (err) {
      return fail('receipt', err);
    }
    ok('receipt');
    try {
      const [answer] = await client.checkNames([name]);
      if (!answer || !('state' in answer) || answer.state !== 'active') return fail('name active');
    } catch (err) {
      return fail('name active', err);
    }
    ok('name active');

    if (args.pushPort === null) {
      out('ok push: not run (no --push-port)');
      return 0;
    }
    if (id === undefined) {
      out('ok push: skipped (the registry gave no identity number)');
      return 0;
    }
    target = new PushTarget(() => keys, args.registry);
    try {
      await target.listen(args.pushPort);
    } catch {
      return fail('push listen');
    }
    try {
      await client.suspend(id);
    } catch (err) {
      if (codeOf(err) === 'NOT_PERMITTED') {
        out('ok push: skipped (the server may not suspend)');
        return 0;
      }
      return fail('suspend', err);
    }
    ok('suspend');
    if (!(await target.got((c) => c.id === id && c.change === 'suspended', args.pushWaitSeconds))) return fail('push suspended');
    ok('push suspended');
    try {
      await client.unsuspend(id);
    } catch (err) {
      return fail('unsuspend', err);
    }
    ok('unsuspend');
    if (!(await target.got((c) => c.id === id && c.change === 'lifted', args.pushWaitSeconds))) return fail('push lifted');
    ok('push lifted');
    return 0;
  } finally {
    await target?.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSmoke(process.argv.slice(2), (line) => process.stdout.write(`${line}\n`)).then((code) => process.exit(code), () => {
    process.stdout.write('FAIL error\n');
    process.exit(1);
  });
}
