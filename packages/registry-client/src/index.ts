/**
 * `@amalit/registry-client`: what the registry and its clients share. R0 holds only the `typ` header of each token
 * the plan names, from R2 (#4) the receipt: `verifyReceipt`, `receiptHash` and `RegistryClientError`, and from R4 (#7)
 * the signed request: `signRequest` and `generateServerKeyPair`. The other formats' schemas and verifiers arrive with the slices that use them.
 */
export { TYP, type TokenType } from './typ.js';

export { RegistryClientError } from './errors.js';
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
