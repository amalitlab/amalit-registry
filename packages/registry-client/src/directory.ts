/**
 * The signed directory of the registry (`GET /v1/directory`, amalit-registry#11): what a joined server needs to check a link
 * and a receipt. The registry writes it (`src/lib/readDirectory.ts`) and the servers read it with this type, so both share
 * one definition. The field names are a choice of R7, not of the plan.
 *
 * A key's state says what it may still do: a `retired` key verifies old hops, a `revoked` key verifies nothing. A server's
 * state says whether it may issue a link: only a `joined` one; a `revoked` one breaks every chain through it. A registry key
 * verifies a receipt under `current` or `verify_only` only.
 */

/** A public key as a JWK: only the public members (`kty`, `crv`, `x`, and `y` for a P-256 key), never a private one. */
export interface DirectoryJwk {
  kty: string;
  crv: string;
  x: string;
  y?: string;
}

export type DirectoryServerState = 'joined' | 'suspended' | 'revoked';
export type DirectoryServerKeyState = 'active' | 'retired' | 'revoked';
export type DirectoryRegistryKeyState = 'current' | 'verify_only' | 'reissue_only' | 'revoked';

export interface DirectoryServer {
  id: string;
  url: string;
  state: DirectoryServerState;
  handlePrefix: string;
  keys: Array<{ kid: string; publicJwk: DirectoryJwk; state: DirectoryServerKeyState }>;
}

export interface Directory {
  /** Every `joined`, `suspended` and `revoked` server, listed or not, ordered by id; no `pending` one. Keys ordered by kid. */
  servers: DirectoryServer[];
  /** The registry's keys in every state, `revoked` ones included, ordered by kid. */
  registryKeys: Array<{ kid: string; publicJwk: DirectoryJwk; state: DirectoryRegistryKeyState }>;
}
