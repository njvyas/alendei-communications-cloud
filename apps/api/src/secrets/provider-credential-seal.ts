/**
 * R-1 (CTO authorisation 03-Dec-2026) — sealed provider credentials.
 *
 * A provider credential is stored only as a SEALED ENVELOPE, never as plaintext: AES-256-GCM
 * under a key-encryption key (KEK), with the credential's own reference as additional
 * authenticated data, so an envelope opens only under the reference it was sealed for.
 *
 *   accpc1.<iv>.<ciphertext>.<tag>        (each part base64url, no padding)
 *
 * Why: some provider protocols cap the credential far below the platform's secret policy (SMPP
 * v3.4 allows at most 8 characters, §4.1.1), while the secrets backend refuses any value shorter
 * than 32 characters (`env-secrets.adapter.ts`, `SECURITY.md` §3). Relaxing that global policy
 * is not permitted. An envelope is always longer than 32 characters, so the envelope and the KEK
 * both resolve through `SecretsPort` under the unchanged global policy, and the short
 * credential exists in plaintext only in memory, inside `ResolvedCredential`.
 *
 * Pure: no I/O, no logging. Every failure is a `ProviderCredentialSealError` with a fixed code;
 * no message ever carries a reference, envelope, key or value. Design: `docs/PROVIDER_CREDENTIAL_SEALING.md`.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const PROVIDER_CREDENTIAL_ENVELOPE_PREFIX = 'accpc1';

/** The KEK: exactly 32 random bytes, configured as base64 or base64url (43–44 characters). */
export const PROVIDER_CREDENTIAL_KEK_BYTES = 32;

/** The largest credential an envelope carries (UTF-8 bytes); protocols impose their own limits. */
export const PROVIDER_CREDENTIAL_MAX_BYTES = 256;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE = /^accpc1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{2,400})\.([A-Za-z0-9_-]{22})$/;
const KEK_TEXT = /^[A-Za-z0-9+/_-]{43}={0,1}$/;

export const PROVIDER_CREDENTIAL_SEAL_ERROR_CODES = [
  'kek_invalid',
  'not_sealed',
  'unseal_failed',
  'value_invalid',
] as const;
export type ProviderCredentialSealErrorCode = (typeof PROVIDER_CREDENTIAL_SEAL_ERROR_CODES)[number];

const MESSAGES: Readonly<Record<ProviderCredentialSealErrorCode, string>> = {
  kek_invalid: 'The provider credential key-encryption key is not 32 bytes of base64',
  not_sealed: 'The provider credential is not a sealed envelope',
  unseal_failed: 'The provider credential envelope could not be opened',
  value_invalid: 'The provider credential value is empty or too long to seal',
};

export class ProviderCredentialSealError extends Error {
  constructor(readonly code: ProviderCredentialSealErrorCode) {
    super(MESSAGES[code]);
    this.name = 'ProviderCredentialSealError';
  }
}

/** Decodes a configured KEK; refuses anything but exactly 32 bytes. */
export function decodeProviderCredentialKek(text: string): Buffer {
  if (typeof text !== 'string' || !KEK_TEXT.test(text.trim())) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  const key = Buffer.from(text.trim().replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (key.length !== PROVIDER_CREDENTIAL_KEK_BYTES) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  return key;
}

/** The authenticated data binding an envelope to its reference. */
function aad(reference: string): Buffer {
  return Buffer.from(`${PROVIDER_CREDENTIAL_ENVELOPE_PREFIX}\n${reference}`, 'utf8');
}

/** Seals `value` for `reference` under `kek` (a fresh random IV per call). */
export function sealProviderCredential(kek: Buffer, reference: string, value: string): string {
  if (kek.length !== PROVIDER_CREDENTIAL_KEK_BYTES) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  const plaintext = Buffer.from(typeof value === 'string' ? value : '', 'utf8');
  if (plaintext.length === 0 || plaintext.length > PROVIDER_CREDENTIAL_MAX_BYTES) {
    throw new ProviderCredentialSealError('value_invalid');
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', kek, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(reference));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  plaintext.fill(0);
  const tag = cipher.getAuthTag();
  return [PROVIDER_CREDENTIAL_ENVELOPE_PREFIX, iv, ciphertext, tag]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

/** Opens an envelope sealed for `reference` under `kek`; any mismatch is `unseal_failed`. */
export function unsealProviderCredential(kek: Buffer, reference: string, envelope: string): string {
  if (kek.length !== PROVIDER_CREDENTIAL_KEK_BYTES) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  const match = typeof envelope === 'string' ? ENVELOPE.exec(envelope.trim()) : null;
  if (!match) throw new ProviderCredentialSealError('not_sealed');
  const [, iv, ciphertext, tag] = match as unknown as [string, string, string, string];
  try {
    const decipher = createDecipheriv('aes-256-gcm', kek, Buffer.from(iv, 'base64url'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad(reference));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]);
    const value = plaintext.toString('utf8');
    plaintext.fill(0);
    return value;
  } catch {
    throw new ProviderCredentialSealError('unseal_failed');
  }
}
