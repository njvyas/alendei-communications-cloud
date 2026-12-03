import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

import {
  PROVIDER_CREDENTIAL_CACHE_MAX_MS,
  ProviderCredentialCache,
  ProviderCredentialError,
  ResolvedCredential,
  resolveProviderCredential,
} from './provider-credential';
import { sealProviderCredential } from './provider-credential-seal';
import type { SecretsPort } from './secrets.port';

/**
 * Provider credential resolution (SMS R1 W1-6/W1-7, owner item 4; ADR-017 M2-AR-2, -4, -5).
 * The secret value is generated at run time: no credential lives in this fixture.
 *
 * R-1 (03-Dec-2026): every provider credential is a sealed envelope, opened with the
 * key-encryption key named by `KEK_REF`; both are generated per run.
 */
const KEK = randomBytes(32);
const KEK_REF = 'env:SMPP_TEST_KEK_REF';
const kekEntry = { [KEK_REF]: KEK.toString('base64') };
const sealed = (ref: string, value: string) => ({
  ...kekEntry,
  [ref]: sealProviderCredential(KEK, ref, value),
});
function port(backend = 'env', values: Record<string, string> = {}) {
  const calls: string[] = [];
  const secrets: SecretsPort = {
    backend,
    resolve: async (reference: string) => {
      calls.push(reference);
      if (!(reference in values))
        throw new Error(`Unable to resolve secret reference "${reference}"`);
      return values[reference]!;
    },
  };
  return { secrets, calls };
}

