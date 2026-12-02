# ADR-020: Secure Meta Credential Storage Architecture (SecretsPort & KMS Integration)

**Status:** **PROPOSED (DESIGN ONLY — PENDING INDEPENDENT SECURITY REVIEW & CTO AUTHORIZATION)**  
**Date:** 30 November 2026  
**Author:** Gemini (Antigravity)  
**Security Classification:** Critical — Cryptographic Material & Third-Party API Key Governance  
**Dependencies:** `SECURITY.md` §3, ADR-013 PD-2, `SecretsPort` (`apps/api/src/secrets/secrets.port.ts`)

---

## 1. Context & Security Imperative

Meta WhatsApp Cloud API requires three sensitive parameters for outbound messaging and webhook ingestion:
1. `META_ACCESS_TOKEN`: Long-lived System User access token or 24-hour developer temporary token.
2. `META_APP_SECRET`: Application secret used to compute and verify inbound webhook HMAC-SHA256 signatures (`X-Hub-Signature-256`).
3. `META_WEBHOOK_VERIFY_TOKEN`: Random string verified during Meta's GET webhook subscription challenge (`hub.verify_token`).

### Governing Security Invariant (S1)
Under `SECURITY.md` §3 and ADR-013 PD-2:
> **Zero Plaintext Secrets:** Application code must resolve secrets through `SecretsPort` and never read raw secret material directly. Secret material must never be committed to source code, Git, test fixtures, database seed scripts, or logging pipelines. Database tables must store only opaque *references* of the form `<backend>:<locator>`.

---

## 2. SecretsPort Integration & Architectural Topology

ACC currently defines the `SecretsPort` contract in `apps/api/src/secrets/secrets.port.ts`:

```typescript
export interface SecretsPort {
  /** Resolves a `<backend>:<locator>` reference to its secret value. */
  resolve(reference: string): Promise<string>;
  /** The backend this instance is backed by, for startup reporting. */
  readonly backend: string;
}
```

### Actual Current Secrets Implementation Constraints (Code Reality)
1. **Supported `SECRETS_BACKEND` enum (`apps/api/src/config/env.schema.ts`):** `['env', 'vault', 'aws', 'azure', 'gcp']` (default `'env'`). There is **no** `'kms'` backend key in `envSchema`.
2. **Implemented adapter (`apps/api/src/secrets/secrets.module.ts`):** Phase 1 implements **only** `EnvSecretsAdapter` (`backend === 'env'`). Configuring `vault`, `aws`, `azure`, or `gcp` fails startup hard until a corresponding managed-secrets adapter is implemented.
3. **`EnvSecretsAdapter` constraints (`apps/api/src/secrets/env-secrets.adapter.ts`):**
   - Enforces a **32-character minimum** on every resolved secret value (`value.length < 32` throws `SecretResolutionError`). Any `META_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`, or `META_ACCESS_TOKEN` resolved via `env:` must be at least 32 characters.
   - Caches resolved secrets indefinitely in an in-memory `Map` for the lifetime of the process — **runtime token rotation is not reflected without a process restart** under `EnvSecretsAdapter`. Managed adapters (`vault` / `aws` / `gcp` / `azure`) or explicit cache-invalidation/TTL semantics must be implemented before supporting zero-downtime secret rotation.

### 2.1 Target Secrets Topology (Design Proposal)

```mermaid
flowchart LR
    subgraph Staging["Local / Staging Environment (Current EnvSecretsAdapter)"]
        EnvRef["reference: 'env:META_SANDBOX_TOKEN'"] --> EnvAdapter["EnvSecretsAdapter (32-char min, cached)"]
        EnvAdapter --> EnvVar["process.env[META_SANDBOX_TOKEN]"]
    end

    subgraph Production["Production Environment (Unimplemented Managed Backends)"]
        MgrRef["reference: 'vault:...' / 'aws:...' / 'gcp:...'"] --> MgrAdapter["Future Vault/AWS/GCP/Azure SecretsAdapter"]
        MgrAdapter --> CloudKMS["HashiCorp Vault / AWS Secrets Manager / GCP Secret Manager"]
    end

    DB[("Proposed Table: provider_credentials (Not Yet Migrated)")] --> Dispatcher["DispatcherService (acc_dispatch)"]
    Dispatcher --> SecretsPort["SecretsPort.resolve(ref)"]
    SecretsPort --> MetaAdapter["Proposed MetaCloudApiSandboxAdapter (Not Implemented)"]
```

