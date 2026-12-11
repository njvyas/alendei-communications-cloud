import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AppConfigService } from '../config/app-config.service';
import { DISABLED_SMPP_RUNTIME } from '../provider-adapters/smpp/smpp-runtime';
import { sealProviderCredential } from '../secrets/provider-credential-seal';
import type { SecretsPort } from '../secrets/secrets.port';
import {
  buildSmppRuntime,
  readSmppRuntimeDocument,
  SmppRuntimeConfigurationError,
} from './smpp-runtime.module';

/** R-2 (03-Dec-2026): the SMPP deployment plane. Keys and values are generated per run. */
const PROVIDER = '0193f2a0-7c1e-7000-8000-0000000000a1';
const BIND_REF = 'env:ACC_SMPP_TEST_BIND';
const KEK_REF = 'env:ACC_SMPP_TEST_KEK';

const document = (credentialRef = BIND_REF) =>
  JSON.stringify({
    version: 1,
    providers: [
      {
        providerId: PROVIDER,
        smpp: {
          host: 'smsc.example.test',
          port: 2776,
          systemId: 'acctest',
          credentialRef,
          dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
        },
      },
    ],
  });

function config(smpp: Partial<AppConfigService['smpp']>, workerEnabled = true): AppConfigService {
  return {
    smpp: {
      adapterEnabled: true,
      profileFile: '/etc/acc/smpp.json',
      credentialKekRef: KEK_REF,
      ...smpp,
    },
    dispatch: { workerEnabled, pollIntervalMs: 1000, batchSize: 10 },
  } as unknown as AppConfigService;
}

function secrets(values: Record<string, string> = {}, backend = 'env'): SecretsPort {
  return {
    backend,
    resolve: async (reference) => {
      if (!(reference in values)) throw new Error('unknown reference');
      return values[reference]!;
    },
  };
}

