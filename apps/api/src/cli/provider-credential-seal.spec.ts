import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

import { unsealProviderCredential } from '../secrets/provider-credential-seal';
import type { SecretsPort } from '../secrets/secrets.port';
import {
  parseSealArguments,
  readSecret,
  SealCommandError,
  sealWithConfiguredKek,
} from './provider-credential-seal';

/** R-1 (03-Dec-2026): the sealing command. Keys and values are generated per run. */
const REF = 'env:ACC_SMPP_TEST_CREDENTIAL';
const KEK_REF = 'env:ACC_PROVIDER_CREDENTIAL_KEK_TEST';

function port(values: Record<string, string>, backend = 'env'): SecretsPort {
  return {
    backend,
    resolve: async (reference) => {
      if (!(reference in values)) throw new Error(`Unable to resolve "${reference}"`);
      return values[reference]!;
    },
  };
}

describe('provider-credential:seal', () => {
  const kek = randomBytes(32);
  const secret = randomBytes(4).toString('hex');

  it('accepts only --reference <ref> --secret-stdin; a value as an argument is refused unechoed', () => {
    expect(parseSealArguments(['--reference', REF, '--secret-stdin'])).toEqual({ reference: REF });
    expect(() => parseSealArguments(['--reference', REF])).toThrow(/--secret-stdin is required/);
    expect(() => parseSealArguments(['--secret-stdin', '--reference', 'not-a-ref'])).toThrow(
      /--reference must be/,
    );
    const error = (() => {
      try {
        parseSealArguments(['--reference', REF, '--secret-stdin', secret]);
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(SealCommandError);
    expect(error!.message).toBe('unexpected argument (value withheld)');
  });

  it('seals with the configured key-encryption key; the envelope opens only for its reference', async () => {
    const envelope = await sealWithConfiguredKek(
      port({ [KEK_REF]: kek.toString('base64') }),
      KEK_REF,
      REF,
      secret,
    );
    expect(envelope).not.toContain(secret);
    expect(unsealProviderCredential(kek, REF, envelope)).toBe(secret);
    expect(() => unsealProviderCredential(kek, 'env:OTHER', envelope)).toThrow();
  });

  it('refuses a missing or invalid key and a backend mismatch, with messages free of secrets', async () => {
    const attempts = [
      sealWithConfiguredKek(port({}), undefined, REF, secret),
      sealWithConfiguredKek(port({}), KEK_REF, REF, secret),
      sealWithConfiguredKek(port({ [KEK_REF]: 'short' }), KEK_REF, REF, secret),
      sealWithConfiguredKek(
        port({ [KEK_REF]: kek.toString('base64') }, 'vault'),
        KEK_REF,
        REF,
        secret,
      ),
      sealWithConfiguredKek(port({ [KEK_REF]: kek.toString('base64') }), KEK_REF, REF, ''),
    ];
    const messages: string[] = [];
    for (const attempt of attempts) {
      const e = await attempt.catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SealCommandError);
      messages.push((e as Error).message);
    }
    const all = messages.join('\n');
    expect(all).not.toContain(secret);
    expect(all).not.toContain(kek.toString('base64'));
  });

  it('reads the credential from a pipe, trimming one line ending, and refuses a terminal', async () => {
    await expect(readSecret(Readable.from([Buffer.from(`${secret}\n`)]))).resolves.toBe(secret);
    const tty = Object.assign(Readable.from([]), { isTTY: true });
    await expect(readSecret(tty)).rejects.toThrow(/interactive entry is not supported/);
  });
});
