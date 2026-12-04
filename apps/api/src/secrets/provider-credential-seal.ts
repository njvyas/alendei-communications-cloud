/**
 * R-1 Security Remediation — versioned sealed provider credentials (`accpc2`).
 *
 * A provider credential is stored only as a SEALED ENVELOPE, never as plaintext: AES-256-GCM
 * under a versioned key-encryption key (`kid`), inside a fixed-length padded plaintext frame so
 * ciphertext length never reveals whether the secret is 1, 8, or 256 bytes, and with AAD
 * bound to `(version, kid, reference)` so envelopes cannot be downgraded, moved across KEKs,
 * or swapped between providers.
 *
 *   accpc2.<kid>.<iv>.<ciphertext>.<tag>   (iv/ct/tag base64url unpadded; ct always 344 chars)
 *
 * Legacy `accpc1.*` envelopes (unpadded, no `kid`) are refused (`not_sealed`) to block
 * downgrade attacks. Pure: no I/O, no logging; temporary KEK and plaintext buffers are zeroised
 * in `finally`. Design and KEK trust-plane separation: `docs/PROVIDER_CREDENTIAL_SEALING.md`.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const PROVIDER_CREDENTIAL_ENVELOPE_PREFIX = 'accpc2';

/** `<backend>:<locator>`: a lower-case backend name and a plain locator, nothing else. */
export const PROVIDER_CREDENTIAL_REFERENCE = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9_./-]{1,200}$/;

/** Lower-case identifier for a KEK version (`accpc2.<kid>.*`). */
export const PROVIDER_CREDENTIAL_KEK_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The KEK: exactly 32 random bytes (64 hex chars, 44 canonical base64, or 43 base64url). */
export const PROVIDER_CREDENTIAL_KEK_BYTES = 32;

/** The largest credential an envelope carries (UTF-8 bytes); protocols impose their own limits. */
export const PROVIDER_CREDENTIAL_MAX_BYTES = 256;

/** Fixed frame size: 2-byte big-endian length prefix + 256-byte padded payload (344 b64url chars). */
export const PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES = 2 + PROVIDER_CREDENTIAL_MAX_BYTES;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const CIPHERTEXT_B64URL_LEN = (PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES * 4) / 3; // 344 exact
const ENVELOPE = new RegExp(
  `^${PROVIDER_CREDENTIAL_ENVELOPE_PREFIX}\\.([a-z0-9][a-z0-9_-]{0,31})\\.([A-Za-z0-9_-]{16})\\.([A-Za-z0-9_-]{${CIPHERTEXT_B64URL_LEN}})\\.([A-Za-z0-9_-]{22})$`,
);
const KEK_HEX = /^[0-9a-f]{64}$/i;
const KEK_B64 = /^[A-Za-z0-9+/]{43}=$/;
const KEK_B64URL = /^[A-Za-z0-9_-]{43}$/;

export const PROVIDER_CREDENTIAL_SEAL_ERROR_CODES = [
  'kek_invalid',
  'not_sealed',
  'reference_invalid',
  'unseal_failed',
  'value_invalid',
] as const;
export type ProviderCredentialSealErrorCode = (typeof PROVIDER_CREDENTIAL_SEAL_ERROR_CODES)[number];

const MESSAGES: Readonly<Record<ProviderCredentialSealErrorCode, string>> = {
  kek_invalid: 'The provider credential key-encryption key or key id is not valid',
  not_sealed: 'The provider credential is not a valid accpc2 sealed envelope',
  reference_invalid: 'The provider credential reference is not valid for sealing',
  unseal_failed: 'The provider credential envelope could not be opened',
  value_invalid: 'The provider credential value is empty or too long to seal',
};

export class ProviderCredentialSealError extends Error {
  constructor(readonly code: ProviderCredentialSealErrorCode) {
    super(MESSAGES[code]);
    this.name = 'ProviderCredentialSealError';
  }
}

export interface ProviderCredentialKek {
  readonly kid: string;
  readonly key: Buffer;
}

