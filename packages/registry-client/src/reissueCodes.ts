/**
 * The codes the reissue and rehome routes answer, as values a caller can switch on (amalit-registry#149). A WHOLE call refused rejects with a
 * `RegistryClientError` whose `code` is one of these; an ITEM refused comes back inside the answer (`ReissueHeldResult`). Checked against the route code (`src/api/receipts.ts`, `presentForReissue`, `presentForRehome`). `REISSUE_OPEN` is not
 * one of them: the registry answers it on `confirm` (a rename with a receipt under a `reissue_only` key), not on these routes. A code the client does
 * not list is still a rejection, never a success: use {@link isReissueCallCode} and {@link isRehomeCallCode} to tell the known ones.
 */
export const REISSUE_CALL_CODES = ['REISSUE_CLOSED', 'REISSUE_NOTE_LIMIT', 'BAD_REQUEST', 'RATE_LIMITED'] as const;
export type ReissueCallCode = (typeof REISSUE_CALL_CODES)[number];

export const REHOME_CALL_CODES = ['REHOME_CLOSED', 'RECEIPT_INVALID', 'RECEIPT_STALE', 'BAD_REQUEST', 'RATE_LIMITED'] as const;
export type RehomeCallCode = (typeof REHOME_CALL_CODES)[number];

/** The codes one `held` item can be refused with on the reissue route. `REISSUE_CLOSED` is a good receipt: keep it. */
export const REISSUE_ITEM_CODES = ['RECEIPT_INVALID', 'NOT_HOLDER', 'RECEIPT_STALE', 'REISSUE_CLOSED'] as const;
export type ReissueItemCode = (typeof REISSUE_ITEM_CODES)[number];

export const isReissueCallCode = (code: unknown): code is ReissueCallCode => (REISSUE_CALL_CODES as readonly unknown[]).includes(code);
export const isRehomeCallCode = (code: unknown): code is RehomeCallCode => (REHOME_CALL_CODES as readonly unknown[]).includes(code);
