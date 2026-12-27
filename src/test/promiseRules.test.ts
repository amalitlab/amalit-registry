/**
 * The promise and the code, kept together (R10, amalit-registry#18). `docs/PROMISE.md` says what the registry keeps and never keeps; the
 * rules U1 to U14 of the plan (A8) are what hold that sentence up. This table names, for each rule, the test or boot check that holds it,
 * and the test asserts that each named file exists, so a renamed or deleted check cannot leave a rule held by nothing.
 *
 * Two rules have an exception the page states, and the table copies it so a reader of the rule sees the same limits as a reader of the page:
 * U1 and U6 do not hold for the short-lived sealed copy (the receipt's sealed form, kept for the window of a sign-up or a rename), and
 * not for the notes of the two emergency procedures (the registry's key replacement, and the move of a person's home). Those are described in
 * "Where our promise ends" on the page, and their own tests are named in the rows.
 *
 * What this test does not do: it does not run the named checks (the suite does), and a file that exists may still not test the rule. The
 * table is a map for a reviewer, and the reviewers of a change to a row are the ones who check it against the file.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');

/**
 * The SHA-256 of `docs/PROMISE.md` as Holger approved it (draft v5, QAJI, published in amalit-registry#112).
 * This page changes only with Holger's approval (P-24). Update the hash in the same pull request that carries his approval.
 */
const APPROVED_PROMISE_SHA256 = '0c39065c1832b378eebe318b87d3b5e0cec15d73e5ddbb1df251863fb5a838e2';

interface Holder {
  /** A test file or a boot check the rule rests on, relative to the repository root. */
  file: string;
  /** What in that file holds the rule, in words. */
  what: string;
}

interface Rule {
  id: string;
  rule: string;
  /** The page's exception to this rule, when it has one (U1 and U6). */
  exception?: string;
  /** Who holds it: files that exist, or `runbook` for a rule held by the operator's runbook (R12), which is not code. */
  holders: Holder[] | { runbook: string };
}

export const SEALED_COPY_AND_NOTES =
  'Apart from the short-lived sealed copy and the emergency notes described on the page (the registry\'s key replacement and the move of a person\'s home).';

export const RULES: Rule[] = [
  {
    id: 'U1',
    rule: 'No column, table or foreign key joins a handle to an id.',
    exception: SEALED_COPY_AND_NOTES,
    holders: [
      { file: 'src/test/schema.test.ts', what: 'the two tables have only their columns; the database refuses a row that joins them' },
      { file: 'src/test/schemaRules.test.ts', what: 'the schema rules over every table and column' },
    ],
  },
  {
    id: 'U2',
    rule: 'No timestamp on either table, and no id that encodes time.',
    holders: [
      { file: 'src/test/identityIds.test.ts', what: '10,000 ids: no prefix sorts by creation order, no fixed bits' },
      { file: 'src/test/schema.test.ts', what: 'no moment is stored next to a name or an id' },
    ],
  },
  {
    id: 'U3',
    rule: 'The two writes never share a transaction or a moment.',
    holders: [
      { file: 'src/lib/confirmCommit.test.ts', what: 'confirm writes only handles; the id comes out of memory' },
      { file: 'src/lib/identityPool.test.ts', what: 'the padding ids and the pool' },
    ],
  },
  {
    id: 'U4',
    rule: 'Logs hold no name and no id: a request id, the route, the result and the timing, and the calling server except on the name routes.',
    holders: [
      { file: 'src/test/canaryCycle.test.ts', what: 'the canary over a whole life of a name and an identity, every route' },
      { file: 'src/api/requestLog.test.ts', what: 'the request line names the calling server, and not on the name routes' },
    ],
  },
  {
    id: 'U5',
    rule: 'Errors carry codes, not values.',
    holders: [
      { file: 'src/test/canaryCycle.test.ts', what: 'every kind of refusal in the cycle, and an internal error with a marker in its message' },
      { file: 'src/lib/errors.test.ts', what: 'an error carries its code and nothing else' },
    ],
  },
  {
    id: 'U6',
    rule: 'Receipts and links are never stored readable.',
    exception: SEALED_COPY_AND_NOTES,
    holders: [
      { file: 'src/lib/seal.test.ts', what: 'the seal: what is stored is sealed under a key the registry does not store' },
      { file: 'src/lib/confirmCommit.test.ts', what: 'the stored hash is the hash of the token, and a key derived from it opens nothing' },
    ],
  },
  {
    id: 'U7',
    rule: 'The database keeps no statement history; outside development and test the registry refuses to start if it does.',
    holders: [
      { file: 'src/lib/assertDatabaseKeepsNoHistory.ts', what: 'the boot check, at boot only' },
      { file: 'src/lib/assertDatabaseKeepsNoHistory.test.ts', what: 'every rule, every value, a real database and a booted child' },
    ],
  },
  {
    id: 'U8',
    rule: 'Nothing in front of the registry records bodies.',
    holders: { runbook: 'the operator runbook (R12); the registry cannot see its proxy' },
  },
  {
    id: 'U9',
    rule: 'Error tracking sends no request data.',
    holders: [{ file: 'src/test/canaryCycle.test.ts', what: 'the error-report door is captured with the logs and holds no marker' }],
  },
  {
    id: 'U10',
    rule: 'No operator command takes a name and an id together.',
    holders: [
      { file: 'src/lib/recordOperatorEvent.test.ts', what: 'holdsNameAndId judges the whole row of an event' },
      { file: 'src/admin/events.test.ts', what: 'no row holds both a name and an id' },
    ],
  },
  {
    id: 'U11',
    rule: 'The promise is published: docs/PROMISE.md, linked from GET /v1/info. It changes only with Holger\'s approval.',
    holders: [
      { file: 'src/api/public.test.ts', what: 'GET /v1/info links the promise' },
      { file: 'src/test/promiseRules.test.ts', what: 'the page has the approved hash (below)' },
    ],
  },
  {
    id: 'U12',
    rule: 'The key service sees digests only.',
    holders: [
      { file: 'src/lib/signer.test.ts', what: 'a KMS signs a digest and records every call' },
      { file: 'src/lib/signCompact.test.ts', what: 'the compact signature over a digest' },
    ],
  },
  {
    id: 'U13',
    rule: 'Nothing stored pairs a server with the moment of a claim.',
    holders: [
      { file: 'src/test/schema.test.ts', what: 'server_counters holds day totals only' },
      { file: 'src/api/claim.test.ts', what: 'a released or lapsed reservation stays counted; the registry keeps no server beside a reservation' },
      { file: 'src/test/canaryCycle.test.ts', what: 'no request line of a name route names a server' },
    ],
  },
  {
    id: 'U14',
    rule: 'The registry does not know which server holds which id.',
    holders: [
      { file: 'src/test/schema.test.ts', what: 'a suspension holds an id and a server (restrict, not cascade); nothing else pairs them' },
      { file: 'src/lib/suspend.test.ts', what: 'who may lift a suspension' },
    ],
  },
];