export type ProviderCredentialKekInput = Buffer | ProviderCredentialKek;

/** Non-secret deterministic key id derived when a bare 32-byte key is supplied without a `<kid>:`. */
export function deriveKekId(key: Buffer): string {
  const digest = createHash('sha256').update('accpc2-kid\n').update(key).digest('hex');
  return `k_${digest.slice(0, 12)}`;
}

function normalizeKekInput(input: ProviderCredentialKekInput): ProviderCredentialKek {
  if (Buffer.isBuffer(input)) {
    if (input.length !== PROVIDER_CREDENTIAL_KEK_BYTES) {
      throw new ProviderCredentialSealError('kek_invalid');
    }
    return { kid: deriveKekId(input), key: input };
  }
  if (
    !input ||
    typeof input.kid !== 'string' ||
    !PROVIDER_CREDENTIAL_KEK_ID.test(input.kid) ||
    !Buffer.isBuffer(input.key) ||
    input.key.length !== PROVIDER_CREDENTIAL_KEK_BYTES
  ) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  return input;
}

function decodeRawKekBytes(material: string): Buffer {
  if (KEK_HEX.test(material)) {
    return Buffer.from(material, 'hex');
  }
  if (KEK_B64.test(material)) {
    const buf = Buffer.from(material, 'base64');
    if (buf.length === PROVIDER_CREDENTIAL_KEK_BYTES && buf.toString('base64') === material) {
      return buf;
    }
    buf.fill(0);
    throw new ProviderCredentialSealError('kek_invalid');
  }
  if (KEK_B64URL.test(material)) {
    const buf = Buffer.from(material, 'base64url');
    if (buf.length === PROVIDER_CREDENTIAL_KEK_BYTES && buf.toString('base64url') === material) {
      return buf;
    }
    buf.fill(0);
    throw new ProviderCredentialSealError('kek_invalid');
  }
  throw new ProviderCredentialSealError('kek_invalid');
}

/**
 * Decodes a configured KEK into `{ kid, key }`.
 * Accepts canonical 64-char hex, 44-char base64, or 43-char base64url, optionally prefixed by
 * `<kid>:` (e.g. `k2026:<key>`). Mixed alphabets, non-zero padding bits and whitespace are refused.
 */
export function decodeProviderCredentialKek(
  text: string,
  options?: { readonly kid?: string },
): ProviderCredentialKek {
  if (typeof text !== 'string' || text.length === 0) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  if (options?.kid !== undefined && !PROVIDER_CREDENTIAL_KEK_ID.test(options.kid)) {
    throw new ProviderCredentialSealError('kek_invalid');
  }
  const sep = text.indexOf(':');
  let inlineKid: string | undefined;
  let material = text;
  if (sep !== -1) {
    inlineKid = text.slice(0, sep);
    material = text.slice(sep + 1);
    if (!PROVIDER_CREDENTIAL_KEK_ID.test(inlineKid)) {
      throw new ProviderCredentialSealError('kek_invalid');
    }
    if (options?.kid !== undefined && options.kid !== inlineKid) {
      throw new ProviderCredentialSealError('kek_invalid');
    }
  }
  const key = decodeRawKekBytes(material);
  return { kid: inlineKid ?? options?.kid ?? deriveKekId(key), key };
}

/**
 * Decodes temporary KEK `Buffer`s for `fn` and zeroes every decoded buffer in `finally`.
 * Note: immutable JS `string` inputs/outputs cannot be zeroed by V8 userland; only binary
 * key and frame buffers are scrubbed.
 */
export function withDecodedKeks<T>(
  entries: readonly { readonly text: string; readonly kid?: string }[],
  fn: (keks: readonly ProviderCredentialKek[]) => T,
): T {
  const decoded: ProviderCredentialKek[] = [];
  try {
    for (const entry of entries) {
      decoded.push(
        decodeProviderCredentialKek(
          entry.text,
          entry.kid !== undefined ? { kid: entry.kid } : undefined,
        ),
      );
    }
    return fn(decoded);
  } finally {
    for (const entry of decoded) {
      entry.key.fill(0);
    }
  }
}

