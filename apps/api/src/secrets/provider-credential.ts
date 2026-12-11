/**
 * SMS Release 1 Wave 1 (W1-6/W1-7, owner authorisation 27-Nov-2026, item 4) — provider
 * credential resolution, inside the secrets module (ADR-017 §6, CR-MED-11).
 *
 * A provider credential is reached only through a `<backend>:<locator>` REFERENCE held in
 * provider configuration (the SMPP profile's `credentialRef`); the value is resolved here,
 * through `SecretsPort`, when a session is established, and is handed to the adapter as a
 * `ResolvedCredential` that the adapter reveals only to build the bind request.
 *
 *   M2-AR-5 — a `ResolvedCredential` can be created only by `resolveProviderCredential` (the
 *     constructor is guarded by a module-private token), and a reference whose backend differs
 *     from its configured `SecretsPort` backend fails closed before anything is resolved.
 *   M2-AR-4 — `ProviderCredentialCache` serves a value for at most 60 s (injected clock), and
 *     `invalidate` drops it at once (both cache entry and underlying `SecretsPort` cache).
 *   M2-AR-2 — every error is a `ProviderCredentialError` with a fixed code and message: no
 *     reference, locator or value. The credential renders as `[REDACTED]` in JSON, string and
 *     `util.inspect` form.
 *
 * R-1 Security Remediation (03-Dec-2026):
 *   - Sealed envelopes use versioned `accpc2.<kid>.<iv>.<ciphertext>.<tag>` framing with fixed
 *     length padding (`provider-credential-seal.ts`, `docs/PROVIDER_CREDENTIAL_SEALING.md`).
 *   - KEKs may live on a distinct trust plane (`kekSecrets`) separate from the envelope backend,
 *     and zero-downtime KEK rotation is supported via optional `previousKekReference`.
 *   - Decoded KEK buffers and decrypted frame buffers are zeroised in `finally`.
 *
 * Not covered here, and recorded as open: M2-AR-1 (the claim-bound database read of the
 * reference) and M2-AR-3 (the two-person lifecycle) need the `provider_credentials` migration,
 * which waits for the M-B migration numbering (owner decision D-2, 26-Nov-2026). Wave 1 keeps
 * the reference in an in-memory profile. Neither is waived (owner decision 27-Nov-2026).
 */
import { inspect } from 'node:util';

import {
  PROVIDER_CREDENTIAL_REFERENCE,
  ProviderCredentialSealError,
  sealProviderCredential,
  unsealProviderCredential,
  withDecodedKeks,
} from './provider-credential-seal';
import { parseSecretReference, type SecretsPort } from './secrets.port';

export { PROVIDER_CREDENTIAL_REFERENCE };

/** The longest a resolved provider credential may be served from cache (M2-AR-4). */
export const PROVIDER_CREDENTIAL_CACHE_MAX_MS = 60_000;

export const PROVIDER_CREDENTIAL_ERROR_CODES = [
  'invalid_reference',
  'backend_mismatch',
  'resolution_failed',
  'empty_value',
  'kek_unavailable',
  'kek_invalid',
  'not_sealed',
  'unseal_failed',
  // SMPP P1 (0071): the database store's own refusals.
  'value_invalid',
  'version_conflict',
  'write_refused',
  // SMPP P1 threat-model remediation (0072, F-4): a write is attributed to a named user.
  'actor_required',
] as const;
export type ProviderCredentialErrorCode = (typeof PROVIDER_CREDENTIAL_ERROR_CODES)[number];

const MESSAGES: Readonly<Record<ProviderCredentialErrorCode, string>> = {
  invalid_reference: 'The provider credential reference is not a valid reference',
  backend_mismatch: 'The provider credential reference names another secrets backend',
  resolution_failed: 'The provider credential could not be resolved',
  empty_value: 'The provider credential resolved to an empty value',
  kek_unavailable: 'The provider credential key-encryption key could not be resolved',
  kek_invalid: 'The provider credential key-encryption key is not valid',
  not_sealed: 'The provider credential is not sealed; plaintext or accpc1 credentials are refused',
  unseal_failed: 'The provider credential could not be opened',
  value_invalid: 'The provider bind credential must be 1 to 8 printable ASCII characters',
  version_conflict: 'The provider credential changed concurrently; retry',
  write_refused: 'The provider credential could not be stored',
  actor_required: 'The provider credential write must name the acting user',
};

/** A redacted failure: a fixed code and message, never the reference or the value (M2-AR-2). */
export class ProviderCredentialError extends Error {
  constructor(readonly code: ProviderCredentialErrorCode) {
    super(MESSAGES[code]);
    this.name = 'ProviderCredentialError';
  }
}

