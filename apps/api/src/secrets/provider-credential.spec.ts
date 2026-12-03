import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

import { EnvSecretsAdapter } from './env-secrets.adapter';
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
 * Provider credential resolution (R-1 Security Remediation, accpc2 + dual-KEK rotation +
 * KEK trust-plane isolation + SecretsPort cache invalidation).
 */
const KEK_CURR = { kid: 'k-curr', key: randomBytes(32) };
const KEK_PREV = { kid: 'k-prev', key: randomBytes(32) };
const KEK_REF = 'env:SMPP_TEST_KEK_REF';
const KEK_PREV_REF = 'env:SMPP_TEST_KEK_PREV_REF';

const kekEntry = { [KEK_REF]: `k-curr:${KEK_CURR.key.toString('hex')}` };
const bothKeksEntry = {
  ...kekEntry,
  [KEK_PREV_REF]: `k-prev:${KEK_PREV.key.toString('base64url')}`,
};

const sealed = (ref: string, value: string, kek = KEK_CURR) => ({
  ...kekEntry,
  [ref]: sealProviderCredential(kek, ref, value),
});

function port(backend = 'env', values: Record<string, string> = {}) {
  const calls: string[] = [];
  const invalidated: string[] = [];
  const secrets: SecretsPort = {
    backend,
    resolve: async (reference: string) => {
      calls.push(reference);
      if (!(reference in values)) {
        throw new Error(`Unable to resolve secret reference "${reference}"`);
      }
      return values[reference]!;
    },
    invalidate: (reference: string) => {
      invalidated.push(reference);
    },
  };
  return { secrets, calls, invalidated };
}

