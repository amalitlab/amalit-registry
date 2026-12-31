# Changelog: @amalit/registry-client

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
