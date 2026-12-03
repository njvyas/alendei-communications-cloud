import { randomBytes } from 'node:crypto';

import { EnvSecretsAdapter } from './env-secrets.adapter';
import {
  decodeProviderCredentialKek,
  PROVIDER_CREDENTIAL_MAX_BYTES,
  ProviderCredentialSealError,
  sealProviderCredential,
  unsealProviderCredential,
} from './provider-credential-seal';

/**
 * R-1 (03-Dec-2026): sealed provider credentials. Keys and values are generated per run; no
 * credential lives in this file.
 */
const REF = 'env:SEAL_TEST_REF';

describe('provider credential sealing (AES-256-GCM, bound to the reference)', () => {
  const kek = randomBytes(32);
  const value = randomBytes(4).toString('hex'); // 8 characters: the SMPP v3.4 maximum

  it('round-trips a short credential, and the envelope never contains it', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    expect(envelope).toMatch(/^accpc1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
    expect(envelope).not.toContain(value);
    expect(unsealProviderCredential(kek, REF, envelope)).toBe(value);
  });

  it('uses a fresh IV for every seal', () => {
    const a = sealProviderCredential(kek, REF, value);
    const b = sealProviderCredential(kek, REF, value);
    expect(a).not.toBe(b);
    expect(a.split('.')[1]).not.toBe(b.split('.')[1]);
  });

  it('an envelope opens only under the reference it was sealed for', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    expect(() => unsealProviderCredential(kek, 'env:SEAL_TEST_OTHER', envelope)).toThrow(
      expect.objectContaining({ code: 'unseal_failed' }),
    );
  });

  it('refuses a tampered envelope, a wrong key and a non-envelope', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    const parts = envelope.split('.');
    const flipped = parts[2]!.startsWith('A') ? `B${parts[2]!.slice(1)}` : `A${parts[2]!.slice(1)}`;
    const tampered = [parts[0], parts[1], flipped, parts[3]].join('.');
    expect(() => unsealProviderCredential(kek, REF, tampered)).toThrow(
      expect.objectContaining({ code: 'unseal_failed' }),
    );
    expect(() => unsealProviderCredential(randomBytes(32), REF, envelope)).toThrow(
      expect.objectContaining({ code: 'unseal_failed' }),
    );
    for (const plain of [value, `accpc1.${value}`, '', 'accpc2.a.b.c']) {
      expect(() => unsealProviderCredential(kek, REF, plain)).toThrow(
        expect.objectContaining({ code: 'not_sealed' }),
      );
    }
  });

  it('refuses an empty or oversized value, and a key that is not 32 bytes', () => {
    expect(() => sealProviderCredential(kek, REF, '')).toThrow(
      expect.objectContaining({ code: 'value_invalid' }),
    );
    expect(() =>
      sealProviderCredential(kek, REF, 'x'.repeat(PROVIDER_CREDENTIAL_MAX_BYTES + 1)),
    ).toThrow(expect.objectContaining({ code: 'value_invalid' }));
    expect(() => sealProviderCredential(randomBytes(16), REF, value)).toThrow(
      expect.objectContaining({ code: 'kek_invalid' }),
    );
  });

  it('decodes a 32-byte key from base64 or base64url and refuses anything else', () => {
    expect(decodeProviderCredentialKek(kek.toString('base64')).equals(kek)).toBe(true);
    expect(decodeProviderCredentialKek(kek.toString('base64url')).equals(kek)).toBe(true);
    for (const bad of [
      randomBytes(31).toString('base64'),
      randomBytes(33).toString('base64'),
      'not a key',
      '',
    ]) {
      expect(() => decodeProviderCredentialKek(bad)).toThrow(ProviderCredentialSealError);
    }
  });

  it('no error message ever carries a value, key, envelope or reference', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    const messages: string[] = [];
    const attempts = [
      () => unsealProviderCredential(randomBytes(32), REF, envelope),
      () => unsealProviderCredential(kek, REF, value),
      () => decodeProviderCredentialKek(value.repeat(4)),
      () => sealProviderCredential(randomBytes(8), REF, value),
    ];
    for (const attempt of attempts) {
      try {
        attempt();
      } catch (e) {
        messages.push(String((e as Error).message));
      }
    }
    expect(messages).toHaveLength(attempts.length);
    const all = messages.join('\n');
    for (const secret of [value, kek.toString('base64'), envelope, 'SEAL_TEST_REF']) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('R-1 keeps the global secrets policy unchanged', () => {
  const VAR = 'ACC_SEAL_POLICY_TEST';
  afterEach(() => {
    delete process.env[VAR];
  });

  it('the env backend still refuses a plaintext 8-character value', async () => {
    process.env[VAR] = randomBytes(4).toString('hex');
    await expect(new EnvSecretsAdapter().resolve(`env:${VAR}`)).rejects.toThrow(
      /shorter than the 32-character minimum/,
    );
  });

  it('a sealed 8-character credential satisfies that policy unchanged', async () => {
    const kek = randomBytes(32);
    const value = randomBytes(4).toString('hex');
    const envelope = sealProviderCredential(kek, `env:${VAR}`, value);
    expect(envelope.length).toBeGreaterThanOrEqual(32);
    process.env[VAR] = envelope;
    const resolved = await new EnvSecretsAdapter().resolve(`env:${VAR}`);
    expect(unsealProviderCredential(kek, `env:${VAR}`, resolved)).toBe(value);
  });
});
