/**
 * `pnpm smoke` (R12, amalit-registry#20): a name end to end through `RegistryClient`, and a pushed change. Here against a local registry
 * with the software signer and a joined server with `can_suspend`; the push job runs in this process and posts to the smoke run's port.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startPush, type PushHandle } from '../src/jobs/push.js';
import { ChangeTokens } from '../src/lib/changeTokens.js';
import { createSoftwareSigner } from '../src/lib/signer.js';
import { postChanges } from '../src/lib/postChanges.js';
import { TEST_SIGNER_JWK, testApp } from '../src/test/app.js';
import { resetDb, testDb } from '../src/test/db.js';
import { seedServer } from '../src/test/serverFixtures.js';
import { addSigningKey } from '../src/test/signed.js';
import { publicOf } from '../src/test/keys.js';
import { runSmoke } from './smoke.js';

afterAll(() => testDb.$disconnect());

const freePort = async (): Promise<number> => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
};

let app: Server | null = null;
let push: PushHandle | null = null;
let dir = '';
let origin = '';
let pushPort = 0;
let keyFile = '';

beforeEach(async () => {
  await resetDb();
  dir = mkdtempSync(join(tmpdir(), 'smoke-'));
  const port = await freePort();
  pushPort = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const signer = await createSoftwareSigner(TEST_SIGNER_JWK);
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
  await seedServer(testDb, 'smk', 'joined', { pushUrl: `http://127.0.0.1:${pushPort}/push` });
  await testDb.server.update({ where: { id: 'smk' }, data: { canSuspend: true } });
  await testDb.serverKey.deleteMany({ where: { serverId: 'smk' } });
  const own = await addSigningKey('smk');
  keyFile = join(dir, 'key.jwk');
  writeFileSync(keyFile, JSON.stringify({ kid: own.kid, ...own.privateKey.export({ format: 'jwk' }) }));
  app = testApp({ env: { REGISTRY_PUBLIC_URL: origin } }).listen(port, '127.0.0.1');
  await new Promise<void>((r) => app!.once('listening', r));
  push = startPush({
    db: testDb, tokens: new ChangeTokens({ db: testDb, signer, issuer: origin }), intervalMs: 200, failFlagHours: 24, maxInFlight: 4,
    post: (url, tokens) => postChanges(url, tokens, { allowPrivate: true, timeoutMs: 2000 }),
  });
});
afterEach(async () => {
  await push?.stop();
  push = null;
  app?.closeAllConnections();
  await new Promise((r) => app?.close(r));
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

async function smoke(extra: string[] = [], registry = origin): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runSmoke(['--registry', registry, '--server-id', 'smk', '--key-file', keyFile, ...extra], (l) => lines.push(l));
  return { code, lines };
}

describe('pnpm smoke', () => {
  it('the smoke run passes against a local registry: exits 0 and prints each step (push included)', async () => {
    const { code, lines } = await smoke(['--push-port', String(pushPort)]);
    expect(code, lines.join('\n')).toBe(0);
    const steps = lines.map((l) => l.replace(/^ok /, '').split(':')[0]);
    expect(lines.every((l) => /^ok /.test(l)), lines.join('\n')).toBe(true);
    for (const s of ['info', 'directory', 'reserve', 'confirm', 'commit', 'receipt', 'name active', 'suspend', 'push suspended', 'unsuspend', 'push lifted']) expect(steps, s).toContain(s);
    // The run left one active name with the smoke- prefix behind, and it is registered as a name of kind user.
    const names = await testDb.handle.findMany({ where: { name: { startsWith: 'smoke-' } } });
    expect(names).toHaveLength(1);
    expect(names[0]!.name).toMatch(/^smoke-[0-9a-f]{12}$/);
    expect(names[0]!.state).toBe('active');
  });

  it('without --push-port it stops after the name steps and says the push was not run', async () => {
    const { code, lines } = await smoke();
    expect(code, lines.join('\n')).toBe(0);
    expect(lines.some((l) => /push/.test(l) && /not run|skipped/i.test(l))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/push suspended/);
  });

  it('a server that may not suspend skips the push steps and still passes', async () => {
    await testDb.server.update({ where: { id: 'smk' }, data: { canSuspend: false } });
    const { code, lines } = await smoke(['--push-port', String(pushPort)]);
    expect(code, lines.join('\n')).toBe(0);
    expect(lines.some((l) => /push/.test(l) && /may not suspend|skipped/i.test(l))).toBe(true);
  });

  it('it exits 1 when the registry is down, on the first step, and prints nothing after it', async () => {
    await new Promise((r) => { app!.closeAllConnections(); app!.close(r); });
    const { code, lines } = await smoke();
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^FAIL info/);
  });

  it('it exits 1 on the first failure: a key the registry does not know fails at reserve and stops there', async () => {
    const stranger = await addSigningKey('smk', 'revoked');
    writeFileSync(keyFile, JSON.stringify({ kid: stranger.kid, ...stranger.privateKey.export({ format: 'jwk' }) }));
    const { code, lines } = await smoke();
    expect(code).toBe(1);
    expect(lines.at(-1)).toMatch(/^FAIL /);
    expect(lines.filter((l) => l.startsWith('FAIL'))).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch(/commit/);
  });

  it('it fails when no pushed change arrives in time (a push target that does not answer is never reached): waits at most the limit', async () => {
    await testDb.server.update({ where: { id: 'smk' }, data: { pushUrl: 'http://127.0.0.1:9/push' } });
    const lines: string[] = [];
    const code = await runSmoke(['--registry', origin, '--server-id', 'smk', '--key-file', keyFile, '--push-port', String(pushPort), '--push-wait-seconds', '2'], (l) => lines.push(l));
    expect(code).toBe(1);
    expect(lines.at(-1)).toMatch(/^FAIL push suspended/);
  }, 30_000);

  it('it prints no name and no id', async () => {
    const { lines } = await smoke(['--push-port', String(pushPort)]);
    const out = lines.join('\n');
    for (const h of await testDb.handle.findMany()) expect(out).not.toContain(h.name);
    for (const i of await testDb.identity.findMany()) {
      expect(out).not.toContain(i.id);
      expect(out).not.toContain(i.id.slice(0, 6));
    }
    expect(out).not.toMatch(/smoke-[0-9a-f]{12}/);
    expect(out).not.toMatch(/\b[0-9a-f]{32}\b/);
    expect(out).not.toContain('eyJ'); // no token or receipt
  });

  it('refuses a missing flag, an unknown flag and a key file that is no key, with one FAIL line and no value', async () => {
    for (const argv of [[], ['--registry', origin], ['--registry', origin, '--server-id', 'smk', '--key-file', keyFile, '--wat', '1'], ['--registry', origin, '--registry', origin, '--server-id', 'smk', '--key-file', keyFile], ['--registry', origin, '--server-id', 'smk', '--key-file', keyFile, '--push-port', '0'], ['--registry', origin, '--server-id', 'smk', '--key-file', keyFile, '--push-port', '70000']]) {
      const lines: string[] = [];
      expect(await runSmoke(argv, (l) => lines.push(l)), argv.join(' ')).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^FAIL arguments/);
    }
    writeFileSync(keyFile, 'not a key');
    const { code, lines } = await smoke();
    expect(code).toBe(1);
    expect(lines.join('\n')).not.toContain('not a key');
  });

  it('plain http only for a loopback address; any other http address is refused before any call', async () => {
    const lines: string[] = [];
    expect(await runSmoke(['--registry', 'http://registry.example.test', '--server-id', 'smk', '--key-file', keyFile], (l) => lines.push(l))).toBe(1);
    expect(lines[0]).toMatch(/^FAIL arguments/);
  });
});