describe('resolveProviderCredential (accpc2 + rotation + trust plane separation)', () => {
  const value = randomBytes(4).toString('hex'); // 8 chars (SMPP ceiling)
  const ref = 'env:SMPP_TEST_BIND_REF';

  it('resolves an accpc2 reference into a ResolvedCredential that reveals the value', async () => {
    const { secrets, calls } = port('env', sealed(ref, value));
    const credential = await resolveProviderCredential(secrets, ref, KEK_REF);
    expect(credential).toBeInstanceOf(ResolvedCredential);
    expect(credential.reveal()).toBe(value);
    expect(calls).toEqual([ref, KEK_REF]);
  });

  it('supports distinct trust planes: envelope in env/vault, KEK in separate SecretsPort', async () => {
    const { secrets: envSecrets, calls: envCalls } = port('env', {
      [ref]: sealProviderCredential(KEK_CURR, ref, value),
    });
    const { secrets: kmsSecrets, calls: kmsCalls } = port('aws', {
      'aws:kms/acc-kek-curr': `k-curr:${KEK_CURR.key.toString('base64')}`,
    });

    const cred = await resolveProviderCredential(envSecrets, ref, {
      currentRef: 'aws:kms/acc-kek-curr',
      kekSecrets: kmsSecrets,
    });
    expect(cred.reveal()).toBe(value);
    expect(envCalls).toEqual([ref]);
    expect(kmsCalls).toEqual(['aws:kms/acc-kek-curr']);
  });

  it('supports zero-downtime rotation: unseals envelopes sealed under previousKekReference', async () => {
    const { secrets } = port('env', {
      ...bothKeksEntry,
      [ref]: sealProviderCredential(KEK_PREV, ref, value),
    });

    const credential = await resolveProviderCredential(secrets, ref, {
      currentRef: KEK_REF,
      previousRef: KEK_PREV_REF,
    });
    expect(credential.reveal()).toBe(value);

    // Retiring previousRef stops accepting envelopes sealed with the old kid.
    await expect(resolveProviderCredential(secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'unseal_failed',
    });
  });

  it('fails closed if previousRef is configured but unresolvable or identical to currentRef', async () => {
    const { secrets } = port('env', sealed(ref, value));
    await expect(
      resolveProviderCredential(secrets, ref, { currentRef: KEK_REF, previousRef: KEK_PREV_REF }),
    ).rejects.toMatchObject({ code: 'kek_unavailable' });

    await expect(
      resolveProviderCredential(secrets, ref, { currentRef: KEK_REF, previousRef: KEK_REF }),
    ).rejects.toMatchObject({ code: 'invalid_reference' });
  });

  it('M2-AR-5: a ResolvedCredential cannot be constructed directly', () => {
    expect(() => new ResolvedCredential(Symbol('forged'), value)).toThrow(TypeError);
  });

  it('M2-AR-5: backend mismatches fail closed without calling SecretsPort', async () => {
    const { secrets, calls } = port('vault', sealed(ref, value));
    await expect(resolveProviderCredential(secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'backend_mismatch',
    });
    expect(calls).toEqual([]);
  });

  it.each(['plain-value', 'env:', ':locator', 'ENV:X', 'env:a b', 'env:a@b'])(
    'refuses malformed reference %j without calling SecretsPort',
    async (bad) => {
      const { secrets, calls } = port('env', { ...kekEntry, [bad]: value });
      await expect(resolveProviderCredential(secrets, bad, KEK_REF)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      await expect(resolveProviderCredential(secrets, ref, bad)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      expect(calls).toEqual([]);
    },
  );

  it('M2-AR-2: errors never reveal reference, locator, envelope, or KEK', async () => {
    const { secrets } = port('env', kekEntry);
    const err = await resolveProviderCredential(secrets, ref, KEK_REF).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderCredentialError);
    expect(err).toMatchObject({ code: 'resolution_failed' });
    expect(String((err as Error).message)).not.toContain('SMPP_TEST_BIND_REF');
  });

  it('M2-AR-2: renders [REDACTED] in JSON, string, and inspect forms', async () => {
    const { secrets } = port('env', sealed(ref, value));
    const credential = await resolveProviderCredential(secrets, ref, KEK_REF);
    for (const rendered of [
      JSON.stringify({ credential }),
      String(credential),
      `${credential}`,
      inspect(credential),
    ]) {
      expect(rendered).not.toContain(value);
      expect(rendered).toContain('[REDACTED]');
    }
    expect(Object.isFrozen(credential)).toBe(true);
  });
});

describe('R-1: plaintext and legacy accpc1 envelopes are refused', () => {
  const ref = 'env:SMPP_TEST_BIND_REF';
  const value = randomBytes(4).toString('hex');

  it('refuses plaintext, legacy accpc1 envelopes, and corrupted KEKs', async () => {
    for (const bad of [
      value,
      randomBytes(24).toString('hex'),
      'accpc1.AAAAAAAAAAAAAAAA.BBBBBBBB.CCCCCCCCCCCCCCCCCCCCCC',
    ]) {
      const { secrets } = port('env', { ...kekEntry, [ref]: bad });
      await expect(resolveProviderCredential(secrets, ref, KEK_REF)).rejects.toMatchObject({
        code: 'not_sealed',
      });
    }

    const { secrets: wrongKey } = port('env', {
      ...kekEntry,
      [ref]: sealProviderCredential({ kid: 'k-other', key: randomBytes(32) }, ref, value),
    });
    await expect(resolveProviderCredential(wrongKey, ref, KEK_REF)).rejects.toMatchObject({
      code: 'unseal_failed',
    });

    const { secrets: badKek } = port('env', {
      [KEK_REF]: 'short',
      [ref]: sealProviderCredential(KEK_CURR, ref, value),
    });
    await expect(resolveProviderCredential(badKek, ref, KEK_REF)).rejects.toMatchObject({
      code: 'kek_invalid',
    });

    const missing = port('env', { [ref]: sealProviderCredential(KEK_CURR, ref, value) });
    await expect(resolveProviderCredential(missing.secrets, ref, KEK_REF)).rejects.toMatchObject({
      code: 'kek_unavailable',
    });
  });

  it('refuses the key-encryption key reference as a credential reference, without a lookup (R1-F2)', async () => {
    const { secrets, calls } = port('env', kekEntry);
    await expect(resolveProviderCredential(secrets, KEK_REF, KEK_REF)).rejects.toMatchObject({
      code: 'invalid_reference',
    });
    expect(calls).toEqual([]);
  });
});

describe('ProviderCredentialCache + EnvSecretsAdapter cache invalidation (CR-6 / M2-AR-4)', () => {
  const ref = 'env:SMPP_TEST_BIND_REF';
  const ENV_CRED_VAR = 'ACC_TEST_ROTATION_CRED';
  const ENV_KEK_VAR = 'ACC_TEST_ROTATION_KEK';
  const envCredRef = `env:${ENV_CRED_VAR}`;
  const envKekRef = `env:${ENV_KEK_VAR}`;

  afterEach(() => {
    delete process.env[ENV_CRED_VAR];
    delete process.env[ENV_KEK_VAR];
  });

  it('serves cached credential for <60s without re-reading credential or KEK (R1-F3)', async () => {
    let now = 0;
    const { secrets, calls } = port('env', sealed(ref, randomBytes(4).toString('hex')));
    const cache = new ProviderCredentialCache(secrets, { now: () => now, kekReference: KEK_REF });
    const resolutions = () => calls.filter((c) => c === ref).length;
    await cache.resolve(ref);
    now = PROVIDER_CREDENTIAL_CACHE_MAX_MS - 1;
    await cache.resolve(ref);
    expect(resolutions()).toBe(1);
    expect(calls).toEqual([ref, KEK_REF]);
    now = PROVIDER_CREDENTIAL_CACHE_MAX_MS;
    await cache.resolve(ref);
    expect(resolutions()).toBe(2);
  });

  it('validates KEK references eagerly in constructor without quoting values (R1-F2) and caps TTL at 60 s', () => {
    const { secrets } = port();
    for (const kekReference of ['', 'not-a-reference', 'env:', undefined as unknown as string]) {
      expect(() => new ProviderCredentialCache(secrets, { now: () => 0, kekReference })).toThrow(
        'The key-encryption key reference must be a <backend>:<locator> reference',
      );
    }
    expect(
      () =>
        new ProviderCredentialCache(secrets, {
          now: () => 0,
          kekReference: KEK_REF,
          previousKekReference: KEK_REF,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new ProviderCredentialCache(secrets, {
          now: () => 0,
          kekReference: KEK_REF,
          ttlMs: PROVIDER_CREDENTIAL_CACHE_MAX_MS + 1,
        }),
    ).toThrow(RangeError);
  });

  it('propagates invalidate() and invalidateAll() through EnvSecretsAdapter so rotation takes effect immediately', async () => {
    process.env[ENV_KEK_VAR] = `k-curr:${KEK_CURR.key.toString('hex')}`;
    process.env[ENV_CRED_VAR] = sealProviderCredential(KEK_CURR, envCredRef, 'pw-v1!');

    const adapter = new EnvSecretsAdapter();
    const cache = new ProviderCredentialCache(adapter, {
      now: () => 0,
      kekReference: envKekRef,
    });

    const first = await cache.resolve(envCredRef);
    expect(first.reveal()).toBe('pw-v1!');

    // Rotate secret in env; while cached both in ProviderCredentialCache and EnvSecretsAdapter, stale until invalidated.
    process.env[ENV_CRED_VAR] = sealProviderCredential(KEK_CURR, envCredRef, 'pw-v2!');
    expect((await cache.resolve(envCredRef)).reveal()).toBe('pw-v1!');

    cache.invalidate(envCredRef);
    const rotated = await cache.resolve(envCredRef);
    expect(rotated.reveal()).toBe('pw-v2!');

    // Rotate KEK too and clear all caches.
    const nextKek = { kid: 'k-next', key: randomBytes(32) };
    process.env[ENV_KEK_VAR] = `k-next:${nextKek.key.toString('base64url')}`;
    process.env[ENV_CRED_VAR] = sealProviderCredential(nextKek, envCredRef, 'pw-v3!');
    cache.invalidateAll();
    const afterKekRotation = await cache.resolve(envCredRef);
    expect(afterKekRotation.reveal()).toBe('pw-v3!');
  });
});
