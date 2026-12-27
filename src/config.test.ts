import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';
import { newP256Jwk, publicOf } from './test/keys.js';
import { createSoftwareSigner } from './lib/signer.js';
import { resetDb, testDb } from './test/db.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOCKETS = fileURLToPath(new URL('./test/fixtures/reportSockets.mjs', import.meta.url));
const NODE_ARGS = ['--import', SOCKETS, '--import', 'tsx', 'src/index.ts'];
const VALID = { DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/db', REGISTRY_PUBLIC_URL: 'https://registry.example', KMS_KEY_ID: 'alias/registry' };

function refusal(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return e as ConfigError;
  }
  throw new Error('loadConfig accepted the environment');
}

describe('loadConfig', () => {
  it('a missing required variable is named', () => {
    const e = refusal({});
    expect(e.message).toContain('DATABASE_URL');
    expect(e.message).toContain('REGISTRY_PUBLIC_URL');
  });

  it('no value is echoed', () => {
    const e = refusal({ DATABASE_URL: 'not-a-url-MARKER', REGISTRY_PUBLIC_URL: 'x' });
    expect(e.message).toContain('DATABASE_URL');
    expect(e.message).not.toContain('MARKER');
    expect(e.stack ?? '').not.toContain('MARKER');
  });

  it('takes the defaults of the table', () => {
    const c = loadConfig({ ...VALID });
    expect(c).toMatchObject({
      databaseUrl: VALID.DATABASE_URL,
      publicUrl: VALID.REGISTRY_PUBLIC_URL,
      promiseUrl: 'https://github.com/amalitlab/amalit-registry/blob/main/docs/PROMISE.md',
      port: 4100,
      logLevel: 'info',
    });
    expect(c.nodeEnv).toBeUndefined();
    expect(loadConfig({ ...VALID, VITEST: 'true' }).logLevel).toBe('silent');
  });

  it('reads every variable', () => {
    const c = loadConfig({ ...VALID, PROMISE_URL: 'https://promise.example/P.md', PORT: '8080', LOG_LEVEL: 'WARN', NODE_ENV: 'production' });
    expect(c).toMatchObject({ promiseUrl: 'https://promise.example/P.md', port: 8080, logLevel: 'warn', nodeEnv: 'production' });
  });

  it('names each malformed variable and only those', () => {
    const e = refusal({ ...VALID, REGISTRY_PUBLIC_URL: 'https://registry.example/', PORT: '99999', LOG_LEVEL: 'loud-MARKER', PROMISE_URL: 'ftp://x' });
    expect(e.variables).toEqual(['LOG_LEVEL', 'PORT', 'PROMISE_URL', 'REGISTRY_PUBLIC_URL']);
    expect(e.message).not.toContain('MARKER');
  });

  it('refuses a database URL that is not postgres and an empty required variable', () => {
    expect(refusal({ ...VALID, DATABASE_URL: 'mysql://u@h/db' }).variables).toEqual(['DATABASE_URL']);
    expect(refusal({ ...VALID, REGISTRY_PUBLIC_URL: '  ' }).variables).toEqual(['REGISTRY_PUBLIC_URL']);
  });
});