function assertReference(reference: string): void {
  if (typeof reference !== 'string' || !PROVIDER_CREDENTIAL_REFERENCE.test(reference)) {
    throw new ProviderCredentialSealError('reference_invalid');
  }
}

/** Additional authenticated data binding version, key id, and credential reference. */
function aad(kid: string, reference: string): Buffer {
  return Buffer.from(`${PROVIDER_CREDENTIAL_ENVELOPE_PREFIX}\n${kid}\n${reference}`, 'utf8');
}

/** Seals `value` for `reference` under `kek` inside a fixed-length 258-byte padded frame. */
export function sealProviderCredential(
  kekInput: ProviderCredentialKekInput,
  reference: string,
  value: string,
): string {
  const kek = normalizeKekInput(kekInput);
  assertReference(reference);
  if (typeof value !== 'string') {
    throw new ProviderCredentialSealError('value_invalid');
  }
  const plaintext = Buffer.from(value, 'utf8');
  if (plaintext.length === 0 || plaintext.length > PROVIDER_CREDENTIAL_MAX_BYTES) {
    plaintext.fill(0);
    throw new ProviderCredentialSealError('value_invalid');
  }
  const frame = Buffer.alloc(PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES);
  try {
    frame.writeUInt16BE(plaintext.length, 0);
    plaintext.copy(frame, 2);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', kek.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(kek.kid, reference));
    const ciphertext = Buffer.concat([cipher.update(frame), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      PROVIDER_CREDENTIAL_ENVELOPE_PREFIX,
      kek.kid,
      iv.toString('base64url'),
      ciphertext.toString('base64url'),
      tag.toString('base64url'),
    ].join('.');
  } finally {
    plaintext.fill(0);
    frame.fill(0);
  }
}

/**
 * Opens an `accpc2` envelope sealed for `reference` under a matching KEK (`current` or `previous`).
 * Refuses `accpc1` or malformed strings as `not_sealed`, and any KEK/reference/tag mismatch as `unseal_failed`.
 */
export function unsealProviderCredential(
  keksInput: ProviderCredentialKekInput | readonly ProviderCredentialKekInput[],
  reference: string,
  envelope: string,
): string {
  const list = Array.isArray(keksInput) ? keksInput : [keksInput];
  if (list.length === 0) throw new ProviderCredentialSealError('kek_invalid');
  const keks = list.map((item) => normalizeKekInput(item));
  assertReference(reference);

  const match = typeof envelope === 'string' ? ENVELOPE.exec(envelope) : null;
  if (!match) throw new ProviderCredentialSealError('not_sealed');
  const [, kid, iv, ciphertext, tag] = match as unknown as [string, string, string, string, string];

  const matchingKek = keks.find((candidate) => candidate.kid === kid);
  if (!matchingKek) {
    throw new ProviderCredentialSealError('unseal_failed');
  }

  let frame: Buffer | undefined;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      matchingKek.key,
      Buffer.from(iv, 'base64url'),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(aad(kid, reference));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    frame = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]);
    if (frame.length !== PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES) {
      throw new ProviderCredentialSealError('unseal_failed');
    }
    const len = frame.readUInt16BE(0);
    if (len < 1 || len > PROVIDER_CREDENTIAL_MAX_BYTES) {
      throw new ProviderCredentialSealError('unseal_failed');
    }
    let nonZeroPad = 0;
    for (let i = 2 + len; i < PROVIDER_CREDENTIAL_PADDED_FRAME_BYTES; i += 1) {
      nonZeroPad |= frame[i]!;
    }
    if (nonZeroPad !== 0) {
      throw new ProviderCredentialSealError('unseal_failed');
    }
    return frame.subarray(2, 2 + len).toString('utf8');
  } catch (error) {
    if (error instanceof ProviderCredentialSealError) throw error;
    throw new ProviderCredentialSealError('unseal_failed');
  } finally {
    frame?.fill(0);
  }
}