const CONSTRUCTION = Symbol('ResolvedCredential.construction');
const REDACTED = '[REDACTED]';

/** A resolved credential. Created only by `resolveProviderCredential` (M2-AR-5). */
export class ResolvedCredential {
  readonly #value: string;

  constructor(token: symbol, value: string) {
    if (token !== CONSTRUCTION) {
      throw new TypeError('A ResolvedCredential is created only by resolving a reference');
    }
    this.#value = value;
    Object.freeze(this);
  }

  /** The secret value, for building one outbound request. Never log, store or return it. */
  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return REDACTED;
  }

  toString(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}
Object.freeze(ResolvedCredential.prototype);

export interface ProviderCredentialKekConfig {
  /** Active KEK reference. */
  readonly currentRef: string;
  /** Optional previous KEK reference accepted during zero-downtime KEK rotation. */
  readonly previousRef?: string;
  /**
   * Optional dedicated SecretsPort for KEK resolution on a separate trust plane (e.g. KMS,
   * Vault, or root-owned mount). Falls back to the credential port only in single-plane mode.
   */
  readonly kekSecrets?: SecretsPort;
}

/** A reference in the `<backend>:<locator>` form whose backend is the port's; else fail closed. */
function checkReference(secrets: SecretsPort, reference: string): void {
  if (typeof reference !== 'string' || !PROVIDER_CREDENTIAL_REFERENCE.test(reference)) {
    throw new ProviderCredentialError('invalid_reference');
  }
  let backend: string;
  try {
    backend = parseSecretReference(reference).backend;
  } catch {
    throw new ProviderCredentialError('invalid_reference');
  }
  if (backend !== secrets.backend.toLowerCase()) {
    throw new ProviderCredentialError('backend_mismatch');
  }
}

function normalizeKekConfig(
  kek: string | ProviderCredentialKekConfig,
): ProviderCredentialKekConfig {
  return typeof kek === 'string' ? { currentRef: kek } : kek;
}

function mapSealError(error: unknown): ProviderCredentialError {
  if (error instanceof ProviderCredentialSealError) {
    switch (error.code) {
      case 'kek_invalid':
        return new ProviderCredentialError('kek_invalid');
      case 'not_sealed':
        return new ProviderCredentialError('not_sealed');
      case 'reference_invalid':
        return new ProviderCredentialError('invalid_reference');
      case 'value_invalid':
        return new ProviderCredentialError('value_invalid');
      default:
        return new ProviderCredentialError('unseal_failed');
    }
  }
  return new ProviderCredentialError('unseal_failed');
}

/**
 * Resolves a provider credential reference through `secrets` and opens its `accpc2` sealed
 * envelope using current (or previous, during rotation) KEK resolved through `kekSecrets ?? secrets`.
 */
export async function resolveProviderCredential(
  secrets: SecretsPort,
  reference: string,
  kekConfig: string | ProviderCredentialKekConfig,
): Promise<ResolvedCredential> {
  const cfg = normalizeKekConfig(kekConfig);
  const kekPort = cfg.kekSecrets ?? secrets;

  checkReference(secrets, reference);
  checkReference(kekPort, cfg.currentRef);
  // The KEK is never a provider credential's own reference (R1-F2).
  if (reference === cfg.currentRef || reference === cfg.previousRef) {
    throw new ProviderCredentialError('invalid_reference');
  }
  if (cfg.previousRef !== undefined) {
    if (cfg.previousRef === cfg.currentRef) {
      throw new ProviderCredentialError('invalid_reference');
    }
    checkReference(kekPort, cfg.previousRef);
  }
  let envelope: string;
  try {
    envelope = await secrets.resolve(reference);
  } catch {
    // The port's own error names the reference; it is not passed on (M2-AR-2).
    throw new ProviderCredentialError('resolution_failed');
  }
  if (typeof envelope !== 'string' || envelope.length === 0) {
    throw new ProviderCredentialError('empty_value');
  }

  const kekTexts = await resolveKekTexts(kekPort, cfg);

  let value: string;
  try {
    value = withDecodedKeks(kekTexts, (keks) =>
      unsealProviderCredential(keks, reference, envelope),
    );
  } catch (e) {
    throw mapSealError(e);
  }
  if (value.length === 0) throw new ProviderCredentialError('empty_value');
  return new ResolvedCredential(CONSTRUCTION, value);
}

