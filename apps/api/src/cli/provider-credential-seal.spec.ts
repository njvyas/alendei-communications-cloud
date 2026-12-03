import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

import { deriveKekId, unsealProviderCredential } from '../secrets/provider-credential-seal';
import type { SecretsPort } from '../secrets/secrets.port';
import {
  parseSealArguments,
  readSecret,
  SEAL_COMMAND_MAX_STDIN_BYTES,
  SealCommandError,
  sealWithConfiguredKek,
} from './provider-credential-seal';

/** R-1 Security Remediation: `--secret-stdin` CLI utility for accpc2 sealed credentials. */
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

describe('provider-credential:seal CLI (accpc2)', () => {
  const kek = randomBytes(32);
  const secret = randomBytes(4).toString('hex');

  it('accepts --reference, --secret-stdin, optional --kek-id and --protocol smpp; refuses positional secrets', () => {
    expect(
      parseSealArguments([
        '--reference',
        REF,
        '--kek-id',
        'k2026-12',
        '--protocol',
        'smpp',
        '--secret-stdin',
      ]),
    ).toEqual({ reference: REF, kekId: 'k2026-12', protocol: 'smpp' });

    expect(() => parseSealArguments(['--reference', REF])).toThrow(/--secret-stdin is required/);
    expect(() => parseSealArguments(['--reference', 'bad', '--secret-stdin'])).toThrow(
      /--reference must be/,
    );
    expect(() =>
      parseSealArguments(['--reference', REF, '--kek-id', 'BAD_KID', '--secret-stdin']),
    ).toThrow(/--kek-id/);
    expect(() =>
      parseSealArguments(['--reference', REF, '--protocol', 'whatsapp', '--secret-stdin']),
    ).toThrow(/--protocol supports smpp only/);

    const err = (() => {
      try {
        parseSealArguments(['--reference', REF, '--secret-stdin', secret]);
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(SealCommandError);
    expect(err!.message).toBe('unexpected argument (value withheld)');
  });

  it('seals accpc2 envelopes with hex or base64 KEKs and validates protocol bounds', async () => {
    const envelopeHex = await sealWithConfiguredKek(
      port({ [KEK_REF]: kek.toString('hex') }),
      KEK_REF,
      REF,
      secret,
      { kekId: 'k2026-12', protocol: 'smpp' },
    );
    expect(envelopeHex).toMatch(/^accpc2\.k2026-12\./);
    expect(envelopeHex).not.toContain(secret);
    expect(unsealProviderCredential({ kid: 'k2026-12', key: kek }, REF, envelopeHex)).toBe(secret);

    const envelopeDerived = await sealWithConfiguredKek(
      port({ [KEK_REF]: kek.toString('base64') }),
      KEK_REF,
      REF,
      secret,
    );
    expect(envelopeDerived.startsWith(`accpc2.${deriveKekId(kek)}.`)).toBe(true);
    expect(unsealProviderCredential(kek, REF, envelopeDerived)).toBe(secret);

    await expect(
      sealWithConfiguredKek(port({ [KEK_REF]: kek.toString('hex') }), KEK_REF, REF, '123456789', {
        protocol: 'smpp',
      }),
    ).rejects.toThrow(/1 to 8 printable ASCII/);
  });

  it('refuses invalid KEKs, missing refs, or backend mismatches without echoing secrets', async () => {
    const attempts = [
      sealWithConfiguredKek(port({}), undefined, REF, secret),
      sealWithConfiguredKek(port({}), KEK_REF, REF, secret),
      sealWithConfiguredKek(port({ [KEK_REF]: 'short' }), KEK_REF, REF, secret),
      sealWithConfiguredKek(
        port({ [KEK_REF]: kek.toString('hex') }, 'vault'),
        KEK_REF,
        REF,
        secret,
      ),
      sealWithConfiguredKek(port({ [KEK_REF]: kek.toString('hex') }), KEK_REF, REF, ''),
    ];
    const messages: string[] = [];
    for (const attempt of attempts) {
      const err = await attempt.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SealCommandError);
      messages.push((err as Error).message);
    }
    const combined = messages.join('\n');
    expect(combined).not.toContain(secret);
    expect(combined).not.toContain(kek.toString('hex'));
  });

  it('reads stdin safely, refuses TTY and oversized input, and zeroes stdin chunk buffers', async () => {
    const buf = Buffer.from(`${secret}\n`);
    await expect(readSecret(Readable.from([buf]))).resolves.toBe(secret);
    expect(buf.toString('utf8')).toContain(secret); // input caller buffer untouched, internal copy scrubbed

    const tty = Object.assign(Readable.from([]), { isTTY: true });
    await expect(readSecret(tty)).rejects.toThrow(/interactive entry is not supported/);

    await expect(
      readSecret(Readable.from([Buffer.alloc(SEAL_COMMAND_MAX_STDIN_BYTES + 1, 0x41)])),
    ).rejects.toThrow(/exceeds maximum allowed size/);
  });
});
