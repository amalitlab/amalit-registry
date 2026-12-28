/**
 * Test keys for the two-host run: the registry's software signer key and the keys of the servers it joins. Writes four files into the
 * directory given: `signer.jwk` (a P-256 private JWK), `smoke.jwk` (`{ kid, ...private JWK }`, the smoke run's key file), `smoke.pub.jwk` and
 * `sink.pub.jwk` (public JWKs for `admin:server-add`). Throw-away keys: they exist for one run and sign nothing real.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateServerKeyPair } from '@amalit/registry-client';

const dir = process.argv[2];
if (!dir) throw new Error('usage: gen-keys <directory>');
mkdirSync(dir, { recursive: true });
const write = (name: string, value: unknown): void => writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });

write('signer.jwk', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }));
const smoke = await generateServerKeyPair();
write('smoke.jwk', { kid: smoke.kid, ...smoke.privateJwk });
write('smoke.pub.jwk', smoke.publicJwk);
write('sink.pub.jwk', (await generateServerKeyPair()).publicJwk);
