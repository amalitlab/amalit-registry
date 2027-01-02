import type { KeyInfo } from './keyLine.js';

/**
 * A refusal of an operator operation. It carries one fixed REASON word, which a script prints as `failed: <reason>`; it
 * carries nothing else (U5: no value in an error). The words are a choice of R3a (amalit-registry#5), not of the plan.
 */
export const OPERATOR_REASONS = [
  'server-exists',
  'prefix-taken',
  'prefix-invalid',
  'key-invalid',
  'key-known',
  'url-invalid',
  'id-invalid',
  'server-unknown',
  'server-not-pending',
  'push-url-missing',
  'server-not-joined',
  'server-not-suspended',
  'server-not-revocable',
  'setting-unknown',
  'platform-claimant-exists',
  'setting-invalid',
  'nothing-to-set',
  'confirm-mismatch',
  // R3b (amalit-registry#6): server keys and the operator's lift
  'server-revoked',
  'key-unknown',
  // key-not-active: for server-key-replace --keep the key is `revoked` (an active or a retired key can be kept); for --retire the key is not `active`
  'key-not-active',
  'key-limit',
  'last-active-key',
  'suspension-not-open',
  'block-not-found',
  // R12a (amalit-registry#118): the put-back scripts
  'name-not-free',
  // #169: `name-restore` of a platform name (lib/platformNames.ts) as `active`, unless it is one the platform's organization may claim and the operator has named a joined server for it.
  'platform-name-reserved',
  'identity-exists',
  'not-in-restore-state',
  // R5a (amalit-registry#8): the reserved words
  'name-invalid',
  'name-claimed',
  'not-a-reserved-word',
  'fixed-reserved-word',
  // #43: server-key-replace leaves no active key unnamed unless --keep names it
  'key-unnamed',
  // #74: --keep-retired-before takes a date that is not a date, or is in the future
  'date-invalid',
  // R11 (amalit-registry#19): names-import. `names-invalid`: a line is not loadable and nothing was loaded. `names-conflicts`: the rest was
  // loaded and some names were left as they are (a live reservation, an active name, a word or retired row of the other kind).
  'names-invalid',
  'names-conflicts',
  // R12b (amalit-registry#127): feed-raise. `feed-not-raised`: the number is at or below the current one (the feed only moves up). `feed-raise-too-far`: one run raises it by more than the cap, or past the largest feed number.
  'feed-not-raised',
  'feed-raise-too-far',
  // R14a (amalit-registry#21): reissue-open. `reissue-already-open`: a run exists. `reissue-key-left`: a key already in `reissue_only` (a run's
  // leftover). `no-current-key`: there is no key to retire. `old-key-enabled`: the KMS still lets the old key sign (F1). `key-known` also
  // refuses a new kid the table already holds, in any state.
  'reissue-already-open',
  'reissue-key-left',
  'no-current-key',
  'old-key-enabled',
  // R14a: `registry-key-add` and `registry-key-rotate` refuse while a run exists (a rotate of a `verify_only` key would demote the run's new key).
  'reissue-running',
  // R14b (amalit-registry#22): reissue-issue and reissue-close. The phase: `reissue-not-open` (no run), `reissue-not-presenting` (judged
  // already), `reissue-not-judged` (not yet). The judging: `reissue-server-suspended` (lift or revoke it first), `reissue-servers-not-done`
  // (its lines name the joined servers that have not sent `done`: server ids, never a name). Settling: `reissue-ambiguous` (the server has
  // two ids for the name), `reissue-no-held-note`, `reissue-no-exposed-note` (the server's notes for the name are all under a key other
  // than the exposed one: its receipt is still good), `reissue-name-held-elsewhere` (another server already has the name: a `clean` or
  // `settled` note, or a held note under another key), `reissue-id-has-name` (the id is settled `issue` for another name in this run, or held for one under another key),
  // `reissue-name-settled` (a refusal of a `clean` or `settled` note, whose receipt may be fetched already), `reissue-no-linked-note`,
  // `reissue-no-note` (nothing of that server for that name). The
  // close: `reissue-linked-open` (a linked note is unsettled), `reissue-linked-incomplete` (its lines name the joined servers that have not
  // sent `linkedDone`), `digest-key-mismatch` (the wrapping key named is not the run's), `digest-key-not-disabled` (the run is closed but the
  // KMS refused to disable the wrapping key: its lines say what to do by hand).
  'reissue-not-open',
  'reissue-not-presenting',
  'reissue-not-judged',
  'reissue-server-suspended',
  'reissue-servers-not-done',
  'reissue-ambiguous',
  'reissue-no-held-note',
  'reissue-no-exposed-note',
  'reissue-name-held-elsewhere',
  'reissue-id-has-name',
  'reissue-name-settled',
  'reissue-no-linked-note',
  'reissue-no-note',
  'reissue-linked-open',
  'reissue-linked-incomplete',
  'digest-key-mismatch',
  'digest-key-not-disabled',
  // R15 (amalit-registry#23): rehome. `rehome-already-open`: a run exists. `server-not-revoked`: X must be revoked first (`server-revoke`).
  // `rehome-not-open`: settling or closing with no run. `rehome-note-unknown`: no such note. `rehome-name-settled`: another server's note
  // for the name is already approved.
  'rehome-already-open',
  'server-not-revoked',
  'rehome-not-open',
  'rehome-note-unknown',
  'rehome-name-settled',
  // `--all-single` was given a total that is no longer the number of notes: list again.
  'rehome-notes-changed',
] as const;

export type OperatorReason = (typeof OPERATOR_REASONS)[number];

export class OperatorError extends Error {
  /**
   * Public key ids (thumbprints), their state and dates, which a refusal shows the operator, `key-unnamed` only; never a key, never an identity id.
   * `lines` are further lines a script prints after `failed: <reason>`: counts and line numbers, never a value (`names-import`).
   */
  constructor(readonly reason: OperatorReason, readonly kids: readonly KeyInfo[] = [], readonly lines: readonly string[] = []) {
    super(reason);
    this.name = 'OperatorError';
  }
}
