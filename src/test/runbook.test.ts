/**
 * The runbook (R12, amalit-registry#20): `docs/RUNBOOK.md` is held to what the code reads and what the scripts are, and to the rules
 * of the restore step that the gate pinned (Xan 8127069432: the step never names `operator_events` as its source of revocations and
 * blocks; in the restore state `names/check` works and `names/reserve` is refused).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONFIG_VARIABLES } from '../config.js';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const runbook = read('docs/RUNBOOK.md');

/** The text of the section whose heading line starts with `heading`, to the next heading of the same or a higher level. */
function section(text: string, heading: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(heading));
  if (at < 0) throw new Error(`no section ${heading}`);
  const level = /^#+/.exec(lines[at]!)![0].length;
  const end = lines.findIndex((l, i) => i > at && /^#+ /.test(l) && /^#+/.exec(l)![0].length <= level);
  return lines.slice(at, end < 0 ? undefined : end).join('\n');
}

describe('the runbook', () => {
  it('has its sections in the order the issue gives', () => {
    const at = ['By hand, once', 'Settings', 'First deployment', 'Operating', 'Backups', 'Logs', 'Monitoring', 'The promise on this host'].map((h) => runbook.search(new RegExp(`^## .*${h}`, 'm')));
    expect(at.every((i) => i >= 0), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("the restore step does not name `operator_events` as the source for re-applying revocations and blocks", () => {
    const step = section(runbook, '## Backups');
    expect(step).toMatch(/restore/i);
    expect(step).toMatch(/record kept outside the database/i);
    // Where the step mentions the table at all, it says the table is lost with the database; it never says to read it for the re-applying.
    for (const line of step.split('\n').filter((l) => /operator_events/.test(l))) {
      expect(line, line).toMatch(/lost|same database|never|not/i);
    }
    expect(step).not.toMatch(/re-appl[^.\n]*from (the )?`?operator_events/i);
    expect(step).not.toMatch(/from the event log/i);
  });

  it('the restore step carries the QAJK steps in order: closed to servers, feed raise before re-applying suspensions, names, identity numbers, deletion of the reports', () => {
    const step = section(runbook, '## Backups');
    const at = [/names\/check/, /admin:feed-raise --to/, /re-applies? the missing suspensions/i, /admin:name-restore/, /admin:identity-restore/, /deleted once names and numbers are back/i].map((r) => step.search(r));
    expect(at.every((i) => i >= 0), String(at)).toBe(true);
    expect(at.slice(1, 3)).toEqual([...at.slice(1, 3)].sort((a, b) => a - b)); // the raise comes before the re-applying
    expect(step).toMatch(/503/);
    expect(step).toMatch(/names\/reserve/);
    expect(step).toMatch(/1,000,000/);
    expect(step).toMatch(/\bnever beside a name\b/i);
    expect(step).toMatch(/3 days/);
  });

  it("the settings table names every variable `src/config.ts` reads, and no other (but the two scripts' own: MIGRATE_DATABASE_URL and OPERATOR)", () => {
    const table = section(runbook, '## Settings');
    const named = [...table.matchAll(/^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/gm)].map((m) => m[1]!);
    expect(new Set(named).size, 'a variable twice').toBe(named.length);
    expect([...named].sort()).toEqual([...CONFIG_VARIABLES, 'MIGRATE_DATABASE_URL', 'OPERATOR'].sort());
    for (const line of table.split('\n').filter((l) => /^\|\s*`/.test(l))) expect(line.split('|').length, line).toBeGreaterThanOrEqual(5); // name, default, production, meaning
  });

  it("names every `admin:` script in package.json", () => {
    const scripts = Object.keys((JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts).filter((s) => s.startsWith('admin:'));
    expect(scripts.length).toBeGreaterThan(10);
    const operating = section(runbook, '## Operating');
    for (const s of scripts) expect(operating, s).toContain(`pnpm ${s}`);
  });

  it('first deployment: boot checks, then names-import (docs/MIGRATION.md), then server-approve', () => {
    const first = section(runbook, '## First deployment');
    const at = [/\/healthz/, /admin:registry-key-add/, /admin:names-import/, /admin:server-add/, /admin:server-approve/, /admin:server-set/, /pnpm smoke/].map((r) => first.search(r));
    expect(at.every((i) => i >= 0), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(first).toMatch(/docs\/MIGRATION\.md/);
    // The smoke run signs as a server the operator holds a key for: the first server's own run has no push, the push half uses a throw-away server.
    expect(first).toMatch(/that server's own key file/);
    expect(first).toMatch(/\*\*without\*\* `--push-port`/);
    expect(first).toMatch(/throw-away server/);
    expect(first).toMatch(/only after the first server has claimed its names/);
    expect(first).toMatch(/admin:server-revoke --id smoke-1/);
    expect(first).toMatch(/must never push to it/);
  });

  it('every command and the compose file set NODE_ENV=development, never test, and say a software key is for tests only', () => {
    expect(runbook).toMatch(/NODE_ENV=development/);
    expect(runbook).not.toMatch(/NODE_ENV=test/);
    const compose = read('deploy/two-hosts/docker-compose.yml');
    expect(compose).toMatch(/NODE_ENV:\s*development/);
    expect(compose.split('\n').slice(0, 12).join('\n')).toMatch(/not production|never production|test only|NOT FOR PRODUCTION/i);
  });

  it('the daily mail carries stats and, of the events, only time, action and count; never admin:events rows', () => {
    const monitoring = section(runbook, '## Monitoring');
    expect(monitoring).toMatch(/admin:stats/);
    expect(monitoring).not.toMatch(/mail[^\n]*admin:events/i);
    expect(monitoring).toMatch(/time, (the )?action and (the )?count/i);
    expect(monitoring).toMatch(/\/healthz/);
    expect(monitoring).toMatch(/push-failing/);
  });

  it('says where the registry runs, that it holds no secret, that the smoke run leaves one name each run, and what to confirm on the host', () => {
    expect(runbook).toMatch(/registry\.amalit\.ai/);
    expect(runbook).toMatch(/United States/);
    expect(runbook).toMatch(/confirm on the host/i);
    expect(runbook).toMatch(/one `active` name|one active name/i);
    expect(runbook).toMatch(/own (PostgreSQL )?cluster/i);
    expect(runbook).toMatch(/3 days/);
    expect(runbook).toMatch(/14 days/);
    expect(runbook).not.toMatch(/-----BEGIN|"d"\s*:|AKIA[0-9A-Z]{8}/);
  });

  it('the R14 statement: a third party verifying from the JWKS may accept an exposed key for up to 5 minutes after reissue-open', () => {
    expect(runbook).toMatch(/max-age=300/);
    expect(runbook).toMatch(/5 minutes/);
    expect(runbook).toMatch(/reissue-open/);
  });

  it('the README links the runbook and says where the registry runs', () => {
    const readme = read('README.md');
    expect(readme).toMatch(/docs\/RUNBOOK\.md/);
    expect(readme).toMatch(/registry\.amalit\.ai/);
  });
});