describe('buildSmppRuntime (R-2)', () => {
  it('disabled (the default): the disabled runtime, and the document is never read', () => {
    const read = jest.fn(() => document());
    const runtime = buildSmppRuntime(config({ adapterEnabled: false }), secrets(), read);
    expect(runtime).toBe(DISABLED_SMPP_RUNTIME);
    expect(runtime.providers.size).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it('enabled: loads the document once; sessions start only where the dispatch worker runs', () => {
    const read = jest.fn(() => document());
    const withWorker = buildSmppRuntime(config({}, true), secrets(), read);
    expect(read).toHaveBeenCalledWith('/etc/acc/smpp.json');
    expect(withWorker).toMatchObject({ enabled: true, warmOnStart: true });
    expect([...withWorker.providers.keys()]).toEqual([PROVIDER]);
    expect(buildSmppRuntime(config({}, false), secrets(), () => document()).warmOnStart).toBe(
      false,
    );
  });

  it('its credential source opens a sealed envelope with the configured key-encryption key', async () => {
    const kek = randomBytes(32);
    const value = randomBytes(4).toString('hex');
    const runtime = buildSmppRuntime(
      config({}),
      secrets({
        [BIND_REF]: sealProviderCredential(kek, BIND_REF, value),
        [KEK_REF]: kek.toString('base64'),
      }),
      () => document(),
    );
    await expect(runtime.bindSecrets.resolve(BIND_REF).then((c) => c.reveal())).resolves.toBe(
      value,
    );
  });

  it('refuses to start: invalid document, backend mismatch, missing settings — without quoting values', () => {
    const attempt = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected a refusal');
    };
    const invalid = attempt(() =>
      buildSmppRuntime(config({}), secrets(), () => document().replace('2776', '0')),
    );
    expect(invalid).toBeInstanceOf(SmppRuntimeConfigurationError);
    const mismatch = attempt(() =>
      buildSmppRuntime(config({}), secrets({}, 'vault'), () => document()),
    );
    expect(mismatch.message).toMatch(/name another secrets backend/);
    const missing = attempt(() =>
      buildSmppRuntime(config({ credentialKekRef: undefined }), secrets(), () => document()),
    );
    expect(missing.message).toMatch(/PROVIDER_CREDENTIAL_KEK_REF/);
    // Review R2-F1: a KEK reference on another backend is refused at start-up.
    const kekElsewhere = attempt(() =>
      buildSmppRuntime(config({ credentialKekRef: 'vault:ACC_SMPP_TEST_KEK' }), secrets(), () =>
        document(),
      ),
    );
    expect(kekElsewhere).toBeInstanceOf(SmppRuntimeConfigurationError);
    expect(kekElsewhere.message).toMatch(/PROVIDER_CREDENTIAL_KEK_REF must be a reference on/);
    const samePrev = attempt(() =>
      buildSmppRuntime(config({ previousCredentialKekRef: KEK_REF }), secrets(), () => document()),
    );
    expect(samePrev).toBeInstanceOf(SmppRuntimeConfigurationError);
    expect(samePrev.message).toMatch(/PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF must differ/);

    const selfCred = attempt(() =>
      buildSmppRuntime(config({}), secrets(), () => document(KEK_REF)),
    );
    expect(selfCred).toBeInstanceOf(SmppRuntimeConfigurationError);
    expect(selfCred.message).toMatch(/must not equal a key-encryption key reference/);

    for (const e of [invalid, mismatch, missing, kekElsewhere, samePrev, selfCred]) {
      expect(e.message).not.toContain('smsc.example.test');
      expect(e.message).not.toContain('ACC_SMPP_TEST_BIND');
      expect(e.message).not.toContain('ACC_SMPP_TEST_KEK');
      expect(e.message).not.toContain(PROVIDER);
    }
  });

  it('supports isolated KEK file trust plane, previousCredentialKekRef rotation, and cache invalidation', async () => {
    const kekDir = mkdtempSync(join(tmpdir(), 'acc-kek-plane-'));
    try {
      const k1 = { kid: 'k-file-1', key: randomBytes(32) };
      const k2 = { kid: 'k-file-2', key: randomBytes(32) };
      const bindSecret = randomBytes(4).toString('hex');
      const kekFile = join(kekDir, 'kek.env');
      writeFileSync(
        kekFile,
        `ACC_SMPP_TEST_KEK=${k2.kid}:${k2.key.toString('hex')}\nACC_SMPP_TEST_KEK_PREV=${k1.kid}:${k1.key.toString('hex')}\n`,
        { mode: 0o600 },
      );
      chmodSync(kekFile, 0o600);

      // Plane A (`secrets`) holds ONLY the sealed ciphertext envelope, NOT the KEK!
      let currentEnvelope = sealProviderCredential(k1, BIND_REF, bindSecret);
      const planeASecrets: SecretsPort = {
        backend: 'env',
        resolve: async (reference) => {
          if (reference !== BIND_REF) throw new Error('Plane A must not hold KEKs');
          return currentEnvelope;
        },
      };
      const runtime = buildSmppRuntime(
        config({
          previousCredentialKekRef: 'env:ACC_SMPP_TEST_KEK_PREV',
          credentialKekFile: kekFile,
        }),
        planeASecrets,
        () => document(),
      );
      expect((await runtime.bindSecrets.resolve(BIND_REF)).reveal()).toBe(bindSecret);

      // Re-seal under new key in Plane B (`kek.env`), invalidate, and verify clean rotation.
      const k3 = { kid: 'k-file-3', key: randomBytes(32) };
      const rotatedSecret = randomBytes(4).toString('hex');
      writeFileSync(
        kekFile,
        `ACC_SMPP_TEST_KEK=${k3.kid}:${k3.key.toString('base64url')}\nACC_SMPP_TEST_KEK_PREV=${k2.kid}:${k2.key.toString('hex')}\n`,
        { mode: 0o600 },
      );
      chmodSync(kekFile, 0o600);
      currentEnvelope = sealProviderCredential(k3, BIND_REF, rotatedSecret);
      runtime.bindSecrets.invalidate(BIND_REF);
      (runtime.bindSecrets as { invalidateAll?: () => void }).invalidateAll?.();
      expect((await runtime.bindSecrets.resolve(BIND_REF)).reveal()).toBe(rotatedSecret);
    } finally {
      rmSync(kekDir, { recursive: true, force: true });
    }
  });
});

describe('readSmppRuntimeDocument', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-smpp-runtime-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a regular file; refuses a missing file, a directory and an oversized file by fixed message', () => {
    const file = join(dir, 'smpp.json');
    writeFileSync(file, document());
    expect(readSmppRuntimeDocument(file)).toBe(document());
    for (const path of [join(dir, 'missing.json'), dir]) {
      expect(() => readSmppRuntimeDocument(path)).toThrow('SMPP_PROFILE_FILE cannot be read');
    }
    const big = join(dir, 'big.json');
    writeFileSync(big, ' '.repeat(64 * 1024 + 1));
    expect(() => readSmppRuntimeDocument(big)).toThrow(/at most/);
  });
});