---

## 3. Credential Lifecycle & Proposed Schema Design

> [!NOTE]
> **Schema Status:** `packages/db/src/schema/providers.ts` deliberately omits `provider_credentials` (`ADR-013 F-1`). The DDL below is a **design proposal only** and has not been migrated or deployed. Note also that `providers` is a global platform-scoped table, whereas `organization_provider_assignments` links `org_id` and `provider_id`.

### 3.1 Proposed Database Schema (Reference-Only, Subject to Migration & RLS Review)

```sql
-- PROPOSED DDL ONLY (Not implemented; requires Drizzle migration & db:roles:reconcile review)
CREATE TABLE IF NOT EXISTS provider_credentials (
    id UUID PRIMARY KEY, -- Application-assigned uuidv7 (matching ACC schema convention)
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    provider_id UUID NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
    channel_code channel_code NOT NULL,

    -- Opaque SecretsPort References (Never plaintext tokens)
    access_token_ref TEXT NOT NULL,
    webhook_secret_ref TEXT NOT NULL,
    webhook_verify_token_ref TEXT NOT NULL,

    -- Public Meta Identifiers (Non-Secret Configuration)
    waba_id TEXT NOT NULL,
    phone_number_id TEXT NOT NULL,
    phone_number_e164 TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT uq_provider_credentials_org_provider UNIQUE (org_id, provider_id)
);

ALTER TABLE provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_credentials FORCE ROW LEVEL SECURITY;

-- Interactive tenant/control-plane sessions (`acc_app`): must use `app_current_org_id()`
-- (which wraps `nullif(current_setting('app.current_org_id', true), '')::uuid` to avoid
-- `''::uuid` cast failures on reset GUC values) and `app_content_context_valid()`.
CREATE POLICY provider_credentials_tenant_read ON provider_credentials
    FOR SELECT
    TO acc_app
    USING (org_id = app_current_org_id() AND (SELECT app_content_context_valid()));

CREATE POLICY provider_credentials_tenant_write ON provider_credentials
    FOR ALL
    TO acc_app
    USING (org_id = app_current_org_id() AND (SELECT app_content_context_valid()))
    WITH CHECK (org_id = app_current_org_id() AND (SELECT app_content_context_valid()));

-- Dispatch worker principal (`acc_dispatch`, ADR-014 §9):
-- `DispatcherService` executes on `acc_dispatch` without `app.current_user_id`, setting
-- `app.current_org_id`, `app.dispatch_message_id`, and `app.dispatch_claim_token` per transaction.
-- Therefore `acc_dispatch` requires an explicit read-only policy bound to the active claim.
CREATE POLICY provider_credentials_dispatch_read ON provider_credentials
    FOR SELECT
    TO acc_dispatch
    USING (
        org_id = app_current_org_id()
        AND status = 'active'
        AND EXISTS (
            SELECT 1 FROM message_dispatch_queue q
            WHERE q.message_id = app_dispatch_message_id()
              AND q.claim_token = app_dispatch_claim_token()
              AND q.org_id = provider_credentials.org_id
        )
    );
```

### 3.2 In-Memory Lifetime & Redaction Discipline

