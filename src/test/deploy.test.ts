/**
 * The deployment files (R12, amalit-registry#20) held to their rules where no docker or nginx is needed: the proxy's log of the name and
 * receipt routes has no client address, no body is logged, only the two public GET routes are cached, no sticky sessions, the compose file
 * runs two hosts from one image with the software signer marked test-only, and the CI job and `run.sh` do what the issue says.
 * (`deploy/two-hosts/run.sh` itself is run by the CI job `two-hosts`.)
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const http = read('deploy/nginx/registry-http.conf.example');
const locations = read('deploy/nginx/registry-locations.conf.example');
const production = read('deploy/nginx/registry.conf.example');
const twoHostsConf = read('deploy/two-hosts/nginx/default.conf');
const compose = read('deploy/two-hosts/docker-compose.yml');
const runSh = read('deploy/two-hosts/run.sh');
const workflow = read('.github/workflows/two-hosts.yml');
const code = (text: string) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

function formatOf(name: string): string {
  const m = new RegExp(`log_format\\s+${name}\\s+([^;]*);`).exec(code(http));
  if (!m) throw new Error(`no log_format ${name}`);
  return m[1]!;
}
function block(text: string, header: string): string {
  const at = text.indexOf(header);
  if (at < 0) throw new Error(`no ${header}`);
  const open = text.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  throw new Error('unbalanced');
}

describe('the proxy (deploy/nginx)', () => {
  it('the general format has time, method, route, status and timing; the name format has the same and NO client address', () => {
    const general = formatOf('registry');
    for (const v of ['$time_iso8601', '$request_method', '$uri', '$status', '$request_time']) expect(general).toContain(v);
    const names = formatOf('registry_noaddr');
    for (const v of ['$time_iso8601', '$request_method', '$uri', '$status', '$request_time']) expect(names).toContain(v);
    for (const banned of ['$remote_addr', '$http_x_forwarded_for', '$proxy_add_x_forwarded_for', '$realip_remote_addr', '$request_body', '$request_uri', '$request ', '$args', '$query_string', '$http_']) {
      expect(names, banned).not.toContain(banned);
    }
  });

  it('no log format anywhere logs a body, a query string or a request line (a redirect may use $request_uri: it is not logged)', () => {
    for (const text of [http, locations, production, twoHostsConf]) {
      const formats = [...code(text).matchAll(/log_format[^;]*;/g)].map((m) => m[0]).join('\n');
      expect(formats).not.toMatch(/\$request_body|\$request_uri|\$query_string|\$args|\$request\b(?!_)/);
    }
    expect(code(locations) + code(twoHostsConf)).not.toMatch(/\$request_body/);
  });

  it('the name and receipt routes are ONE case-insensitive location (the registry serves them in any letter case, requestLog NAME_PATHS is /i), with the format without the address and an error log that goes nowhere', () => {
    const src = read('src/api/requestLog.ts');
    expect(/const NAME_PATHS = \/(.+)\/i;/.exec(src)?.[1]).toBe('\\/+v1\\/+(names|receipts)(\\/|$)');
    const header = 'location ~* ^/+v1/+(names|receipts)(/|$)';
    const b = block(locations, header);
    expect(b).toMatch(/access_log\s+\S+\s+registry_noaddr;/);
    expect(b).toMatch(/error_log\s+\/dev\/null\s+crit;/);
    expect(b).not.toMatch(/proxy_cache\b/);
    // No case-sensitive prefix location for the two routes is left beside it.
    expect(code(locations)).not.toMatch(/location\s+\/v1\/(names|receipts)\//);
    // The route that is not a name route never uses the address-free format by accident, and the general log never covers a name route.
    expect(block(locations, 'location / ')).toMatch(/registry;/);
  });

  it('caches only the two public GET routes, with one cache zone, and never a signed route', () => {
    const cached = [...code(locations).matchAll(/proxy_cache\s+registry_public;/g)].length;
    expect(cached).toBe(2);
    expect(block(locations, 'location = /v1/servers')).toMatch(/proxy_cache registry_public;/);
    expect(block(locations, 'location = /.well-known/jwks.json')).toMatch(/proxy_cache registry_public;/);
    expect(block(locations, 'location / ')).not.toMatch(/proxy_cache\b/);
    expect([...code(http).matchAll(/proxy_cache_path/g)]).toHaveLength(1);
    expect(code(locations)).not.toMatch(/proxy_cache\s+(?!registry_public)/);
  });

  it('keeps no request body on disk: the body buffer is at least the registry\'s 256 kB limit; no body is logged', () => {
    expect(locations).toMatch(/client_body_buffer_size\s+256k;/);
    expect(locations).toMatch(/client_max_body_size\s+256k;/);
    expect(read('src/app.ts')).toMatch(/limit:\s*'256kb'/);
  });

  it('sets X-Forwarded-For from what nginx saw, and has no sticky session in any config', () => {
    expect(locations).toMatch(/proxy_set_header\s+X-Forwarded-For\s+\$remote_addr;/);
    for (const text of [production, twoHostsConf, locations, http]) expect(code(text)).not.toMatch(/\bip_hash\b|\bhash\s+\$|\bsticky\b|\bleast_conn\b/);
    expect(code(twoHostsConf)).toMatch(/server registry-a:4100;\s*server registry-b:4100;/);
  });

  it('the production example serves TLS for registry.amalit.ai, redirects port 80 without logging, and includes the shared files', () => {
    expect(production).toMatch(/server_name registry\.amalit\.ai;/);
    expect(production).toMatch(/listen 443 ssl;/);
    expect(production).toMatch(/return 301 https:\/\//);
    expect(production).toMatch(/include \/etc\/nginx\/registry\/registry-locations\.conf\.example;/);
    expect(production).toMatch(/include \/etc\/nginx\/registry\/registry-http\.conf\.example;/);
    expect(production).toMatch(/confirm on the host/i);
  });
});

describe('the two-host compose file and run', () => {
  it('two registry containers from ONE image, one database, a push target, a load balancer; the software signer is marked test-only', () => {
    expect(compose.split('\n').slice(0, 6).join('\n')).toMatch(/NOT FOR PRODUCTION/);
    for (const s of ['registry-a:', 'registry-b:', 'db:', 'push-target:', 'lb:']) expect(compose).toContain(`\n  ${s}`);
    expect([...compose.matchAll(/image: amalit-registry-two-hosts/g)].length).toBeGreaterThanOrEqual(1);
    expect(compose).toMatch(/SIGNER:\s*software/);
    expect(compose).toMatch(/NODE_ENV:\s*development/);
    expect(compose).not.toMatch(/NODE_ENV:\s*(test|production)/);
    expect(compose).toMatch(/SOFTWARE_SIGNER_JWK:\s*\$\{SOFTWARE_SIGNER_JWK:\?/); // one key, from the run, never written in the file
    expect(compose).not.toMatch(/"d"\s*:/);
    expect(compose).toMatch(/registry-a:\n\s+<<: \*registry\n\s*\n\s+registry-b:\n\s+<<: \*registry/);
  });

  it('run.sh: the smoke run and the contract suite through the load balancer, both containers counted, the proxy address check with a control, teardown', () => {
    for (const part of [
      'pnpm -s smoke --registry "$BASE"', 'vitest run --config deploy/two-hosts/vitest.config.ts', 'registry-a registry-b',
      'registry-names.log', 'control failed', 'down -v', 'trap cleanup EXIT', 'stop registry-a registry-b',
      '/V1/NAMES/check', '/v1/Receipts/x', // a differently cased name route reaches the same address-free log
      "grep -c '\"route\":\"/v1/", // only the routes the smoke and contract runs call: the containers' own /healthz checks do not count
    ]) expect(runSh, part).toContain(part);
    expect(runSh).toMatch(/BASE=http:\/\/localhost:8080/);
    // The one case left out of the balancer run is named, with its reason (the claim counter settles across hosts once a minute).
    expect(runSh).toMatch(/--testNamePattern '\^\(\?!\.\*the daily claim limit counts at the reserve\)'/);
    expect(runSh).toMatch(/eventual across them/);
    expect(runSh.split('\n')[0]).toBe('#!/usr/bin/env bash');
  });

  it('the CI job `two-hosts` runs run.sh on pull requests that touch src, prisma, packages or deploy', () => {
    expect(workflow).toMatch(/^name: two-hosts$/m);
    expect(workflow).toMatch(/^  two-hosts:$/m);
    for (const p of ["'src/**'", "'prisma/**'", "'packages/**'", "'deploy/**'"]) expect(workflow, p).toContain(p);
    expect(workflow).toMatch(/pull_request:/);
    expect(workflow).toMatch(/bash deploy\/two-hosts\/run\.sh/);
  });
});

describe('the build', () => {
  it('tsconfig.build.json compiles src only: scripts/ joined tsconfig.json for the type check, and a rootDir of src cannot hold it (pnpm build failed with TS6059)', () => {
    const build = JSON.parse(read('tsconfig.build.json')) as { include?: string[]; compilerOptions?: { rootDir?: string } };
    expect(build.compilerOptions?.rootDir).toBe('./src');
    expect(build.include).toEqual(['src/**/*']);
  });
});
