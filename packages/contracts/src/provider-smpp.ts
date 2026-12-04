/**
 * SMPP multi-provider P1 (migration 0071; ADR-013 and ADR-017 amendments): the data contracts
 * of a provider's database-backed SMPP profile and of its sealed bind credential's MASKED
 * status. P1 defines the shapes only; no route serves or accepts them until P3.
 *
 * The bind credential itself has exactly one inbound shape, `PutProviderSmppBindRequest`,
 * write-only and never echoed. Every outbound shape is masked: whether a credential is
 * configured, its version, the id of the key-encryption key that sealed it and when — never the
 * value, the envelope or a reference to either (ADR-017 CR-3, CR-7; M2-AR-2).
 */

/** The life cycle of one stored credential version: created active, then retired or revoked. */
export const PROVIDER_CREDENTIAL_STATUSES = ['active', 'retired', 'revoked'] as const;
export type ProviderCredentialStatus = (typeof PROVIDER_CREDENTIAL_STATUSES)[number];

/**
 * An SMPP v3.4 bind password: 1..8 printable ASCII characters (§4.1.1, a 9-octet C-Octet
 * String). The API refuses anything else before sealing; the message names the rule only.
 */
export const SMPP_BIND_VALUE_PATTERN = /^[\x20-\x7e]{1,8}$/;

/** `GET /providers/:id/smpp-profile` (P3): the stored, non-secret profile. */
export interface ProviderSmppProfileDto {
  readonly providerId: string;
  /** The profile exactly as `validateSmppProfile()` accepted it; it names no bind value. */
  readonly profile: Readonly<Record<string, unknown>>;
  /** +1 on every update. */
  readonly revision: number;
  readonly updatedAt: string;
}

/** `PUT /providers/:id/smpp-profile` (P3): the whole non-secret profile, validated in full. */
export interface PutProviderSmppProfileRequest {
  readonly profile: Readonly<Record<string, unknown>>;
}

/** The masked status of a provider's active bind credential (`providers.read`). */
export interface ProviderCredentialStatusDto {
  readonly providerId: string;
  readonly configured: boolean;
  /** The active version; `null` when none is configured. */
  readonly version: number | null;
  /** The key-encryption key id that sealed the active version (not the key). */
  readonly kekId: string | null;
  /** ISO-8601 time the active version was stored; `null` when none is configured. */
  readonly updatedAt: string | null;
}

/**
 * `PUT /providers/:id/smpp-credential` (P3, `providers.credentials.manage`): the bind value,
 * accepted once over HTTPS with `Cache-Control: no-store`, sealed at once and never returned.
 * The response is a `ProviderCredentialStatusDto`.
 */
export interface PutProviderSmppBindRequest {
  readonly value: string;
}
