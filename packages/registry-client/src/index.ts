/**
 * `@amalit/registry-client`: what the registry and its clients share. R0 holds only the `typ` header of each token
 * the plan names, from R2 (#4) the receipt: `verifyReceipt`, `receiptHash` and `RegistryClientError`, from R4 (#7)
 * the signed request: `signRequest` and `generateServerKeyPair`, and from R9a (#12) the hop, the link and the change:
 * `buildHop`, `buildLink`, `verifyChain`, `verifyLink`, `verifyChange` and `seqStep`, with their schemas. Since R9a part 2, `bindDigest` and
 * the `bind` claim of the link with check 8.
 */
export { TYP, type TokenType } from './typ.js';

export { RegistryClientError } from './errors.js';
export { MAX_PREFIX_LENGTH, RegistryClient, type DirectoryAnswer, type FeedChange, type NameCheck, type RehomeAnswer, type RehomeInput, type ReissueAnswer, type ReissueHeldResult, type ReissueInput, type ReissueLinkedResult, type RegistryClientOptions, type RegistryInfo } from './client.js';
export { receiptHash, verifyReceipt, type ReceiptClaims, type RegistryKeyView } from './receipt.js';
export { bodyHash, generateServerKeyPair, REQUEST_LIFETIME_SECONDS, signRequest, type RequestClaims, type SignRequestInput } from './request.js';
export type {
  Directory,
  DirectoryJwk,
  DirectoryRegistryKeyState,
  DirectoryServer,
  DirectoryServerKeyState,
  DirectoryServerState,
} from './directory.js';
export { bindDigest, matchesBind, type BindDigestInput } from './bind.js';
export { buildHop, type BuildHopInput } from './hop.js';
export { buildLink, LINK_LIFETIME_SECONDS, MAX_HOPS, type BuildLinkInput } from './link.js';
export { COPY_MAX_AGE_SECONDS, IAT_SKEW_SECONDS, verifyChain, verifyLink, type VerifiedLink, type VerifyLinkContext } from './verifyLink.js';
export { seqStep, stepOf, verifyChange, type VerifiedChange } from './change.js';
export { BIND_METHODS, bindClaimSchema, MAX_TEAM, changeClaimsSchema, hopClaimsSchema, linkClaimsSchema, receiptClaimsSchema, type BindClaim, type BindMethod, type ChangeClaims, type HopClaims, type LinkClaims } from './schemas.js';
export { type RegistryClientErrorExtra } from './errors.js';
export { isRehomeCallCode, isReissueCallCode, REHOME_CALL_CODES, REISSUE_CALL_CODES, REISSUE_ITEM_CODES, type RehomeCallCode, type ReissueCallCode, type ReissueItemCode } from './reissueCodes.js';