describe('the promise and its rules', () => {
  it('has a rule for each of U1 to U14, in order', () => {
    expect(RULES.map((r) => r.id)).toEqual(Array.from({ length: 14 }, (_, i) => `U${i + 1}`));
  });

  it('names for every rule a check whose file exists (or the runbook, for the one rule that is not code)', () => {
    for (const rule of RULES) {
      if ('runbook' in rule.holders) {
        expect(rule.id, 'only U8 is held by the runbook').toBe('U8');
        continue;
      }
      expect(rule.holders.length, `${rule.id} has no check`).toBeGreaterThan(0);
      for (const holder of rule.holders) {
        expect(holder.what, `${rule.id}: ${holder.file} says what it holds`).not.toBe('');
        expect(existsSync(resolve(ROOT, holder.file)), `${rule.id}: ${holder.file} does not exist`).toBe(true);
      }
    }
  });

  it('copies the page\'s exceptions to U1 and U6, and to no other rule', () => {
    expect(RULES.filter((r) => r.exception !== undefined).map((r) => r.id)).toEqual(['U1', 'U6']);
    const page = readFileSync(resolve(ROOT, 'docs/PROMISE.md'), 'utf8');
    expect(page).toContain('Apart from the short-lived sealed copy and the emergency notes described below');
  });

  it('a file that exists is a file of this repository, not a path out of it', () => {
    for (const rule of RULES) {
      if ('runbook' in rule.holders) continue;
      for (const holder of rule.holders) expect(holder.file.startsWith('src/'), `${rule.id}: ${holder.file}`).toBe(true);
    }
  });

  it('docs/PROMISE.md has the approved hash', () => {
    const page = readFileSync(resolve(ROOT, 'docs/PROMISE.md'));
    expect(createHash('sha256').update(page).digest('hex')).toBe(APPROVED_PROMISE_SHA256);
  });

  it('the hash test fails on one changed character (a check of the check)', () => {
    const page = readFileSync(resolve(ROOT, 'docs/PROMISE.md'), 'utf8');
    const changed = page.replace('exactly', 'exactly ');
    expect(changed).not.toBe(page);
    expect(createHash('sha256').update(changed).digest('hex')).not.toBe(APPROVED_PROMISE_SHA256);
  });
});