describe('resolveProviderCredential', () => {
  const value = randomBytes(6).toString('hex');
  const ref = 'env:SMPP_TEST_BIND_REF';

  it('resolves a reference through SecretsPort into a ResolvedCredential that reveals the value', async () => {
    const { secrets, calls } = port('env', sealed(ref, value));
    const credential = await resolveProviderCredential(secrets, ref, KEK_REF);
    expect(credential).toBeInstanceOf(ResolvedCredential);
    expect(credential.reveal()).toBe(value);
    expect(calls).toEqual([ref, KEK_REF]);
  });

  it('M2-AR-5: a ResolvedCredential cannot be constructed except by resolving', () => {
    expect(() => new ResolvedCredential(Symbol('forged'), value)).toThrow(TypeError);
    expect(() => new (ResolvedCredential as never as new (v: string) => unknown)(value)).toThrow(
      TypeError,
    );
  });

  it('M2-AR-5: a reference for another backend fails closed without calling the port', async () => {
    const { secrets, calls } = port('vault', sealed(ref, value));
    await expect(resolveProviderCredential(secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'backend_mismatch',
    });
    expect(calls).toEqual([]);
  });

  it.each(['plain-value', 'env:', ':locator', 'ENV:X', 'env:a b', 'env:a@b'])(
    'refuses the malformed reference %j without calling the port',
    async (bad) => {
      const { secrets, calls } = port('env', { ...kekEntry, [bad]: value });
      await expect(resolveProviderCredential(secrets, bad, KEK_REF)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      // A malformed key-encryption key reference fails closed the same way.
      await expect(resolveProviderCredential(secrets, KEK_REF, bad)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      expect(calls).toEqual([]);
    },
  );

  it('M2-AR-2: resolution errors carry a fixed code and message, never the reference or value', async () => {
    const { secrets } = port('env', kekEntry);
    const error = await resolveProviderCredential(secrets, ref, KEK_REF).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderCredentialError);
    expect(error).toMatchObject({ code: 'resolution_failed' });
    expect(String((error as Error).message)).not.toContain('SMPP_TEST_BIND_REF');
    const empty = port('env', { ...kekEntry, [ref]: '' });
    await expect(resolveProviderCredential(empty.secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'empty_value',
    });
  });

  it('M2-AR-2: the credential is redacted in JSON, string and inspect form', async () => {
    const { secrets } = port('env', sealed(ref, value));
    const credential = await resolveProviderCredential(secrets, ref, KEK_REF);
    for (const rendered of [
      JSON.stringify({ credential }),
      String(credential),
      `${credential}`,
      inspect(credential),
      inspect({ nested: { credential } }, { depth: 5 }),
    ]) {
      expect(rendered).not.toContain(value);
      expect(rendered).toContain('[REDACTED]');
    }
    expect(Object.keys(credential)).toEqual([]);
    expect(Object.isFrozen(credential)).toBe(true);
  });
});

describe('R-1: provider credentials are sealed, never plaintext', () => {
  const ref = 'env:SMPP_TEST_BIND_REF';
  const value = randomBytes(4).toString('hex'); // 8 characters: the SMPP maximum

  it('refuses a plaintext value, whatever its length, as not_sealed', async () => {
    for (const plain of [value, randomBytes(24).toString('hex')]) {
      const { secrets } = port('env', { ...kekEntry, [ref]: plain });
      const error = await resolveProviderCredential(secrets, ref, KEK_REF).catch((e) => e);
      expect(error).toMatchObject({ code: 'not_sealed' });
      expect(JSON.stringify({ m: (error as Error).message })).not.toContain(plain);
    }
  });

  it('refuses an envelope sealed for another reference, or under another key', async () => {
    const other = port('env', {
      ...kekEntry,
      [ref]: sealProviderCredential(KEK, 'env:OTHER', value),
    });
    await expect(resolveProviderCredential(other.secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'unseal_failed',
    });
    const wrongKey = port('env', {
      ...kekEntry,
      [ref]: sealProviderCredential(randomBytes(32), ref, value),
    });
    await expect(resolveProviderCredential(wrongKey.secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'unseal_failed',
    });
  });

  it('refuses the key-encryption key reference as a credential reference, without a lookup (R1-F2)', async () => {
    const { secrets, calls } = port('env', kekEntry);
    await expect(resolveProviderCredential(secrets, KEK_REF, KEK_REF)).rejects.toMatchObject({
      code: 'invalid_reference',
    });
    expect(calls).toEqual([]);
  });

  it('reports a missing or malformed key-encryption key by code only', async () => {
    const missing = port('env', { [ref]: sealProviderCredential(KEK, ref, value) });
    await expect(resolveProviderCredential(missing.secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'kek_unavailable',
    });
    const short = port('env', {
      [KEK_REF]: randomBytes(31).toString('base64'),
      [ref]: sealProviderCredential(KEK, ref, value),
    });
    const error = await resolveProviderCredential(short.secrets, ref, KEK_REF).catch((e) => e);
    expect(error).toMatchObject({ code: 'kek_invalid' });
    expect(String((error as Error).message)).not.toContain(KEK.toString('base64'));
  });
});

describe('ProviderCredentialCache (M2-AR-4)', () => {
  const ref = 'env:SMPP_TEST_BIND_REF';

  it('serves a cached value for under 60 s and resolves again from 60 s', async () => {
    let now = 0;
    const { secrets, calls } = port('env', sealed(ref, randomBytes(4).toString('hex')));
    const cache = new ProviderCredentialCache(secrets, { now: () => now, kekReference: KEK_REF });
    const resolutions = () => calls.filter((c) => c === ref).length;
    await cache.resolve(ref);
    now = PROVIDER_CREDENTIAL_CACHE_MAX_MS - 1;
    await cache.resolve(ref);
    expect(resolutions()).toBe(1);
    // A hit touches neither the credential nor the key-encryption key (R1-F3).
    expect(calls).toEqual([ref, KEK_REF]);
    now = PROVIDER_CREDENTIAL_CACHE_MAX_MS;
    await cache.resolve(ref);
    expect(resolutions()).toBe(2);
  });

  it('refuses an invalid key-encryption key reference at construction, unechoed (R1-F2)', () => {
    const { secrets } = port();
    for (const kekReference of ['', 'not-a-reference', 'env:', undefined as unknown as string]) {
      expect(() => new ProviderCredentialCache(secrets, { now: () => 0, kekReference })).toThrow(
        'The key-encryption key reference must be a <backend>:<locator> reference',
      );
    }
  });

  it('refuses a cache lifetime above 60 s', () => {
    const { secrets } = port();
    expect(
      () =>
        new ProviderCredentialCache(secrets, {
          now: () => 0,
          kekReference: KEK_REF,
          ttlMs: 60_001,
        }),
    ).toThrow(RangeError);
  });

  it('invalidate drops the value at once (rotation, revocation, refused bind)', async () => {
    const { secrets, calls } = port('env', sealed(ref, randomBytes(4).toString('hex')));
    const cache = new ProviderCredentialCache(secrets, { now: () => 0, kekReference: KEK_REF });
    await cache.resolve(ref);
    cache.invalidate(ref);
    await cache.resolve(ref);
    expect(calls.filter((c) => c === ref)).toHaveLength(2);
  });

  it('shares one resolution between concurrent callers and never caches a failure', async () => {
    const values: Record<string, string> = { ...kekEntry };
    const { secrets, calls } = port('env', values);
    const cache = new ProviderCredentialCache(secrets, { now: () => 0, kekReference: KEK_REF });
    await expect(cache.resolve(ref)).rejects.toBeInstanceOf(ProviderCredentialError);
    values[ref] = sealProviderCredential(KEK, ref, randomBytes(4).toString('hex'));
    const [a, b] = await Promise.all([cache.resolve(ref), cache.resolve(ref)]);
    expect(a).toBe(b);
    expect(calls.filter((c) => c === ref)).toHaveLength(2);
  });
});
