import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

import {
  PROVIDER_CREDENTIAL_CACHE_MAX_MS,
  ProviderCredentialCache,
  ProviderCredentialError,
  ResolvedCredential,
  resolveProviderCredential,
} from './provider-credential';
import type { SecretsPort } from './secrets.port';

/**
 * Provider credential resolution (SMS R1 W1-6/W1-7, owner item 4; ADR-017 M2-AR-2, -4, -5).
 * The secret value is generated at run time: no credential lives in this fixture.
 */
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
    const { secrets, calls } = port('env', { [ref]: value });
    const credential = await resolveProviderCredential(secrets, ref);
    expect(credential).toBeInstanceOf(ResolvedCredential);
    expect(credential.reveal()).toBe(value);
    expect(calls).toEqual([ref]);
  });

  it('M2-AR-5: a ResolvedCredential cannot be constructed except by resolving', () => {
    expect(() => new ResolvedCredential(Symbol('forged'), value)).toThrow(TypeError);
    expect(() => new (ResolvedCredential as never as new (v: string) => unknown)(value)).toThrow(
      TypeError,
    );
  });

  it('M2-AR-5: a reference for another backend fails closed without calling the port', async () => {
    const { secrets, calls } = port('vault', { [ref]: value });
    await expect(resolveProviderCredential(secrets, ref)).rejects.toMatchObject({
      code: 'backend_mismatch',
    });
    expect(calls).toEqual([]);
  });

  it.each(['plain-value', 'env:', ':locator', 'ENV:X', 'env:a b', 'env:a@b'])(
    'refuses the malformed reference %j without calling the port',
    async (bad) => {
      const { secrets, calls } = port('env', { [bad]: value });
      await expect(resolveProviderCredential(secrets, bad)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      expect(calls).toEqual([]);
    },
  );

  it('M2-AR-2: resolution errors carry a fixed code and message, never the reference or value', async () => {
    const { secrets } = port('env', {});
    const error = await resolveProviderCredential(secrets, ref).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderCredentialError);
    expect(error).toMatchObject({ code: 'resolution_failed' });
    expect(String((error as Error).message)).not.toContain('SMPP_TEST_BIND_REF');
    const empty = port('env', { [ref]: '' });
    await expect(resolveProviderCredential(empty.secrets, ref)).rejects.toMatchObject({
      code: 'empty_value',
    });
  });

  it('M2-AR-2: the credential is redacted in JSON, string and inspect form', async () => {
    const { secrets } = port('env', { [ref]: value });
    const credential = await resolveProviderCredential(secrets, ref);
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

describe('ProviderCredentialCache (M2-AR-4)', () => {
  const ref = 'env:SMPP_TEST_BIND_REF';

  it('serves a cached value for under 60 s and resolves again from 60 s', async () => {
    let now = 0;
    const { secrets, calls } = port('env', { [ref]: randomBytes(4).toString('hex') });
    const cache = new ProviderCredentialCache(secrets, { now: () => now });
    await cache.resolve(ref);
    now = PROVIDER_CREDENTIAL_CACHE_MAX_MS - 1;
    await cache.resolve(ref);
    expect(calls).toHaveLength(1);
    now = PROVIDER_CREDENTIAL_CACHE_MAX_MS;
    await cache.resolve(ref);
    expect(calls).toHaveLength(2);
  });

  it('refuses a cache lifetime above 60 s', () => {
    const { secrets } = port();
    expect(() => new ProviderCredentialCache(secrets, { now: () => 0, ttlMs: 60_001 })).toThrow(
      RangeError,
    );
  });

  it('invalidate drops the value at once (rotation, revocation, refused bind)', async () => {
    const { secrets, calls } = port('env', { [ref]: randomBytes(4).toString('hex') });
    const cache = new ProviderCredentialCache(secrets, { now: () => 0 });
    await cache.resolve(ref);
    cache.invalidate(ref);
    await cache.resolve(ref);
    expect(calls).toHaveLength(2);
  });

  it('shares one resolution between concurrent callers and never caches a failure', async () => {
    const values: Record<string, string> = {};
    const { secrets, calls } = port('env', values);
    const cache = new ProviderCredentialCache(secrets, { now: () => 0 });
    await expect(cache.resolve(ref)).rejects.toBeInstanceOf(ProviderCredentialError);
    values[ref] = randomBytes(4).toString('hex');
    const [a, b] = await Promise.all([cache.resolve(ref), cache.resolve(ref)]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(2);
  });
});
