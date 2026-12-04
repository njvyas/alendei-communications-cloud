import { createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EnvSecretsAdapter } from './env-secrets.adapter';
import {
  decodeProviderCredentialKek,
  deriveKekId,
  PROVIDER_CREDENTIAL_MAX_BYTES,
  PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES,
  PROVIDER_CREDENTIAL_REFERENCE,
  ProviderCredentialSealError,
  sealProviderCredential,
  unsealProviderCredential,
  withDecodedKeks,
} from './provider-credential-seal';

/**
 * R-1 Security Remediation (03-Dec-2026): versioned `accpc2` sealed provider credentials.
 * All keys and values are generated per run; no static credential lives in this fixture.
 */
const REF = 'env:SEAL_TEST_REF';

describe('provider credential sealing (accpc2, AES-256-GCM, kid + padded frame + AAD)', () => {
  const kekBytes = randomBytes(32);
  const kek = { kid: 'k2026-12', key: kekBytes };
  const value = randomBytes(4).toString('hex'); // 8 characters: the SMPP v3.4 maximum

  it('round-trips short and long credentials inside fixed-length ciphertext (no length leakage)', () => {
    const sizes = ['x', value, 'y'.repeat(64), 'z'.repeat(PROVIDER_CREDENTIAL_MAX_BYTES)];
    const lengths = new Set<number>();
    const cipherLengths = new Set<number>();
    const expectedCtChars = (PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES * 4) / 3; // 344 exact

    for (const secret of sizes) {
      const envelope = sealProviderCredential(kek, REF, secret);
      expect(envelope).toMatch(
        /^accpc2\.k2026-12\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{344}\.[A-Za-z0-9_-]{22}$/,
      );
      if (secret.length >= 6) {
        expect(envelope).not.toContain(secret);
      }
      const parts = envelope.split('.');
      lengths.add(envelope.length);
      cipherLengths.add(parts[3]!.length);
      expect(unsealProviderCredential(kek, REF, envelope)).toBe(secret);
    }
    expect([...lengths]).toHaveLength(1);
    expect([...cipherLengths]).toEqual([expectedCtChars]);
  });

  it('round-trips UTF-8 multi-byte credentials up to PROVIDER_CREDENTIAL_MAX_BYTES octets', () => {
    const utf8 = '€'.repeat(85); // 85 * 3 = 255 UTF-8 bytes
    const envelope = sealProviderCredential(kek, REF, utf8);
    expect(unsealProviderCredential(kek, REF, envelope)).toBe(utf8);
    expect(() => sealProviderCredential(kek, REF, '€'.repeat(86))).toThrow(
      expect.objectContaining({ code: 'value_invalid' }),
    );
  });

  it('uses a fresh random IV on every seal', () => {
    const a = sealProviderCredential(kek, REF, value);
    const b = sealProviderCredential(kek, REF, value);
    expect(a).not.toBe(b);
    expect(a.split('.')[2]).not.toBe(b.split('.')[2]);
  });

  it('binds ciphertext to both reference and kid (swapping either fails closed)', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    expect(() => unsealProviderCredential(kek, 'env:SEAL_TEST_OTHER', envelope)).toThrow(
      expect.objectContaining({ code: 'unseal_failed' }),
    );
    const renamedKid = ['accpc2', 'other-kid', ...envelope.split('.').slice(2)].join('.');
    expect(() =>
      unsealProviderCredential({ kid: 'other-kid', key: kekBytes }, REF, renamedKid),
    ).toThrow(expect.objectContaining({ code: 'unseal_failed' }));
  });

  it('supports zero-downtime current + previous KEK rotation via kid selection', () => {
    const oldBytes = randomBytes(32);
    const newBytes = randomBytes(32);
    const oldKek = { kid: 'k-old', key: oldBytes };
    const newKek = { kid: 'k-new', key: newBytes };

    const oldEnvelope = sealProviderCredential(oldKek, REF, value);
    const newEnvelope = sealProviderCredential(newKek, REF, 'rotated!');

    expect(unsealProviderCredential([newKek, oldKek], REF, oldEnvelope)).toBe(value);
    expect(unsealProviderCredential([newKek, oldKek], REF, newEnvelope)).toBe('rotated!');
    // Once the previous KEK is retired, old envelopes are refused cleanly.
    expect(() => unsealProviderCredential([newKek], REF, oldEnvelope)).toThrow(
      expect.objectContaining({ code: 'unseal_failed' }),
    );
  });

  it('rejects legacy accpc1 envelopes, unknown versions, and malformed frames', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    const parts = envelope.split('.');
    const flippedCt = parts[3]!.startsWith('A')
      ? `B${parts[3]!.slice(1)}`
      : `A${parts[3]!.slice(1)}`;
    expect(() =>
      unsealProviderCredential(
        kek,
        REF,
        [parts[0], parts[1], parts[2], flippedCt, parts[4]].join('.'),
      ),
    ).toThrow(expect.objectContaining({ code: 'unseal_failed' }));

    for (const malformed of [
      value,
      '',
      'accpc1.AAAAAAAAAAAAAAAA.BBBB.CCCCCCCCCCCCCCCCCCCCCC',
      `accpc1.${parts.slice(2).join('.')}`,
      `accpc3.${parts.slice(1).join('.')}`,
      ` ${envelope}`,
      `${envelope}\n`,
      `accpc2.BAD_UPPER.${parts.slice(2).join('.')}`,
      `accpc2.${parts[1]}.${parts[2]}.short.${parts[4]}`,
    ]) {
      expect(() => unsealProviderCredential(kek, REF, malformed)).toThrow(
        expect.objectContaining({ code: 'not_sealed' }),
      );
    }
  });

  it('validates references strictly inside seal and unseal (no newline AAD injection)', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    for (const badRef of ['', 'plain', 'ENV:X', 'env:a\nb', 'env:a b', ':loc']) {
      expect(() => sealProviderCredential(kek, badRef, value)).toThrow(
        expect.objectContaining({ code: 'reference_invalid' }),
      );
      expect(() => unsealProviderCredential(kek, badRef, envelope)).toThrow(
        expect.objectContaining({ code: 'reference_invalid' }),
      );
    }
  });

  it('decodes canonical hex, base64, base64url and <kid>:<key>; rejects non-canonical inputs', () => {
    const rawHex = kekBytes.toString('hex');
    const rawB64 = kekBytes.toString('base64');
    const rawB64Url = kekBytes.toString('base64url');
    const autoKid = deriveKekId(kekBytes);

    expect(decodeProviderCredentialKek(rawHex)).toEqual({ kid: autoKid, key: kekBytes });
    expect(decodeProviderCredentialKek(rawB64)).toEqual({ kid: autoKid, key: kekBytes });
    expect(decodeProviderCredentialKek(rawB64Url)).toEqual({ kid: autoKid, key: kekBytes });
    expect(decodeProviderCredentialKek(`k1:${rawHex}`)).toEqual({ kid: 'k1', key: kekBytes });
    expect(decodeProviderCredentialKek(rawB64Url, { kid: 'k1' })).toEqual({
      kid: 'k1',
      key: kekBytes,
    });

    // Mixed alphabets, extra whitespace, non-zero trailing base64 pad bits, or mismatched kid fail.
    const mixedKeyBytes = Buffer.from([0xfb, 0xff, ...new Array<number>(30).fill(0x55)]);
    const mixedB64 = mixedKeyBytes.toString('base64'); // starts with '+/' -> swap '+' -> '-' mixes both alphabets
    const mixed = mixedB64.replace('+', '-');
    const altLast = rawB64[42] === 'A' ? 'B' : 'A';
    const badPadBits = `${rawB64.slice(0, 42)}${altLast}=`;
    const decodedBad = Buffer.from(badPadBits, 'base64');
    const expectBadPadRejection = decodedBad.toString('base64') !== badPadBits;

    for (const bad of [
      randomBytes(31).toString('base64'),
      randomBytes(33).toString('base64'),
      ` ${rawHex}`,
      `${rawHex} `,
      'not a key',
      '',
      'BADKID:' + rawHex,
      `k1:${mixed}`,
      mixed,
    ]) {
      expect(() => decodeProviderCredentialKek(bad)).toThrow(ProviderCredentialSealError);
    }
    if (expectBadPadRejection) {
      expect(() => decodeProviderCredentialKek(badPadBits)).toThrow(
        expect.objectContaining({ code: 'kek_invalid' }),
      );
    }
    expect(() => decodeProviderCredentialKek(`k1:${rawHex}`, { kid: 'k2' })).toThrow(
      expect.objectContaining({ code: 'kek_invalid' }),
    );
  });

  it('zeroises temporary decoded KEK buffers in finally even when sealing throws', () => {
    let capturedRef: Buffer | undefined;
    expect(() =>
      withDecodedKeks([{ text: `k1:${kekBytes.toString('hex')}` }], ([entry]) => {
        capturedRef = entry!.key;
        expect(Buffer.compare(capturedRef, kekBytes)).toBe(0);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(capturedRef).toBeDefined();
    expect(capturedRef!.every((byte) => byte === 0)).toBe(true);
  });

  it('never leaks secret material, KEKs, envelopes, or references in errors', () => {
    const envelope = sealProviderCredential(kek, REF, value);
    const messages: string[] = [];
    const attempts = [
      () => unsealProviderCredential(randomBytes(32), REF, envelope),
      () => unsealProviderCredential(kek, REF, value),
      () => decodeProviderCredentialKek(value.repeat(4)),
      () => sealProviderCredential(randomBytes(8), REF, value),
      () => sealProviderCredential(kek, 'env:bad ref', value),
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
    for (const secret of [
      value,
      kekBytes.toString('base64'),
      kekBytes.toString('hex'),
      envelope,
      'SEAL_TEST_REF',
    ]) {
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

  it('an accpc2 envelope satisfies the >=32 policy unchanged', async () => {
    const kekBytes = randomBytes(32);
    const value = randomBytes(4).toString('hex');
    const envelope = sealProviderCredential(kekBytes, `env:${VAR}`, value);
    expect(envelope.length).toBeGreaterThanOrEqual(32);
    process.env[VAR] = envelope;
    const resolved = await new EnvSecretsAdapter().resolve(`env:${VAR}`);
    expect(unsealProviderCredential(kekBytes, `env:${VAR}`, resolved)).toBe(value);
  });
});

/**
 * P0-REV-01: the database credential reference and AAD documented in the ADR-017 amendment
 * (§2.1.2) are the ones the implementation accepts and builds.
 */
describe('P0-REV-01: database credential AAD `pg:provider/<providerId>/v<version>`', () => {
  const ADR = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    'docs/adr/ADR-017-AMENDMENT-PROVIDER-CREDENTIAL-CUSTODY.md',
  );
  const kek = { kid: 'k2026-12', key: randomBytes(32) };
  const providerId = '0193f2a0-7c1e-7000-8000-0000000000e1';
  const dbRef = (id: string, version: number) => `pg:provider/${id}/v${version}`;
  const secret = randomBytes(4).toString('hex');

  it('the ADR documents exactly the implemented reference and AAD, and not the old form as current', () => {
    const adr = readFileSync(ADR, 'utf8');
    expect(adr).toContain('pg:provider/<providerId>/v<version>');
    expect(adr).toContain('accpc2\\n<kid>\\npg:provider/<providerId>/v<version>');
    expect(adr).toContain(PROVIDER_CREDENTIAL_REFERENCE.source);
    // The earlier colon form appears only where the ADR explains why it was replaced.
    expect(adr.match(/pg:provider:<providerId>:v<version>/g)).toHaveLength(1);
    expect(adr).toContain('**Why not `pg:provider:<providerId>:v<version>`**');
  });

  it('the current reference validator accepts the slash form and refuses the colon form', () => {
    expect(PROVIDER_CREDENTIAL_REFERENCE.test(dbRef(providerId, 1))).toBe(true);
    expect(PROVIDER_CREDENTIAL_REFERENCE.test(dbRef(providerId, 4294967295))).toBe(true);
    const colon = `pg:provider:${providerId}:v1`;
    expect(PROVIDER_CREDENTIAL_REFERENCE.test(colon)).toBe(false);
    expect(() => sealProviderCredential(kek, colon, secret)).toThrow(
      expect.objectContaining({ code: 'reference_invalid' }),
    );
  });

  it('the AAD is exactly accpc2 LF <kid> LF pg:provider/<providerId>/v<version>: an independent decipher opens the envelope', () => {
    const ref = dbRef(providerId, 3);
    const envelope = sealProviderCredential(kek, ref, secret);
    const [prefix, kid, iv, ciphertext, tag] = envelope.split('.') as [
      string,
      string,
      string,
      string,
      string,
    ];
    expect([prefix, kid]).toEqual(['accpc2', kek.kid]);
    const open = (aad: string) => {
      const decipher = createDecipheriv('aes-256-gcm', kek.key, Buffer.from(iv, 'base64url'), {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      const frame = Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64url')),
        decipher.final(),
      ]);
      return frame.subarray(2, 2 + frame.readUInt16BE(0)).toString('utf8');
    };
    expect(open(`accpc2\n${kek.kid}\npg:provider/${providerId}/v3`)).toBe(secret);
    // Any other byte sequence fails authentication, the colon form included.
    for (const aad of [
      `accpc2\n${kek.kid}\npg:provider:${providerId}:v3`,
      `accpc2\n${kek.kid}\npg:provider/${providerId}/v03`,
      `accpc2\n${kek.kid}\r\npg:provider/${providerId}/v3`,
      `accpc2\n${kek.kid}\npg:provider/${providerId.toUpperCase()}/v3`,
    ]) {
      expect(() => open(aad)).toThrow();
    }
  });

  it('an envelope opens only for its own provider and version (no swap, no rollback)', () => {
    const envelope = sealProviderCredential(kek, dbRef(providerId, 2), secret);
    expect(unsealProviderCredential(kek, dbRef(providerId, 2), envelope)).toBe(secret);
    for (const ref of [
      dbRef('0193f2a0-7c1e-7000-8000-0000000000e2', 2),
      dbRef(providerId, 1),
      dbRef(providerId, 3),
    ]) {
      expect(() => unsealProviderCredential(kek, ref, envelope)).toThrow(
        expect.objectContaining({ code: 'unseal_failed' }),
      );
    }
  });
});
