import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOCKETS = fileURLToPath(new URL('./test/fixtures/reportSockets.mjs', import.meta.url));
const NODE_ARGS = ['--import', SOCKETS, '--import', 'tsx', 'src/index.ts'];
const VALID = { DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/db', REGISTRY_PUBLIC_URL: 'https://registry.example' };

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
    const env = { DATABASE_URL: 'postgresql://u:PWMARKER@127.0.0.1:1/db', REGISTRY_PUBLIC_URL: 'https://registry.example/', PORT: 'PORTMARKER' };
    const r = spawnSync(process.execPath, NODE_ARGS, { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^config\.invalid: PORT REGISTRY_PUBLIC_URL$/m);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/PWMARKER|PORTMARKER|registry\.example/);
  }, 60_000);

  it('control: with a valid configuration the same run opens its port, and SIGTERM ends it with 0', async () => {
    const child = spawn(process.execPath, NODE_ARGS, { cwd: ROOT, env: { ...VALID, PORT: '0', LOG_LEVEL: 'silent' } });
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
  }, 60_000);
});
