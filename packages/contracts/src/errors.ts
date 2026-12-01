/**
 * Error contract (`API.md` §7). Every error response uses this envelope, with a
 * stable machine-readable `code` namespaced by domain.
 */

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly correlationId: string;
  /**
   * `true` only where an identical retry (same idempotency key, unchanged
   * payload) is safe and may succeed. Clients must not blindly retry a 4xx/5xx
   * without checking this flag (`API.md` §7).
   */
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
}

export interface ApiErrorResponse {
  readonly error: ApiErrorBody;
}

export const ERROR_CODES = {
  // --- Auth ----------------------------------------------------------------
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  AUTH_TOKEN_INVALID: 'AUTH_TOKEN_INVALID',
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  AUTH_SESSION_REVOKED: 'AUTH_SESSION_REVOKED',
  AUTH_CREDENTIAL_REQUIRED: 'AUTH_CREDENTIAL_REQUIRED',
  AUTH_ACCOUNT_DISABLED: 'AUTH_ACCOUNT_DISABLED',
  AUTH_API_KEY_INVALID: 'AUTH_API_KEY_INVALID',
  AUTH_API_KEY_REVOKED: 'AUTH_API_KEY_REVOKED',
  AUTH_API_KEY_EXPIRED: 'AUTH_API_KEY_EXPIRED',

  // --- Authorization -------------------------------------------------------
  AUTHZ_PERMISSION_DENIED: 'AUTHZ_PERMISSION_DENIED',
  AUTHZ_SCOPE_DENIED: 'AUTHZ_SCOPE_DENIED',
  AUTHZ_PLATFORM_ROLE_REQUIRED: 'AUTHZ_PLATFORM_ROLE_REQUIRED',
  AUTHZ_CANNOT_GRANT_UNHELD_PERMISSION: 'AUTHZ_CANNOT_GRANT_UNHELD_PERMISSION',
  /**
   * The role was granted at a scope level its `allowedScopeTypes` does not
   * admit (`RBAC.md` §7, Phase 1B.5.5). Distinct from `AUTHZ_SCOPE_DENIED`,
   * which says the *actor* could not reach the scope: this says the request was
   * well-formed and the actor was entitled, but the role was never designed to
   * exist at that level. `API.md` §3c renders it `422`.
   */
  AUTHZ_SCOPE_TYPE_NOT_ADMITTED: 'AUTHZ_SCOPE_TYPE_NOT_ADMITTED',
  /**
   * The operation would leave the platform with no active administrator
   * (ADR-005 D-7, Phase 1B.5.6). Rendered `409`: the actor was authorized and
   * the request well-formed — the platform simply may not enter that state, and
   * the caller's remedy is to appoint another administrator first, not to
   * acquire more authority. Reporting it as `403` would send an administrator
   * looking for a permission it already holds.
   */
  AUTHZ_LAST_PLATFORM_ADMIN: 'AUTHZ_LAST_PLATFORM_ADMIN',
  /**
   * The operation would leave an organization that has an administrator with
   * none (ADR-015 R-11, D-MEDIUM-3b): no active user would hold the
   * organization's seeded `org_admin` at its organization scope. Rendered `409`
   * for the same reason as `AUTHZ_LAST_PLATFORM_ADMIN` — the actor was
   * authorized; the organization may not enter that state, and the remedy is
   * to appoint another administrator first.
   */
  AUTHZ_LAST_ORGANIZATION_ADMIN: 'AUTHZ_LAST_ORGANIZATION_ADMIN',
  /**
   * The operation would leave a reseller that has an administrator with none
   * (ADR-015 follow-up item 4, migration `0030`): no active user would hold
   * the seeded platform role `reseller_admin` at that reseller's scope.
   * Rendered `409` for the same reason as the platform and organization
   * codes; the remedy is to appoint another reseller administrator first.
   */
  AUTHZ_LAST_RESELLER_ADMIN: 'AUTHZ_LAST_RESELLER_ADMIN',

  // --- User lifecycle (Phase 1B.6.1) ---------------------------------------
  /**
   * The user is not in a state the requested lifecycle transition applies to:
   * already disabled, already active, or — on reactivation — holding no
   * credential at all, which `users_active_requires_credential` makes
   * unrepresentable as `active`.
   *
   * `409`, and one code rather than three. The actor was authorized and the
   * request well-formed; what is wrong is the *current state*, and `details`
   * carries it, so a client can tell the three apart without the API owing them
   * three codes. Distinct from `RESOURCE_CONFLICT`, which says a write
   * collided with another row — here nothing collided.
   */
  USER_LIFECYCLE_CONFLICT: 'USER_LIFECYCLE_CONFLICT',

  // --- API-key lifecycle (Phase 1B.6.2) ------------------------------------
  /**
   * The key is not in a state the requested lifecycle transition applies to —
   * today that means revoking a key that is already revoked.
   *
   * `409`, and modelled on `USER_LIFECYCLE_CONFLICT` rather than folded into it:
   * the actor was authorized and the request well-formed, what is wrong is the
   * *current state*, and `details.status` carries it. A separate code per
   * resource because a client branching on "which thing was in the wrong state"
   * should not have to parse a message to find out.
   *
   * Expiry is deliberately **not** a transition and never produces this: it is
   * derived from `expires_at` at read and at authentication, so there is no
   * moment at which something transitions a key into it.
   */
  API_KEY_LIFECYCLE_CONFLICT: 'API_KEY_LIFECYCLE_CONFLICT',

  // --- Organization lifecycle (Phase 1C.1a, ADR-012) -----------------------
  /**
   * `409`: the organization's current status does not admit the operation — an
   * illegal lifecycle transition (F-1), or a tenant-data mutation in a
   * non-active organization (F-5). `details.status` carries the current status.
   */
  ORGANIZATION_LIFECYCLE_CONFLICT: 'ORGANIZATION_LIFECYCLE_CONFLICT',

  // --- Provider catalogue (Phase 2.1, ADR-013 F-5) ---------------------------
  /**
   * `409`: the provider's current status does not admit the transition
   * (`active → disabled | draining`, `draining → disabled | active`,
   * `disabled → active`; anything else). `details.status` carries the current
   * status.
   */
  PROVIDER_LIFECYCLE_CONFLICT: 'PROVIDER_LIFECYCLE_CONFLICT',
  /**
   * `422`: `adapterKey` does not name an adapter registered in code
   * (`PROVIDER_ADAPTER_KEYS`; ADR-013 F-9). Phase 2 registers `simulator` only.
   */
  PROVIDER_ADAPTER_UNKNOWN: 'PROVIDER_ADAPTER_UNKNOWN',
  /**
   * `409`: the provider's circuit breaker refused the submission without calling
   * the adapter (Phase 2.3, `PROVIDER_ADAPTER.md` §6c) — `open` inside its
   * cooldown, or `half_open` with its single probe slot held.
   * `details.circuitState` carries the state; `details.retryAfterMs` the time
   * left in the cooldown when `open`.
   */
  PROVIDER_CIRCUIT_OPEN: 'PROVIDER_CIRCUIT_OPEN',

  // --- Workspace and team lifecycle (Phase 1C.1b, ADR-012 F-6) -------------
  /**
   * `409`: the workspace's current state does not admit the operation — it is
   * archived (update, archive, or receiving a new team, grant or API key), it is
   * the default workspace (archive), it still holds active teams (archive;
   * `details.activeTeams`), or it is not archived (restore). `details.status`
   * carries the current status.
   */
  WORKSPACE_LIFECYCLE_CONFLICT: 'WORKSPACE_LIFECYCLE_CONFLICT',
  /**
   * `409`: the team's current status does not admit the operation — archived
   * (update, archive, or receiving a new grant), or not archived (restore).
   * `details.status` carries the current status.
   */
  TEAM_LIFECYCLE_CONFLICT: 'TEAM_LIFECYCLE_CONFLICT',

  // --- Tenancy -------------------------------------------------------------
  TENANCY_CONTEXT_REQUIRED: 'TENANCY_CONTEXT_REQUIRED',
  /** A client-supplied tenant identifier disagreed with the resolved context. */
  TENANCY_CONTEXT_MISMATCH: 'TENANCY_CONTEXT_MISMATCH',
  TENANCY_SCOPE_OUT_OF_TENANT: 'TENANCY_SCOPE_OUT_OF_TENANT',
  /**
   * `403`: the organization is suspended or closed (ADR-012 F-4). Disclosed only
   * to a principal connected to that organization — holding a grant in it, or at
   * the reseller above it. Anyone else receives `TENANCY_CONTEXT_MISMATCH` or a
   * `404`, so an organization's status is never learnable from outside it.
   */
  TENANCY_ORGANIZATION_SUSPENDED: 'TENANCY_ORGANIZATION_SUSPENDED',
  TENANCY_ORGANIZATION_CLOSED: 'TENANCY_ORGANIZATION_CLOSED',

  // --- WebSocket tickets ---------------------------------------------------
  WS_TICKET_INVALID: 'WS_TICKET_INVALID',
  WS_TICKET_EXPIRED: 'WS_TICKET_EXPIRED',
  WS_TICKET_ALREADY_CONSUMED: 'WS_TICKET_ALREADY_CONSUMED',

  // --- Idempotency (`API.md` §4) -------------------------------------------
  /**
   * A duplicate arrived while the original was still executing and the wait for
   * it exceeded the lock timeout. Retryable: the original is committing or
   * rolling back, and the next attempt gets a definite answer.
   */
  IDEMPOTENCY_REQUEST_IN_PROGRESS: 'IDEMPOTENCY_REQUEST_IN_PROGRESS',
  /**
   * The key was already used for a *different* effective request — a different
   * body, a different route, or a different principal. The same key must always
   * mean the same request; accepting it would either replay someone else's
   * result or silently perform a second, different mutation.
   */
  IDEMPOTENCY_KEY_PAYLOAD_MISMATCH: 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH',
  /**
   * The supplied `Idempotency-Key` is not a well-formed key. Distinct from a
   * mismatch: nothing was looked up, because the value could not be one.
   */
  IDEMPOTENCY_KEY_INVALID: 'IDEMPOTENCY_KEY_INVALID',
  /**
   * The operation requires an `Idempotency-Key` and none was sent (Phase 7 PR
   * 7-2: the platform pricing catalogue's creating `POST`s). Without one a retry
   * could not be told apart from a second request; nothing was executed.
   */
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',

  // --- Billing: funds reservation at submission (Phase 7 PR 7-4, D-74-1) ------
  // Raised only when billing enforcement is enabled, after every other check of
  // the submission; nothing is persisted. No balance, limit or price is disclosed.
  /** `402`: the organization's available funds do not cover the reservation. */
  BILLING_INSUFFICIENT_FUNDS: 'BILLING_INSUFFICIENT_FUNDS',
  /** `422`: no rate card, active version or rule prices this message (fail closed). */
  BILLING_PRICE_NOT_CONFIGURED: 'BILLING_PRICE_NOT_CONFIGURED',
  /** `422`: the organization has no billing account of its billing mode (fail closed). */
  BILLING_ACCOUNT_NOT_CONFIGURED: 'BILLING_ACCOUNT_NOT_CONFIGURED',
  /** `403`: the organization's billing account is frozen. */
  BILLING_ACCOUNT_FROZEN: 'BILLING_ACCOUNT_FROZEN',
  /**
   * `503`, retryable: the billing account was contended past its lock timeout, or
   * the billing settings changed during the submission. Nothing was persisted; an
   * identical retry (same `Idempotency-Key`) is safe.
   */
  BILLING_BUSY: 'BILLING_BUSY',

  // --- Billing: operator resolution of unknown outcomes (Phase 7 PR 7-6c, D-76-3) ---
  // Platform billing.manage only. No amount is disclosed in the error.
  /** `409`: the outcome is not resolvable now: not an unknown outcome under enforcement, already resolved, or a request is pending. */
  BILLING_RESOLUTION_CONFLICT: 'BILLING_RESOLUTION_CONFLICT',
  /** `409`: the approved amount, or the outcome's amount or evidence, no longer matches the request; nothing executed. */
  BILLING_RESOLUTION_STALE: 'BILLING_RESOLUTION_STALE',
  /** `403`: the requester cannot approve or reject their own request (dual control). */
  BILLING_RESOLUTION_SELF_APPROVAL: 'BILLING_RESOLUTION_SELF_APPROVAL',

  // --- Billing: account operations (Phase 7 PR 7-6d-1, D-76d-1, D-76d-4) -------
  // Platform billing.manage only; self-approval reuses BILLING_RESOLUTION_SELF_APPROVAL.
  /** `409`: not possible now — already provisioned, no such account, already frozen or active, closed organization, or one already pending. */
  BILLING_ACCOUNT_OPERATION_CONFLICT: 'BILLING_ACCOUNT_OPERATION_CONFLICT',
  /** `409`: the approved amount, the credit limit or the account status no longer matches the request; nothing executed. */
  BILLING_ACCOUNT_OPERATION_STALE: 'BILLING_ACCOUNT_OPERATION_STALE',

  // --- Pagination (`API.md` §8a) -------------------------------------------
  /**
   * The cursor was malformed, its signature did not verify, or it was minted
   * under a different sort than the request asks for. One code for all three:
   * telling a caller which part of a forged cursor to fix is not information
   * the API owes it.
   */
  PAGINATION_CURSOR_INVALID: 'PAGINATION_CURSOR_INVALID',

  // --- Data Foundation (Phase 3.1) -----------------------------------------
  SUPPRESSION_ALREADY_ACTIVE: 'SUPPRESSION_ALREADY_ACTIVE',
  /**
   * `409`: the suppression is not `active`, so it cannot be lifted — lifting an
   * already-cleared entry would overwrite its recorded `clearedAt` and
   * `clearedReason`. Modelled on `API_KEY_LIFECYCLE_CONFLICT`; `details.status`
   * carries the current status.
   */
  SUPPRESSION_LIFECYCLE_CONFLICT: 'SUPPRESSION_LIFECYCLE_CONFLICT',
  PHONE_MISSING_COUNTRY_CODE: 'PHONE_MISSING_COUNTRY_CODE',
  INVALID_PHONE_NUMBER: 'INVALID_PHONE_NUMBER',
  INVALID_EMAIL_ADDRESS: 'INVALID_EMAIL_ADDRESS',
  TEMPLATE_APPROVAL_CONFLICT: 'TEMPLATE_APPROVAL_CONFLICT',
  CONSENT_FUTURE_TIMESTAMP: 'CONSENT_FUTURE_TIMESTAMP',

  // --- Provider Assignments (Phase 3.2) -----------------------------------
  ASSIGNMENT_PRIORITY_CONFLICT: 'ASSIGNMENT_PRIORITY_CONFLICT',
  PROVIDER_ASSIGNMENT_CONFLICT: 'PROVIDER_ASSIGNMENT_CONFLICT',
  PROVIDER_ASSIGNMENT_NOT_FOUND: 'PROVIDER_ASSIGNMENT_NOT_FOUND',
  PROVIDER_CHANNEL_MISMATCH: 'PROVIDER_CHANNEL_MISMATCH',

  // --- Orchestrator & Dispatch Execution (Phase 3.3) -----------------------
  RECIPIENT_SUPPRESSED: 'RECIPIENT_SUPPRESSED',
  CONSENT_REVOKED: 'CONSENT_REVOKED',
  TEMPLATE_NOT_APPROVED: 'TEMPLATE_NOT_APPROVED',
  NO_ACTIVE_PROVIDER_ASSIGNMENT: 'NO_ACTIVE_PROVIDER_ASSIGNMENT',
  MESSAGE_NOT_FOUND: 'MESSAGE_NOT_FOUND',

  // --- Data & Regulatory Foundation (Phase 4.1, Gate F.1) --------------------
  SMS_DLT_METADATA_REQUIRED: 'SMS_DLT_METADATA_REQUIRED',
  SMS_DLT_TEMPLATE_MISMATCH: 'SMS_DLT_TEMPLATE_MISMATCH',
  SMS_DLT_METADATA_INVALID: 'SMS_DLT_METADATA_INVALID',
  SMS_MAX_SEGMENTS_EXCEEDED: 'SMS_MAX_SEGMENTS_EXCEEDED',
  /**
   * `422` (CTO decision D5/E, 29-Nov-2026): the configured server segment ceiling
   * (`SMS_MAX_SEGMENTS`) is 1 — the single-part SMS pilot — and the rendered text needs
   * more than one segment. Refused before any message, queue or event row, wallet
   * reservation or idempotency key is written.
   */
  SMS_MULTIPART_NOT_ALLOWED: 'SMS_MULTIPART_NOT_ALLOWED',
  SMS_PAYLOAD_INVALID: 'SMS_PAYLOAD_INVALID',
  SMS_TEMPLATE_INVALID: 'SMS_TEMPLATE_INVALID',
  SMS_TEMPLATE_VARIABLE_INVALID: 'SMS_TEMPLATE_VARIABLE_INVALID',
  RCS_PAYLOAD_INVALID: 'RCS_PAYLOAD_INVALID',
  RCS_UNSAFE_ACTION_URL: 'RCS_UNSAFE_ACTION_URL',

  // --- End-to-End Multi-Channel Dispatch (Phase 4.3, Gate F.3) ---------------
  /**
   * `422`: the channel exists and is active but has no authorized send path
   * (`email`, `voice`; owner decision 24-Oct-2026). Nothing is stored.
   */
  CHANNEL_NOT_SUPPORTED: 'CHANNEL_NOT_SUPPORTED',

  // --- Domains & Customer Onboarding (Phase 4, U12) --------------------------
  DOMAIN_ALREADY_EXISTS: 'DOMAIN_ALREADY_EXISTS',
  DOMAIN_NOT_FOUND: 'DOMAIN_NOT_FOUND',
  DOMAIN_INVALID_FORMAT: 'DOMAIN_INVALID_FORMAT',
  DOMAIN_RESERVED: 'DOMAIN_RESERVED',
  DOMAIN_VERIFICATION_FAILED: 'DOMAIN_VERIFICATION_FAILED',
  DOMAIN_NOT_VERIFIED: 'DOMAIN_NOT_VERIFIED',
  DOMAIN_SUSPENDED: 'DOMAIN_SUSPENDED',
  DOMAIN_LIFECYCLE_CONFLICT: 'DOMAIN_LIFECYCLE_CONFLICT',

  // --- Reseller Hierarchy & Administration (Phase 4, U13) --------------------
  RESELLER_NOT_FOUND: 'RESELLER_NOT_FOUND',
  RESELLER_LIFECYCLE_CONFLICT: 'RESELLER_LIFECYCLE_CONFLICT',

  // --- Campaigns (Phase 8B) --------------------------------------------------
  CAMPAIGN_NOT_FOUND: 'CAMPAIGN_NOT_FOUND',
  CAMPAIGN_LIFECYCLE_CONFLICT: 'CAMPAIGN_LIFECYCLE_CONFLICT',
  CAMPAIGN_DISPATCH_DISABLED: 'CAMPAIGN_DISPATCH_DISABLED',
  CAMPAIGN_AUDIENCE_EMPTY: 'CAMPAIGN_AUDIENCE_EMPTY',

  // --- Journeys (Phase 8C) ---------------------------------------------------
  JOURNEY_NOT_FOUND: 'JOURNEY_NOT_FOUND',
  JOURNEY_VERSION_NOT_FOUND: 'JOURNEY_VERSION_NOT_FOUND',
  /** The version is published or retired: its graph can no longer change. */
  JOURNEY_VERSION_IMMUTABLE: 'JOURNEY_VERSION_IMMUTABLE',
  /** The draft graph changed since the caller read it (`expectedGraphSha256`). */
  JOURNEY_GRAPH_CONFLICT: 'JOURNEY_GRAPH_CONFLICT',
  /** Publication refused: the graph fails validation (`details.report`). */
  JOURNEY_GRAPH_INVALID: 'JOURNEY_GRAPH_INVALID',
  /** A journey has at most one draft version. */
  JOURNEY_DRAFT_EXISTS: 'JOURNEY_DRAFT_EXISTS',
  /** The journey's lifecycle state does not allow the operation (e.g. deleting an active journey). */
  JOURNEY_LIFECYCLE_CONFLICT: 'JOURNEY_LIFECYCLE_CONFLICT',
  /** 8C-2: activation needs a published version. */
  JOURNEY_NO_PUBLISHED_VERSION: 'JOURNEY_NO_PUBLISHED_VERSION',
  /**
   * 8C-2: the version contains a `send_message` node. Journey sends stay disabled until the
   * shared automation sending principal exists (owner decisions 1–2, 10-Nov-2026; 8C-5/8C-6).
   */
  JOURNEY_SEND_DISABLED: 'JOURNEY_SEND_DISABLED',
  /** 8C-2: API enrolment is only for a journey whose active version has an `api` entry trigger. */
  JOURNEY_TRIGGER_NOT_API: 'JOURNEY_TRIGGER_NOT_API',
  JOURNEY_EXECUTION_NOT_FOUND: 'JOURNEY_EXECUTION_NOT_FOUND',
  /** 8C-2: the execution has already ended (completed, exited or failed) and cannot be cancelled. */
  JOURNEY_EXECUTION_ENDED: 'JOURNEY_EXECUTION_ENDED',

  // --- Release 1 (CTO decision G-1, 28-Nov-2026) ------------------------------
  /**
   * `RELEASE_MESSAGING_DISABLED` is on: message sending, provider activation and outbound
   * automation execution are not available in this release (409). Refused after authentication,
   * before validation or any write.
   */
  MESSAGING_NOT_AVAILABLE: 'MESSAGING_NOT_AVAILABLE',

  // --- Generic -------------------------------------------------------------

  // Phase 5.0 provider webhook ingress (design spec Rev 2 §E). The 401 code is the same for
  // an unknown ingress key and a failed signature, so neither can be told apart (AC-SV-2).
  WEBHOOK_NOT_ACCEPTED: 'WEBHOOK_NOT_ACCEPTED',
  WEBHOOK_PAYLOAD_INVALID: 'WEBHOOK_PAYLOAD_INVALID',
  WEBHOOK_PAYLOAD_TOO_LARGE: 'WEBHOOK_PAYLOAD_TOO_LARGE',
  WEBHOOK_UNSUPPORTED_MEDIA_TYPE: 'WEBHOOK_UNSUPPORTED_MEDIA_TYPE',
  // Ingress-key administration: no server pepper configured; ingress enabled without a key.
  WEBHOOK_INGRESS_NOT_CONFIGURED: 'WEBHOOK_INGRESS_NOT_CONFIGURED',
  WEBHOOK_INGRESS_KEY_REQUIRED: 'WEBHOOK_INGRESS_KEY_REQUIRED',
  // Phase 5.0 PR-E: the operator simulator trigger refuses while DELIVERY_WEBHOOKS_ENABLED is off.
  WEBHOOK_INGRESS_DISABLED: 'WEBHOOK_INGRESS_DISABLED',

  // --- Segments (Phase 8A.1) ------------------------------------------------
  SEGMENT_NAME_EXISTS: 'SEGMENT_NAME_EXISTS',
  SEGMENT_NOT_FOUND: 'SEGMENT_NOT_FOUND',
  SEGMENT_CRITERIA_INVALID: 'SEGMENT_CRITERIA_INVALID',

  // --- Contacts Import & Export (Phase 8A.2) --------------------------------
  IMPORT_ROW_LIMIT_EXCEEDED: 'IMPORT_ROW_LIMIT_EXCEEDED',
  IMPORT_PAYLOAD_TOO_LARGE: 'IMPORT_PAYLOAD_TOO_LARGE',
  IDENTITY_CONFLICT: 'IDENTITY_CONFLICT',
  DUPLICATE_IDENTITY_EXISTS: 'DUPLICATE_IDENTITY_EXISTS',
  IDENTITY_REQUIRED: 'IDENTITY_REQUIRED',
  CSV_MALFORMED: 'CSV_MALFORMED',
  EXPORT_LIMIT_EXCEEDED: 'EXPORT_LIMIT_EXCEEDED',

  VALIDATION_FAILED: 'VALIDATION_FAILED',
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  RESOURCE_CONFLICT: 'RESOURCE_CONFLICT',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** Error codes for which an identical retry is safe and may succeed. */
export const RETRYABLE_ERROR_CODES: readonly ErrorCode[] = Object.freeze([
  ERROR_CODES.IDEMPOTENCY_REQUEST_IN_PROGRESS,
  ERROR_CODES.BILLING_BUSY,
  ERROR_CODES.RATE_LIMIT_EXCEEDED,
  ERROR_CODES.SERVICE_UNAVAILABLE,
]);

export function isRetryableErrorCode(code: string): boolean {
  return (RETRYABLE_ERROR_CODES as readonly string[]).includes(code);
}
