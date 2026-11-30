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

### 2.1 Backend Secrets Architecture

```mermaid
flowchart LR
    subgraph Staging["Local / Staging Environment"]
        EnvRef["reference: 'env:META_SANDBOX_TOKEN'"] --> EnvAdapter["EnvSecretsAdapter"]
        EnvAdapter --> EnvVar["process.env[META_SANDBOX_TOKEN]"]
    end

    subgraph Production["Production Environment"]
        KmsRef["reference: 'kms:arn:aws:kms:...:key/...'"] --> KmsAdapter["KmsSecretsAdapter / VaultAdapter"]
        KmsAdapter --> CloudKMS["AWS KMS / HashiCorp Vault / GCP Secret Manager"]
    end

    DB[("Database: provider_credentials (Opaque Reference Only)")] --> Dispatcher["DispatchWorker"]
    Dispatcher --> SecretsPort["SecretsPort.resolve(ref)"]
    SecretsPort --> MetaAdapter["Inert MetaCloudApiSandboxAdapter (In-Memory Only)"]
```

---

## 3. Credential Lifecycle & Schema Design

### 3.1 Proposed Database Schema (Reference-Only)

```sql
CREATE TABLE IF NOT EXISTS provider_credentials (
    id UUID PRIMARY KEY DEFAULT uuidv7(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider_id UUID NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
    channel_code VARCHAR(20) NOT NULL CHECK (channel_code IN ('whatsapp', 'sms', 'rcs', 'email', 'voice')),
    
    -- Opaque SecretsPort References (Never plaintext tokens)
    access_token_ref VARCHAR(255) NOT NULL,
    webhook_secret_ref VARCHAR(255) NOT NULL,
    webhook_verify_token_ref VARCHAR(255) NOT NULL,
    
    -- Public Meta Identifiers (Non-Secret Configuration)
    waba_id VARCHAR(100) NOT NULL,
    phone_number_id VARCHAR(100) NOT NULL,
    phone_number_e164 VARCHAR(20) NOT NULL,
    
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    
    CONSTRAINT uq_provider_credentials_provider UNIQUE (org_id, provider_id)
);

ALTER TABLE provider_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY provider_credentials_tenant_isolation ON provider_credentials
    USING (org_id = current_setting('app.current_org_id', true)::uuid);
```

### 3.2 In-Memory Lifetime & Redaction Discipline

1. **Ephemerality:** The token is resolved strictly when the `DispatchWorker` claims a message for execution.
2. **Zero Retention:** The token is never written to `messages`, `message_attempts`, or audit logs.
3. **Logger Masking:** Pino logger redaction rules in `apps/api/src/observability/pino-http-options.ts` redact `Authorization: Bearer *`, `access_token`, and `verify_token` automatically.
4. **Process Garbage Collection:** In-memory references are scoped to the function invocation and discarded immediately after HTTP dispatch completes.

### 3.3 Credential Revocation and Rotation Runbook

1. **Rotation:**
   - Operator generates new System User token in Meta Developer Portal.
   - Operator provisions token into KMS/Vault locator: e.g. `vault kv put secret/orgs/<orgId>/meta access_token=<newToken>`.
   - Update database row to point to new locator version if needed: `access_token_ref = 'vault:secret/orgs/<orgId>/meta:v2'`.
2. **Emergency Revocation:**
   - Revoke token directly in Meta Developer Console (Business Manager -> System Users -> Revoke Token).
   - In ACC, update `provider_credentials.status = 'revoked'` via operator CLI.
   - Any in-flight submission immediately fails closed with `AUTH_ERROR`.

---

## 4. Meta Adapter (C.1) Inactive Status & Sandbox Integration Plan

Per CTO Direction and Week 1 Safeguards, **Task C.1 remains inactive**:
- No live Meta adapter is registered in `PROVIDER_ADAPTER_KEYS`.
- No HTTP requests to `graph.facebook.com` may be made.
- Inbound Meta webhooks remain disabled.

### Mandatory Pre-Activation Checklist for C.1 (Future Milestone)

Before any Meta Cloud API Sandbox sending may be authorized:
1. [ ] **Supported API Version Confirmation:** Confirm Graph API version `v21.0` remains active and supported by Meta.
2. [ ] **Credentials Provisioning via SecretsPort:** Tokens stored strictly behind KMS/Vault locators; zero secrets in Git or `.env`.
3. [ ] **Test Recipient Allowlist:** All test destination numbers registered in Meta Developer App whitelist and configured in `PILOT_ALLOWED_RECIPIENTS`.
4. [ ] **Network Egress Firewall Rule:** Container egress restricted exclusively to `graph.facebook.com:443`.
5. [ ] **Raw-Body HMAC Verification:** Inbound webhook route validates raw-body HMAC-SHA256 signatures before JSON parsing.
6. [ ] **Replay & Idempotency Safeguard:** Inbound webhook event IDs (`entry[0].changes[0].value.statuses[0].id`) stored and deduplicated via Redis idempotency barrier.
7. [ ] **Independent Security Review:** Independent signoff on credential handling, token resolution, and egress filters.
8. [ ] **Explicit CTO Authorization:** Written authorization from the CTO prior to container activation or traffic generation.
