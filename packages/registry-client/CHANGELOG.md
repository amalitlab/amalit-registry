# Changelog: @amalit/registry-client

## 0.1.5

No API change: every export and method of 0.1.4 is as it was. The first version `publish.yml` stages with `npm stage publish`
(#163): the Trusted Publisher allows staging only, and a maintainer approves the staged version on npmjs.com before it goes live.
0.1.4 was published by hand, so the first staged run needs a new version.

## 0.1.4

No API change: every export and method of 0.1.3 is as it was. The first version meant to be published by `publish.yml` with npm's
trusted publishing (#153, #155).

- `package.json` names its repository (`git+https://github.com/amalitlab/amalit-registry.git`, directory `packages/registry-client`), as npm's
  trusted publishing requires (#154, `16c0566cc5`).
- The pack check (`scripts/check-pack.mjs`, run by `prepublishOnly` and by `publish.yml`) refuses a tarball whose manifest names another
  repository or none (#154).

## 0.1.3

Additive: nothing a 0.1.2 caller uses changed (a test calls the 0.1.2 exports and methods).

- `RegistryClient.reissue(input)` (`POST /v1/receipts/reissue`, R14a and R14b): `held`, `gone`, `orphaned`, `done`, `linked`, `linkedDone`. A
  `held` item is answered `noted`, `issued` (with the new receipt), `review`, `refused`, or `refused` with a code (`RECEIPT_INVALID`,
  `NOT_HOLDER`, `RECEIPT_STALE`, `REISSUE_CLOSED`). An item refused with `REISSUE_CLOSED` is a good receipt: keep it.
- `RegistryClient.rehome(input)` (`POST /v1/receipts/rehome`, R15): `noted`, `review`, `refused` or `issued` with the new receipt.
- Both are `async`: a bad call is a rejected promise, not a synchronous throw.
- A whole call refused rejects with a `RegistryClientError` carrying the registry's code: `REISSUE_CLOSED`, `REISSUE_NOTE_LIMIT`, `REHOME_CLOSED`,
  `RECEIPT_INVALID`, `RECEIPT_STALE`, `BAD_REQUEST`, `RATE_LIMITED`. New exports `REISSUE_CALL_CODES`, `REHOME_CALL_CODES`,
  `REISSUE_ITEM_CODES`, their types, and `isReissueCallCode`, `isRehomeCallCode`. An answer the client does not know rejects the call
  (`REGISTRY_UNAVAILABLE`); it is never read as success. No error carries a receipt, name or id.
- `FakeRegistry` (`./fake`): the same two routes and codes, including `REISSUE_NOTE_LIMIT` (option `maxNotesPerServer`), with the operator steps
  `openReissue`, `judgeReissue`, `settleReissue`, `closeReissue`, `openRehome`, `settleRehome`, `closeRehome`.
