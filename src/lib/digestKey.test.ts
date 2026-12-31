/** R14a (amalit-registry#21): the vault of the notes' digest key. */
import { describe, expect, it } from 'vitest';
import { DecryptCommand, GenerateDataKeyCommand } from '@aws-sdk/client-kms';
import { testConfig } from '../test/app.js';
import { createDigestVault, createKmsDigestVault, createSoftwareDigestVault, idDigest, type DigestKmsClientLike } from './digestKey.js';

const RUN = { run: 'k'.repeat(43) };

describe('the software vault (development and tests)', () => {
  it('encrypts a fresh key, never stores it in the clear, and opens only for its run', async () => {
    const vault = createSoftwareDigestVault(Buffer.alloc(32, 9));
    const a = await vault.generate(RUN);
    const b = await vault.generate(RUN);
    expect(a.plaintext).toHaveLength(32);
    expect(Buffer.from(a.plaintext).equals(Buffer.from(b.plaintext))).toBe(false);
    expect(Buffer.from(a.encrypted).includes(Buffer.from(a.plaintext))).toBe(false);
    expect(Buffer.from(await vault.decrypt(a.encrypted, RUN)).equals(Buffer.from(a.plaintext))).toBe(true);
    await expect(vault.decrypt(a.encrypted, { run: 'x'.repeat(43) })).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(createSoftwareDigestVault(Buffer.alloc(32, 1)).decrypt(a.encrypted, RUN)).rejects.toMatchObject({ code: 'INTERNAL' });
    const damaged = Buffer.from(a.encrypted);
    damaged[damaged.length - 1] ^= 1;
    await expect(vault.decrypt(damaged, RUN)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(vault.decrypt(new Uint8Array(3), RUN)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('the configuration names one, derived from the process\'s software key, the same for every host that has it', async () => {
    const one = createDigestVault(testConfig());
    const two = createDigestVault(testConfig());
    const made = await one.generate(RUN);
    expect(Buffer.from(await two.decrypt(made.encrypted, RUN)).equals(Buffer.from(made.plaintext))).toBe(true);
  });
});

describe('the KMS vault', () => {
  function client(): { client: DigestKmsClientLike; sent: Array<GenerateDataKeyCommand | DecryptCommand> } {
    const sent: Array<GenerateDataKeyCommand | DecryptCommand> = [];
    return {
      sent,
      client: {
        async send(command) {
          sent.push(command);
          if (command instanceof GenerateDataKeyCommand) return { Plaintext: new Uint8Array(32).fill(5), CiphertextBlob: new Uint8Array(60).fill(6) };
          return { Plaintext: new Uint8Array(32).fill(5) };
        },
      },
    };
  }

  it('generates under the run\'s wrapping key with an AES_256 key and the run as its encryption context, and decrypts with the same context', async () => {
    const { client: c, sent } = client();
    const vault = createKmsDigestVault({ keyId: 'wrap', client: c });
    const made = await vault.generate(RUN);
    expect(made.encrypted).toHaveLength(60);
    expect(sent[0]).toBeInstanceOf(GenerateDataKeyCommand);
    expect((sent[0] as GenerateDataKeyCommand).input).toMatchObject({ KeyId: 'wrap', KeySpec: 'AES_256', EncryptionContext: RUN });
    // A host needs no key id to decrypt.
    const host = createKmsDigestVault({ client: c });
    expect(Buffer.from(await host.decrypt(made.encrypted, RUN)).equals(Buffer.alloc(32, 5))).toBe(true);
    expect((sent[1] as DecryptCommand).input).toMatchObject({ EncryptionContext: RUN });
    await expect(host.generate(RUN)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('refuses a KMS answer that is not a 32-byte key', async () => {
    const short: DigestKmsClientLike = { send: async () => ({ Plaintext: new Uint8Array(16), CiphertextBlob: new Uint8Array(4) }) };
    await expect(createKmsDigestVault({ keyId: 'w', client: short }).generate(RUN)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(createKmsDigestVault({ client: short }).decrypt(new Uint8Array(4), RUN)).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});

describe('idDigest', () => {
  it('is an HMAC-SHA-256 of the id\'s bytes: stable, keyed, and refuses a value that is not an id', () => {
    const key = new Uint8Array(32).fill(3);
    const id = 'ab'.repeat(16);
    expect(idDigest(key, id).equals(idDigest(key, id))).toBe(true);
    expect(idDigest(key, id).equals(idDigest(new Uint8Array(32).fill(4), id))).toBe(false);
    expect(idDigest(key, id)).toHaveLength(32);
    expect(() => idDigest(key, 'not-an-id')).toThrow();
  });
});
