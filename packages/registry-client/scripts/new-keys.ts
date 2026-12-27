/** Writes `vectors/keys.json` once: fixed PUBLIC test keys for the vectors. Run it only to replace them all (every vector is then rebuilt). */
import { writeFileSync } from 'node:fs';
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { KEYS_URL, SERVER_STATES, type KeyEntry, type KeysFile } from './kit.js';

async function make(alg: 'EdDSA' | 'ES256'): Promise<KeyEntry> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true, ...(alg === 'EdDSA' ? { crv: 'Ed25519' } : {}) });
  const publicJwk = await exportJWK(publicKey);
  return { kid: await calculateJwkThumbprint(publicJwk), publicJwk, privateJwk: await exportJWK(privateKey) };
}

const keys: KeysFile = {
  _comment: 'PUBLIC TEST MATERIAL. These keys exist only to build the published test vectors of @amalit/registry-client. They protect nothing: never use them anywhere else, and no scanner should treat them as a leak.',
  registry: { current: await make('ES256'), verify_only: await make('ES256'), reissue_only: await make('ES256'), revoked: await make('ES256') },
  servers: {},
};
for (const id of Object.keys(SERVER_STATES)) {
  keys.servers[id] = { active: await make('EdDSA'), retired: await make('EdDSA'), revoked: await make('EdDSA') };
}
writeFileSync(KEYS_URL, `${JSON.stringify(keys, null, 2)}\n`);
