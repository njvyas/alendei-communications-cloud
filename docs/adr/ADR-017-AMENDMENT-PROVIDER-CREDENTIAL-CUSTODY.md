# ADR-017 Amendment: Sealed Database Credential Custody, RBAC & Lifecycle for Multi-Provider SMPP

- **Status:** **PROPOSED DRAFT (P0 DELIVERABLE — AWAITING INDEPENDENT REVIEW & CTO APPROVAL BEFORE P1)**
- **Date:** 03 December 2026
- **Amends:** `PROVIDER_ADAPTER.md` §4a (`CR-1..CR-8`, `§4a.1–§4a.3`) and `ADR-017` (`M2-AR-1..M2-AR-5`)
- **Baseline:** `c0f47b48eaaba855516a0789103ebb2f19772f31`

---

## 1. Context

`PROVIDER_CREDENTIAL_SEALING.md` established fixed-length `accpc2.<kid>.<iv>.<ciphertext>.<tag>` envelopes for 1–8 character SMPP bind passwords alongside `PROVIDER_CREDENTIAL_KEK_REF` / `PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF` and `EnvFileSecretsAdapter`. Supporting GUI-managed multi-provider onboarding requires persisting each provider's sealed credential envelope in PostgreSQL while strictly upholding cryptographic separation (`Plane A` vs `Plane B`), least-privilege DB access (`M2-AR-1`), redaction (`M2-AR-2`), rotation without restarts (`CR-6`), and auditability (`CR-7`).

---

## 2. Decisions Amending ADR-017 & `PROVIDER_ADAPTER.md` §4a

### 2.1 Storage Split: Ciphertext Envelopes in Plane A, KEK Custody in Plane B (`Resolves §4a.3 #8`)
1. **`provider_credentials` Table (Plane A — Encrypted Envelopes Only):**
   - Stores `(id, provider_id, version, kek_id, envelope, status, created_by_user_id, created_at, retired_at)` under platform-scope RLS (`app_has_platform_scope()`).
   - Database `CHECK` enforces strict `accpc2` grammar (`^accpc2\.[a-z0-9][a-z0-9_-]{0,31}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{344}\.[A-Za-z0-9_-]{22}$`) — fixed 344-character ciphertext hides secret length (1..256 bytes); plaintext and legacy `accpc1.*` envelopes are rejected at schema, service, and seal layers.
   - At most one `active` row per `provider_id` (`UNIQUE (provider_id) WHERE status = 'active'`).
2. **AAD Cryptographic Binding (`Prevents Swap/Rollback`):**
   - Database-persisted SMPP credentials bind AES-256-GCM AAD to:
     ```text
     accpc2\n<kid>\npg:provider:<providerId>:v<version>
     ```
   - Unsealing requires exact `(kid, providerId, version)` match, preventing DB ciphertext copying across providers or replay of retired credential versions into active slots.
3. **Key Custody on Plane B (`Mandatory Separation`):**
   - KEKs never enter PostgreSQL, `release.env`, `app.module` configs, or API responses.
   - **Production Requirement:** KEK material MUST be served by an implemented managed `SecretsPort` (`aws` KMS / `vault` Transit / `gcp` / `azure` adapter). `SECRETS_BACKEND=env` and `PROVIDER_CREDENTIAL_KEK_FILE` remain rejected when `APP_ENV=production`.
   - **Non-Production / Isolated Host Pilot:** `EnvFileSecretsAdapter` enforces `lstatSync` regular non-symlink file checks and `(mode & 0o077) === 0` (`mode 600`) on POSIX hosts (implemented in P0, `SMPP-INT-03`), plus `RLIMIT_CORE=0` / inspector disabled.