1. **Ephemerality (Proposed):** When Meta dispatch is implemented, the token must be resolved at dispatch execution time (never persisted to `messages`, `message_attempts`, or audit logs) and scoped strictly to the submission call. Note that because `ProviderAdapter` receives non-secret `ProviderAdapterContext` (`ADR-013 PD-2`), credential resolution must occur in an authorized deployment/dispatch boundary rather than letting providers store plaintext secrets in `provider_capabilities`.
2. **Zero Retention:** Tokens must never be written to `messages`, `message_attempts`, or audit logs.
3. **Logger Masking (`apps/api/src/observability/pino-http-options.ts`) — Current Coverage & Required Pre-Implementation Additions:**
   - **Currently redacted** in `REDACTED_PATHS`: `req.headers.authorization`, `req.headers["x-api-key"]`, `req.headers.cookie`, `accessToken`, `access_token` (top-level only), `*.accessToken`, `secret`, `*.secret`, `credential`, `apiKey`, `api_key`, etc.
   - **NOT yet redacted (must be added before C.1 / webhook wiring):** `verify_token`, `*.verify_token`, `verifyToken`, `*.verifyToken`, `*.access_token`, `app_secret`, `*.app_secret`, and query-parameter stripping for Meta GET webhook verification (`hub.verify_token`).
4. **Process Garbage Collection:** In-memory references in dispatch/webhook handlers must be scoped to the function invocation (subject to managed-backend caching policies).

### 3.3 Credential Revocation and Rotation Runbook (Proposed)

1. **Rotation:**
   - Operator generates new System User token in Meta Developer Portal.
   - Provision token into the configured secrets backend (e.g. `vault:...`, `aws:...`, `gcp:...`; or update environment variable + restart API replicas when using `EnvSecretsAdapter`).
   - Update `provider_credentials.access_token_ref` if the locator version changed.
2. **Emergency Revocation:**
   - Revoke token directly in Meta Developer Console (Business Manager -> System Users -> Revoke Token).
   - Mark credential row `revoked` (`provider_credentials.status = 'revoked'`).
   - Any in-flight submission fails closed with `AUTH_ERROR`.

---

## 4. Meta Adapter (C.1) Inactive Status & Sandbox Integration Plan

Per CTO Direction and Week 1 Safeguards, **Task C.1 remains inactive**:
- No live Meta adapter is registered in `PROVIDER_ADAPTER_KEYS` (which remains `['simulator']`).
- No HTTP requests to `graph.facebook.com` may be made.
- Inbound Meta webhooks remain disabled.

### Mandatory Pre-Activation Checklist for C.1 (Future Milestone)

Before any Meta Cloud API Sandbox sending may be authorized:
1. [ ] **Supported API Version Confirmation:** Confirm Graph API version `v21.0` remains active and supported by Meta.
2. [ ] **Managed Secrets Backend & Rotation:** Implement non-`env` `SecretsPort` adapter (`vault` / `aws` / `gcp` / `azure`) for production or enforce >= 32-char `env:` references with restart runbook for staging; zero secrets in Git.
3. [ ] **Logger Redaction Update:** Add `verify_token`, `*.verify_token`, `*.access_token`, and Meta `hub.verify_token` query-string redaction to `apps/api/src/observability/pino-http-options.ts`.
4. [ ] **Test Recipient Allowlist:** All test destination numbers registered in Meta Developer App whitelist and enforced locally before HTTP egress.
5. [ ] **Network Egress Firewall Rule:** Container egress restricted exclusively to `graph.facebook.com:443`.
6. [ ] **Raw-Body HMAC Verification:** Inbound webhook route validates raw-body `X-Hub-Signature-256` HMAC-SHA256 signatures before JSON parsing.
7. [ ] **Replay & Idempotency Safeguard:** Inbound webhook event IDs stored and deduplicated cleanly.
8. [ ] **Independent Security Review:** Independent signoff on credential handling, RLS policies for `acc_app` + `acc_dispatch`, and egress filters.
9. [ ] **Explicit CTO Authorization:** Written authorization from the CTO prior to container activation or traffic generation.