/** Resolves the current KEK, then the previous one when configured (CR-6 rotation). */
async function resolveKekTexts(
  kekPort: SecretsPort,
  cfg: ProviderCredentialKekConfig,
): Promise<{ readonly text: string }[]> {
  const kekTexts: { readonly text: string }[] = [];
  for (const kekRef of [
    cfg.currentRef,
    ...(cfg.previousRef !== undefined ? [cfg.previousRef] : []),
  ]) {
    try {
      const text = await kekPort.resolve(kekRef);
      kekTexts.push({ text });
    } catch {
      throw new ProviderCredentialError('kek_unavailable');
    }
  }
  return kekTexts;
}

/** Checks the KEK references of a database-backed store (no credential reference is involved). */
function checkKekConfig(kekPort: SecretsPort, cfg: ProviderCredentialKekConfig): void {
  checkReference(kekPort, cfg.currentRef);
  if (cfg.previousRef !== undefined) {
    if (cfg.previousRef === cfg.currentRef) throw new ProviderCredentialError('invalid_reference');
    checkReference(kekPort, cfg.previousRef);
  }
}

// --- SMPP P1 (migration 0071): envelopes stored in PostgreSQL ------------------------------------

const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_STORED_VERSION = 2_147_483_647;
/** An SMPP v3.4 bind password: 1..8 printable ASCII characters (§4.1.1, a 9-octet C-Octet String). */
const SMPP_BIND_VALUE = /^[\x20-\x7e]{1,8}$/;

/**
 * The reference a database-stored envelope is sealed for, and so its AES-GCM AAD binding:
 * `pg:provider/<providerId>/v<version>` (ADR-017 amendment §2.1.2, P0-REV-01). The provider id
 * is a lower-case UUID and the version a positive integer, so one row's envelope opens for that
 * row only. `pg` is an AAD namespace, not a SecretsPort backend: this reference is never resolved.
 */
export function storedProviderCredentialReference(providerId: string, version: number): string {
  if (typeof providerId !== 'string' || !LOWER_UUID.test(providerId)) {
    throw new ProviderCredentialError('invalid_reference');
  }
  if (!Number.isInteger(version) || version < 1 || version > MAX_STORED_VERSION) {
    throw new ProviderCredentialError('invalid_reference');
  }
  return `pg:provider/${providerId}/v${version}`;
}

/** `value_invalid` unless `value` is 1..8 printable ASCII characters; the message never names it. */
export function assertSmppBindValue(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !SMPP_BIND_VALUE.test(value)) {
    throw new ProviderCredentialError('value_invalid');
  }
}

/**
 * Seals a bind value for one stored row under the CURRENT KEK only (a new version is never
 * sealed under the previous key). Checks the value first: 1..8 printable ASCII characters, or
 * `value_invalid` — the message names the rule, never the value.
 */
export async function sealStoredProviderCredential(
  kekSecrets: SecretsPort,
  kekConfig: ProviderCredentialKekConfig,
  providerId: string,
  version: number,
  value: string,
): Promise<{ readonly kekId: string; readonly envelope: string }> {
  assertSmppBindValue(value);
  const reference = storedProviderCredentialReference(providerId, version);
  const port = kekConfig.kekSecrets ?? kekSecrets;
  checkKekConfig(port, kekConfig);
  const [current] = await resolveKekTexts(port, { currentRef: kekConfig.currentRef });
  try {
    return withDecodedKeks([current!], ([kek]) => ({
      kekId: kek!.kid,
      envelope: sealProviderCredential(kek!, reference, value),
    }));
  } catch (e) {
    throw mapSealError(e);
  }
}

/**
 * Opens an envelope returned by `app_smpp_bind_credential` for `providerId`. The reference is
 * rebuilt from the provider id the caller asked for and the version the row carries, so an
 * envelope sealed for another provider or another version fails authentication (`unseal_failed`).
 * The current and, during KEK rotation, the previous KEK are accepted (CR-6).
 */
export async function openStoredProviderCredential(
  kekSecrets: SecretsPort,
  kekConfig: ProviderCredentialKekConfig,
  providerId: string,
  row: { readonly version: number; readonly kekId: string; readonly envelope: string },
): Promise<ResolvedCredential> {
  const reference = storedProviderCredentialReference(providerId, row.version);
  if (typeof row.envelope !== 'string' || row.envelope.length === 0) {
    throw new ProviderCredentialError('empty_value');
  }
  // The row's kek_id must name the key the envelope says it was sealed under (DBSEC-6); the
  // database CHECK enforces the same, this refuses a row that did not come from that table.
  if (row.envelope.split('.')[1] !== row.kekId) {
    throw new ProviderCredentialError('unseal_failed');
  }
  const port = kekConfig.kekSecrets ?? kekSecrets;
  checkKekConfig(port, kekConfig);
  const kekTexts = await resolveKekTexts(port, kekConfig);
  let value: string;
  try {
    value = withDecodedKeks(kekTexts, (keks) =>
      unsealProviderCredential(keks, reference, row.envelope),
    );
  } catch (e) {
    throw mapSealError(e);
  }
  if (value.length === 0) throw new ProviderCredentialError('empty_value');
  return new ResolvedCredential(CONSTRUCTION, value);
}