### 2.2 Database Principal Isolation (`M2-AR-1`)
- **`acc_app`:** Permitted to insert/rotate/revoke `provider_credentials` rows exclusively inside `SecretsModule` / authorized platform service calls (`app_has_platform_scope()`), returning **only non-secret masked status** (`{ configured, version, kekId, updatedAt }`) to controllers and UI (`CR-3`, `CR-7`).
- **`acc_dispatch`:** Read-only lookup of active `provider_credentials` restricted strictly to providers with `status IN ('active', 'draining')` (and wrapped in claim/session-scoped DB view/function per `M2-AR-1` when binding worker sessions).
- **`acc_auth`, `acc_relay`, `acc_delivery`, `acc_campaign`, `acc_journey`:** Zero table grants (`REVOKE ALL`).

### 2.3 Ownership, RBAC & Optional Two-Person Separation (`Resolves §4a.3 #1–#4`, `M2-AR-3`)
1. **Ownership Scope:** SMPP provider profiles and their bind credentials are **platform-scoped** infrastructure owned by Alendei platform operators (matching `providers` table semantics). Organization-level tenant credentials remain out of scope until separately authorized.
2. **New Granular Permission:** Add `PERMISSIONS.PROVIDERS_CREDENTIALS_MANAGE = 'providers.credentials.manage'` distinct from `providers.read` and `providers.manage`:
   - `providers.read`: View non-secret `provider_smpp_profiles` and masked credential status badge (`configured`, `version`, `kekId`, `updatedAt`).
   - `providers.manage`: Create/update/soft-delete `provider_smpp_profiles`, run connect-only probes, enable/disable/drain.
   - `providers.credentials.manage`: Write/rotate/revoke `provider_credentials` (`PUT /providers/:id/smpp-credential`).
3. **Dual-Control / Two-Person Rule (`M2-AR-3`):**
   - Configurable policy toggle `PROVIDER_CREDENTIAL_DUAL_CONTROL` (default `true` in `APP_ENV=production` / `staging`, optional in `dev`/`test`): when enabled, a user who creates/modifies `provider_credentials.created_by_user_id` cannot execute `POST /providers/:id/enable` for that provider (enforced transactionally), separating credential custodian from traffic activator.

### 2.4 Credential Lifecycle & Cache Propagation (`CR-6`, `CR-8`)
1. **Provision & Rotate (`PUT /providers/:id/smpp-credential`):**
   - Accepts plaintext bind secret once over HTTPS with `Cache-Control: no-store`, validates `^[\x20-\x7e]{1,8}$` (SMPP §4.1.1), seals synchronously via `withDecodedKeks` under active `current` KEK, scrubs buffers in `finally`, inserts `version = max + 1` (`active`) while marking prior `retired` atomically, bumps `provider_configuration_revision`, and emits audit action `provider.credential_rotated` (recording `providerId`, `version`, `kekId`, actor — **never** secret or envelope).
   - Worker nodes receive `pg_notify` + invalidate `ProviderCredentialCache` & `SecretsPort` entries immediately, draining/rebinding affected `SmppSession` within a bounded propagation window (<= 5s via NOTIFY, <= 30s reconciliation fallback).
2. **KEK Rotation:** Managed via `PROVIDER_CREDENTIAL_KEK_REF` (`current`) + `PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF` (`previous`) plus idempotent re-seal job `provider-credentials:rewrap-kek` converting `previous` `kid` rows to `current` `kid`.
3. **Revocation / Soft-Delete:** `DELETE /providers/:id` marks active `provider_credentials` as `status = 'revoked'`, invalidates caches, and terminates active `SmppSession` via `unbind` + socket close.
4. **Neutral Health Classification (`CR-8`):** Bind credential rejections (`AUTH_ERROR`) remain `neutral` in provider health & circuit breaker calculations so a single misconfigured credential cannot corrupt shared infrastructure metrics cleanly.

---

## 3. Items Explicitly Deferred Beyond P0

- Database migrations `0071+` (`P1`).
- Implementing managed KMS/Vault `SecretsPort` adapters (`P2` production blocker).
- Updating `credential-absence.architecture.spec.ts` allowlists (`P1/P2`, reviewed alongside implementation PRs).
