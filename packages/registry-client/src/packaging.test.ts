/**
 * What the published package holds and how it loads (R9c, amalit-registry#17). The package is built and packed here, as the
 * release workflow's `verify` job builds and packs it; nothing is published.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const cwd = root.pathname;
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  version: string; exports: Record<string, { import: string }>; files: string[]; publishConfig?: { access?: string };
  dependencies: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

function run(command: string, args: string[], extra: { input?: string } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000, ...extra });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

beforeAll(() => {
  run('npx', ['--no-install', 'tsc', '-p', 'tsconfig.build.json']);
}, 180_000);

/** Node with every import of `vitest` refused, as in a server that did not install it. */
const WITHOUT_VITEST = [
  '--import',
  `data:text/javascript,${encodeURIComponent(`import { register } from 'node:module';register('data:text/javascript,' + encodeURIComponent("export async function resolve(s,c,n){ if (s === 'vitest' || s.startsWith('vitest/')) throw new Error('vitest is not installed'); return n(s,c); }"));`)}`,
];

describe('the built package', () => {
  it('exports ., ./fake and ./contract, and each file exists after the build', () => {
    expect(Object.keys(manifest.exports).sort()).toEqual(['.', './contract', './fake']);
    for (const target of Object.values(manifest.exports)) expect(existsSync(new URL(target.import, root)), target.import).toBe(true);
    const out = run('node', ['--input-type=module', '-e', `
      const main = await import('@amalit/registry-client');
      const fake = await import('@amalit/registry-client/fake');
      console.log(JSON.stringify([typeof main.RegistryClient, typeof main.verifyLink, typeof fake.FakeRegistry]));`]);
    expect(JSON.parse(out)).toEqual(['function', 'function', 'function']);
    const contract = run('node', ['--input-type=module', '-e', "const c = await import('@amalit/registry-client/contract'); console.log(typeof c.registryContract);"]);
    expect(contract.trim()).toBe('function');
  });

  it('. and ./fake load without vitest; only ./contract needs it, and it is an optional peer dependency', () => {
    const out = run('node', [...WITHOUT_VITEST, '--input-type=module', '-e', `
      await import('@amalit/registry-client');
      const { FakeRegistry } = await import('@amalit/registry-client/fake');
      const fake = new FakeRegistry();
      const { client } = await fake.addServer({ id: 'a' });
      console.log((await client.info()).name);`]);
    expect(out.trim()).not.toBe('');
    const refused = spawnSync('node', [...WITHOUT_VITEST, '--input-type=module', '-e', "await import('@amalit/registry-client/contract')"], { cwd, encoding: 'utf8' });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('vitest is not installed');
    expect(manifest.peerDependenciesMeta?.vitest?.optional).toBe(true);
    expect(Object.keys(manifest.dependencies).sort()).toEqual(['jose', 'zod']);
    // and no file reachable from . or ./fake names vitest
    for (const entry of ['dist/index.js', 'dist/fake/fakeRegistry.js']) expect(reachable(entry).filter((f) => /from 'vitest'|import\('vitest'\)/.test(readFileSync(new URL(f, root), 'utf8'))), entry).toEqual([]);
  });

  it('the released verifyLink runs all eight checks: every check number 1 to 8 is refused by a vector, through the built package', () => {
    const out = run('node', ['--input-type=module', '-e', `
      import { readdirSync, readFileSync } from 'node:fs';
      const { verifyLink } = await import('@amalit/registry-client');
      const dir = new URL('./vectors/link/', 'file://' + process.cwd() + '/');
      const seen = new Set();
      for (const f of readdirSync(dir)) {
        const v = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
        if (typeof v.expect !== 'object' || v.expect.code !== 'LINK_INVALID') continue;
        try {
          await verifyLink(v.token, { self: v.self, registry: v.registry, directory: v.directory, directoryFetchedAt: new Date(v.directoryFetchedAt), now: new Date(v.now), accepts: v.accepts, claimJti: async () => true, fetchBlocked: async () => v.blocked ?? [] });
        } catch (e) { if (e.check === v.expect.check) seen.add(e.check); }
      }
      console.log(JSON.stringify([...seen].sort()));`]);
    expect(JSON.parse(out)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('version 0.1.0, public access, and only dist and vectors are published', () => {
    expect(manifest.version).toBe('0.1.0');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(['dist', 'vectors']);
  });

  it('npm pack --dry-run lists dist and vectors, no test file, and no keys outside vectors', () => {
    const [pack] = JSON.parse(run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'])) as Array<{ files: Array<{ path: string }> }>;
    const paths = pack!.files.map((f) => f.path);
    expect(paths.some((p) => p.startsWith('dist/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('vectors/'))).toBe(true);
    expect(paths).toEqual(expect.arrayContaining(['dist/index.js', 'dist/fake/fakeRegistry.js', 'dist/contract/suite.js', 'README.md', 'package.json']));
    expect(paths.filter((p) => /\.test\.(js|ts|d\.ts)(\.map)?$/.test(p))).toEqual([]);
    expect(paths.filter((p) => /(^|\/)keys?(\.json)?$|\.pem$|\.jwk$/i.test(p) && !p.startsWith('vectors/'))).toEqual([]);
    for (const p of paths) expect(/^(dist\/|vectors\/)/.test(p) || ['README.md', 'package.json', 'LICENSE'].includes(p), p).toBe(true);
  });
});

/** Every dist file the entry reaches through relative imports. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(new URL(file, root), 'utf8');
    for (const m of text.matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)) {
      const next = new URL(m[1]!, new URL(file, root));
      queue.push(next.pathname.slice(root.pathname.length));
    }
  }
  return [...seen];
}