export interface ProviderCredentialCacheOptions {
  readonly now: () => number;
  /** The active KEK reference (`PROVIDER_CREDENTIAL_KEK_REF`, R-1). */
  readonly kekReference: string;
  /** Optional previous KEK reference accepted during rotation (`PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF`). */
  readonly previousKekReference?: string;
  /** Optional separate SecretsPort for KEK trust-plane isolation. */
  readonly kekSecrets?: SecretsPort;
  readonly ttlMs?: number;
}

/**
 * A provider credential source with a bounded cache (M2-AR-4). Concurrent requests for one
 * reference share a single resolution; a failed resolution is never cached.
 */
export class ProviderCredentialCache {
  readonly #secrets: SecretsPort;
  readonly #kekConfig: ProviderCredentialKekConfig;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #entries = new Map<
    string,
    { readonly at: number; readonly value: Promise<ResolvedCredential> }
  >();

  constructor(secrets: SecretsPort, options: ProviderCredentialCacheOptions) {
    const ttl = options.ttlMs ?? PROVIDER_CREDENTIAL_CACHE_MAX_MS;
    if (!Number.isFinite(ttl) || ttl < 0 || ttl > PROVIDER_CREDENTIAL_CACHE_MAX_MS) {
      throw new RangeError(
        `The provider credential cache lifetime must be 0 to ${PROVIDER_CREDENTIAL_CACHE_MAX_MS} ms`,
      );
    }
    // Fail at construction (start-up), not at the first bind (R1-F2). Fixed message: no value.
    if (
      typeof options.kekReference !== 'string' ||
      !PROVIDER_CREDENTIAL_REFERENCE.test(options.kekReference)
    ) {
      throw new TypeError(
        'The key-encryption key reference must be a <backend>:<locator> reference',
      );
    }
    if (options.previousKekReference !== undefined) {
      if (
        typeof options.previousKekReference !== 'string' ||
        !PROVIDER_CREDENTIAL_REFERENCE.test(options.previousKekReference) ||
        options.previousKekReference === options.kekReference
      ) {
        throw new TypeError(
          'The previous key-encryption key reference must be a distinct <backend>:<locator> reference',
        );
      }
    }
    this.#secrets = secrets;
    this.#kekConfig = {
      currentRef: options.kekReference,
      ...(options.previousKekReference !== undefined
        ? { previousRef: options.previousKekReference }
        : {}),
      ...(options.kekSecrets !== undefined ? { kekSecrets: options.kekSecrets } : {}),
    };
    this.#now = options.now;
    this.#ttlMs = ttl;
  }

  /** The credential for `reference`, from cache while younger than the lifetime. */
  resolve(reference: string): Promise<ResolvedCredential> {
    const now = this.#now();
    const hit = this.#entries.get(reference);
    if (hit && now - hit.at < this.#ttlMs) return hit.value;
    this.#entries.delete(reference);
    const value = resolveProviderCredential(this.#secrets, reference, this.#kekConfig);
    if (this.#ttlMs > 0) {
      this.#entries.set(reference, { at: now, value });
      value.catch(() => {
        if (this.#entries.get(reference)?.value === value) this.#entries.delete(reference);
      });
    }
    return value;
  }

  /**
   * Drops a cached credential at once: after a refused bind, a rotation or a revocation.
   * Also evicts the reference from the underlying `SecretsPort` if supported (`CR-6`).
   */
  invalidate(reference: string): void {
    this.#entries.delete(reference);
    this.#secrets.invalidate?.(reference);
  }

  /** Drops all cached credentials and underlying KEK/credential backend cache entries during KEK rotation. */
  invalidateAll(): void {
    const refs = [...this.#entries.keys()];
    this.#entries.clear();
    for (const ref of refs) {
      this.#secrets.invalidate?.(ref);
    }
    this.#secrets.invalidateAll?.();
    const kekPort = this.#kekConfig.kekSecrets ?? this.#secrets;
    kekPort.invalidate?.(this.#kekConfig.currentRef);
    if (this.#kekConfig.previousRef !== undefined) {
      kekPort.invalidate?.(this.#kekConfig.previousRef);
    }
    this.#kekConfig.kekSecrets?.invalidateAll?.();
  }
}