describe('loadConfig: the rate limits and TRUST_PROXY_HOPS (R4)', () => {
  it('takes the defaults of the table', () => {
    const c = loadConfig({ ...VALID });
    expect(c.trustProxyHops).toBe(0);
    expect(c.limits).toEqual({
      publicPerMinute: 60,
      badSignaturePerMinute: 30,
      signedPerMinute: 600,
      reservePerMinute: 120,
      checkPerMinute: 20,
      suspendPerHour: 60,
      suspendedPerMinute: 120,
      changesPerMinute: 60,
      keysPerDay: 5,
    });
  });

  it('reads every limit and the hops', () => {
    const env = {
      ...VALID,
      TRUST_PROXY_HOPS: '2',
      LIMIT_PUBLIC_PER_MINUTE: '1',
      LIMIT_BAD_SIGNATURE_PER_MINUTE: '2',
      LIMIT_SIGNED_PER_MINUTE: '3',
      LIMIT_RESERVE_PER_MINUTE: '4',
      LIMIT_CHECK_PER_MINUTE: '5',
      LIMIT_SUSPEND_PER_HOUR: '6',
      LIMIT_SUSPENDED_PER_MINUTE: '7',
      LIMIT_CHANGES_PER_MINUTE: '8',
      LIMIT_KEYS_PER_DAY: '9',
    };
    const c = loadConfig(env);
    expect(c.trustProxyHops).toBe(2);
    expect(Object.values(c.limits)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('names a limit that is zero, negative or not a whole number, and hops that are not a count', () => {
    const e = refusal({ ...VALID, LIMIT_SIGNED_PER_MINUTE: '0', LIMIT_CHECK_PER_MINUTE: '-1', LIMIT_PUBLIC_PER_MINUTE: '1.5', TRUST_PROXY_HOPS: 'true' });
    expect(e.variables).toEqual(['LIMIT_CHECK_PER_MINUTE', 'LIMIT_PUBLIC_PER_MINUTE', 'LIMIT_SIGNED_PER_MINUTE', 'TRUST_PROXY_HOPS']);
  });
});

describe('loadConfig: the signer (#4)', () => {
  const BASE = { DATABASE_URL: VALID.DATABASE_URL, REGISTRY_PUBLIC_URL: VALID.REGISTRY_PUBLIC_URL };

  it('the default signer is kms, and it needs KMS_KEY_ID', () => {
    expect(refusal({ ...BASE }).variables).toEqual(['KMS_KEY_ID']);
    expect(loadConfig({ ...BASE, KMS_KEY_ID: 'alias/registry' }).signer).toEqual({ kind: 'kms', kmsKeyId: 'alias/registry' });
  });

  it('the software signer needs a P-256 private JWK in SOFTWARE_SIGNER_JWK', () => {
    const jwk = newP256Jwk();
    const signer = loadConfig({ ...BASE, NODE_ENV: 'test', SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk) }).signer;
    expect(signer.kind === 'software' && signer.privateJwk).toEqual(jwk);
    // The private key is not an enumerable member: JSON, a log line or a spread of the config does not carry it.
    expect(JSON.stringify(signer)).toBe('{"kind":"software"}');
    expect({ ...signer }).toEqual({ kind: 'software' });
    for (const bad of [undefined, 'not json', JSON.stringify(publicOf(jwk)), JSON.stringify({ ...jwk, crv: 'P-384' }), JSON.stringify({ ...jwk, d: 'AAAA' }), '[]']) {
      expect(refusal({ ...BASE, NODE_ENV: 'test', SIGNER: 'software', SOFTWARE_SIGNER_JWK: bad }).variables).toEqual(['SOFTWARE_SIGNER_JWK']);
    }
  });

  it('production refuses the software signer', () => {
    const jwk = newP256Jwk();
    const e = refusal({ ...BASE, SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk), NODE_ENV: 'production' });
    expect(e.variables).toEqual(['SIGNER']);
    expect(loadConfig({ ...BASE, KMS_KEY_ID: 'alias/registry', NODE_ENV: 'production' }).signer.kind).toBe('kms');
  });

  it('the software signer is accepted only under NODE_ENV exactly development or test (an allow-list, #36 item 1)', () => {
    const jwk = newP256Jwk();
    const software = { ...BASE, SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk) };
    for (const nodeEnv of ['Production', 'PRODUCTION', 'prod', 'staging', 'Development', 'TEST', undefined, '', '  ']) {
      const env = nodeEnv === undefined ? software : { ...software, NODE_ENV: nodeEnv };
      expect(refusal(env).variables, `NODE_ENV=${String(nodeEnv)}`).toEqual(['SIGNER']);
    }
    for (const nodeEnv of ['development', 'test']) {
      expect(loadConfig({ ...software, NODE_ENV: nodeEnv }).signer.kind).toBe('software');
    }
    // The KMS signer is not bound by it, whatever the spelling.
    for (const nodeEnv of ['Production', 'prod', undefined]) {
      const env = { ...BASE, KMS_KEY_ID: 'alias/registry', ...(nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv }) };
      expect(loadConfig(env).signer.kind).toBe('kms');
    }
  });

  it('the allowed NODE_ENV counts after trimming, as every variable does (#42 item 3)', () => {
    const software = { ...BASE, SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(newP256Jwk()) };
    for (const nodeEnv of [' test ', 'development\n', '\tdevelopment']) expect(loadConfig({ ...software, NODE_ENV: nodeEnv }).signer.kind).toBe('software');
    expect(loadConfig({ ...software, NODE_ENV: ' test ' }).nodeEnv).toBe('test');
  });

  it('refuses another SIGNER, and a refusal never echoes the private key', () => {
    expect(refusal({ ...BASE, SIGNER: 'hsm', KMS_KEY_ID: 'alias/registry' }).variables).toEqual(['SIGNER']);
    const jwk = newP256Jwk();
    const e = refusal({ ...BASE, NODE_ENV: 'test', SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify({ ...jwk, crv: 'P-384' }) });
    expect(`${e.message}\n${e.stack ?? ''}`).not.toContain(jwk.d);
  });
});

describe('src/index.ts', () => {
  it('the boot refuses', () => {
    const r = spawnSync(process.execPath, NODE_ARGS, { cwd: ROOT, env: {}, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^config\.invalid: .*\bDATABASE_URL\b/m);
    expect(r.stderr).toMatch(/^config\.invalid: .*\bREGISTRY_PUBLIC_URL\b/m);
    expect(r.stderr).not.toMatch(/canary\.(listen|connect)/);
    expect(r.stdout).toBe('');
  }, 60_000);

  it('a refused boot prints no value, even of a valid variable (SECURITY F3)', () => {
    const env = { DATABASE_URL: 'postgresql://u:PWMARKER@127.0.0.1:1/db', REGISTRY_PUBLIC_URL: 'https://registry.example/', PORT: 'PORTMARKER', KMS_KEY_ID: 'alias/KMSMARKER' };
    const r = spawnSync(process.execPath, NODE_ARGS, { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^config\.invalid: PORT REGISTRY_PUBLIC_URL$/m);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/PWMARKER|PORTMARKER|KMSMARKER|registry\.example/);
  }, 60_000);

  it('control: with a valid configuration the same run opens its port, and SIGTERM ends it with 0', async () => {
    // The boot checks the signer against the table (#4): a software signer, and its key as the current row.
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    await resetDb();
    await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(jwk), state: 'current' } });
    const env = { DATABASE_URL: process.env.DATABASE_URL, REGISTRY_PUBLIC_URL: VALID.REGISTRY_PUBLIC_URL, NODE_ENV: 'test', SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk) };
    const child = spawn(process.execPath, NODE_ARGS, { cwd: ROOT, env: { ...env, PORT: '0', LOG_LEVEL: 'silent' } });
    let stderr = '';
    const listened = new Promise<void>((resolve) => {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.includes('canary.listen')) resolve();
      });
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    await listened;
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(stderr).not.toContain('config.invalid');
    expect(stderr).not.toContain(jwk.d);
    await testDb.$disconnect();
  }, 60_000);
});
