import { describe, expect, it } from 'vitest';
import { newP256Jwk } from '../test/keys.js';
import { RegistryError } from './errors.js';
import { signCompactEs256 } from './signCompact.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

describe('signCompactEs256: the kid of the header is the signer\'s (#36 item 2b)', () => {
  it('refuses another kid and signs nothing; the signer\'s own kid signs', async () => {
    const real = await createSoftwareSigner(newP256Jwk());
    const other = await createSoftwareSigner(newP256Jwk());
    let asked = 0;
    const counting: DigestSigner = { kid: real.kid, publicJwk: real.publicJwk, signDigest: (d) => (asked++, real.signDigest(d)) };

    const err = await signCompactEs256({ typ: 'x+jwt', kid: other.kid }, { a: 1 }, counting).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RegistryError);
    expect((err as RegistryError).code).toBe('INTERNAL');
    expect(asked).toBe(0);

    const token = await signCompactEs256({ typ: 'x+jwt', kid: real.kid }, { a: 1 }, counting);
    expect(asked).toBe(1);
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString())).toEqual({ alg: 'ES256', typ: 'x+jwt', kid: real.kid });
  });
});
