# ADR-019: Pilot Messaging Authorization Architecture & Tenant Capability Gating

**Status:** **PROPOSED (DESIGN ONLY — PENDING INDEPENDENT SECURITY REVIEW & CTO AUTHORIZATION)**  
**Date:** 30 November 2026 (Updated: Pre-Review Remediation)  
**Author:** Gemini (Antigravity)  
**Security Classification:** Highly Sensitive — Outbound Transmission Governance  
**Dependencies:** CTO Direction (30-Nov-2026), Release 1 Freeze (`r1-rc2`), ADR-014, ADR-015  

---

## 1. Context & Problem Statement

In Release 1 (`r1-rc2`), outbound messaging is disabled globally via `RELEASE_MESSAGING_DISABLED=true` (CTO decision G-1). All **14** `@ReleaseMessagingGuarded()` route handlers across 7 controllers capable of initiating, queuing, scheduling, or activating messaging (`apps/api/src/common/release/release-messaging.spec.ts`) return `409 MESSAGING_NOT_AVAILABLE` before validation, idempotency, or database writes. Background workers (`DispatchWorker`, `CampaignDispatchWorker`, `JourneyRunner`) are pinned off.

To execute future sandbox/pilot milestones without weakening G-1 globally or exposing production to live sending, ACC requires a controlled, defense-in-depth authorization mechanism for sandbox and pilot tenants.

> [!NOTE]
> **Implementation Status (Unimplemented Design Proposal):** None of the Layer 2–4 controls described below (`POST .../sandbox/whatsapp/messages`, `MetaCloudApiSandboxAdapter`, `organizations.capabilities`, `PILOT_MESSAGING_ENABLED`, or recipient allowlist enforcement) exist in code, schema, or migrations today.

### The Invariant Conflict / Architectural Tension

A fundamental architectural tension exists between two non-negotiable requirements:
1. **Invariant 1 (Global Release Guard G-1):** `RELEASE_MESSAGING_DISABLED=true` must remain an unconditional, fail-closed barrier across all 14 `@ReleaseMessagingGuarded()` route handlers. It executes before validation, idempotency, or database writes, answering `409 MESSAGING_NOT_AVAILABLE`. It must NOT be weakened or bypassed.
2. **Invariant 2 (Sandbox/Pilot Testing):** Engineering and product require testing WhatsApp message sending against Meta Developer Sandbox test numbers.

**The Conflict:** If any implementation inserts a conditional check (e.g. `if (isPilotAllowed)`) *inside* the G-1 guard on the guarded production routes, it punctures the G-1 release barrier, violates fail-closed semantics, and introduces the risk of accidental live transmission.

**Resolution Policy:** ACC resolves this tension by **never inserting exceptions into the G-1 guard**. Instead, sandbox messaging is isolated into separate architectural layers and evaluated under explicit architectural alternatives.

---

## 2. Four-Layer Defense-in-Depth Architecture

To satisfy safety, tenant isolation, and outbound control, the proposed architecture explicitly separates four independent layers:

```mermaid
flowchart TD
    subgraph L1["Layer 1: Global Release Lock (G-1 — Implemented)"]
        G1Check{"RELEASE_MESSAGING_DISABLED=true?"}
        G1Refuse["409 MESSAGING_NOT_AVAILABLE (All 14 Guarded Route Handlers Locked)"]
    end

    subgraph L2["Layer 2: Dedicated Route & Adapter Isolation (Proposed)"]
        SandboxRoute["Dedicated Sandbox Subsystem (/sandbox/whatsapp/messages)"]
        AdapterIso["Physical Sandbox Adapter (MetaCloudApiSandboxAdapter)"]
    end

    subgraph L3["Layer 3: Tenant Capability Authorization (Proposed)"]
        AuthCheck["1. Principal JWT Authentication"]
        TenancyCheck["2. Organization Binding & RLS"]
        CapCheck{"3. Proposed pilot capability enabled & PILOT_MESSAGING_ENABLED=true?"}
        CapRefuse["403 AUTHZ_PERMISSION_DENIED / Capability Refusal"]
    end

    subgraph L4["Layer 4: Hard Provider Egress Boundary (Proposed)"]
        EgressCheck{"4. Recipient in Meta Sandbox Allowlist?"}
        RejectLocal["Local Refusal: INVALID_RECIPIENT (No HTTP egress)"]
        MetaSandbox["Meta Cloud API Sandbox (graph.facebook.com)"]
    end

    G1Check -- "True" --> G1Refuse
    SandboxRoute --> AuthCheck
    AuthCheck --> TenancyCheck
    TenancyCheck --> CapCheck
    CapCheck -- "False / Missing" --> CapRefuse
    CapCheck -- "True" --> AdapterIso
    AdapterIso --> EgressCheck
    EgressCheck -- "Not Allowed" --> RejectLocal
    EgressCheck -- "Allowed" --> MetaSandbox
```

### Layer 1: Global Release Lock (`RELEASE_MESSAGING_DISABLED`) — *Implemented*
- **Nature:** Platform-wide fail-closed kill-switch (`apps/api/src/common/release/release-messaging.ts`).
- **Scope:** Enforced across all 14 `@ReleaseMessagingGuarded()` route handlers (`POST /messages`, `POST /automation-controls/resume`, `POST /providers`, `POST /providers/:id/enable`, `POST /providers/:id/test-send`, `POST/PATCH/enable` on `/organizations/:orgId/provider-assignments`, `POST /campaigns/:id/dispatch|schedule|resume`, `POST /journeys/:id/activate|resume|enrollments`).
- **Invariant:** When `RELEASE_MESSAGING_DISABLED=true`, 100% of these handlers return `409 MESSAGING_NOT_AVAILABLE` before validation, idempotency, or database writes. Zero exceptions, bypasses, or conditional pilot checks exist inside this guard.

### Layer 2: Dedicated Sandbox Route Subsystem & Physical Adapter Isolation — *Proposed (Not Implemented)*
- **Nature:** Complete architectural separation of test endpoints and adapters from production pipelines.
- **Route Isolation:** Outbound sandbox requests would never traverse the 14 protected production release handlers; they would target a dedicated, explicitly segregated route (e.g. `POST /workspaces/:workspaceId/sandbox/whatsapp/messages`).
- **Adapter Isolation:** A future `MetaCloudApiSandboxAdapter` would be physically distinct from production provider adapters, targeting Meta Developer Sandbox endpoints only and unable to bind to production WhatsApp Business Account credentials.

### Layer 3: Tenant Capability Authorization — *Proposed (Not Implemented)*
- **Nature:** Proposed tenant-level capability gating. Note that `packages/db/src/schema/tenancy.ts` (`organizations`) currently has **no** `capabilities` column (`organizations` stores `brandConfig` JSONB, `billingMode`, `billingPolicy`, `status`); enabling this layer requires a future Drizzle schema migration (e.g. adding `organizations.capabilities` JSONB or a dedicated `organization_capabilities` table with RLS and audit logging).
- **Execution Order:** Evaluated strictly *after* authentication (JWT/session validation), tenancy binding (`X-Acc-Organization` context verification), global `PILOT_MESSAGING_ENABLED` env gate (default `false`), and RBAC permission checks (`messages.send`).
- **Default:** Fail-closed (`403` refusal for any organization without explicit pilot enablement; never conflated with G-1's `409 MESSAGING_NOT_AVAILABLE`).

### Layer 4: Provider Recipient Allowlist (Hard Outbound Egress Boundary) — *Proposed (Not Implemented)*
- **Nature:** Proposed adapter-level egress firewall enforced locally before making any network call.
- **Constraint:** Destination MSISDNs must match the Meta Developer Sandbox test recipient allowlist (pre-registered and OTP-verified test numbers in the Meta Developer Portal).
- **Enforcement:** Any submission targeting an unlisted or live customer phone number is rejected locally by the adapter:
  - `origin: 'local'`
  - `category: 'INVALID_RECIPIENT'`
  - `retryable: false`
  - Zero external HTTP requests leave the host.

---

## 3. Architectural Alternatives for Sandbox Operation

To operate a sandbox integration without violating the G-1 release lock, three architectural alternatives are documented:

| Alternative | Description | G-1 Status | Safety Assessment | Recommendation |
|---|---|---|---|---|
| **Alternative 1: Dedicated Sandbox Route Subsystem** | Introduce a dedicated endpoint (`/sandbox/whatsapp/messages`) separate from the 14 guarded release handlers. Wired exclusively to `MetaCloudApiSandboxAdapter`. | G-1 remains 100% locked on all 14 production handlers. | High: complete structural separation; G-1 is never modified or weakened. | **Recommended for Future Implementation** |
| **Alternative 2: Isolated Environment Segregation** | Deploy a separate, dedicated developer sandbox host where `RELEASE_MESSAGING_DISABLED=false`, but only `simulator` and `meta_sandbox` are compiled in the adapter catalogue. | G-1 disabled only on isolated sandbox host; QA and Production remain G-1 locked. | High: physical network and container isolation; zero production provider keys exist. | Viable alternative for dedicated staging infrastructure. |
| **Alternative 3: Defer Outbound Network Dispatch to Release 2** | Keep G-1 globally active across all routes and environments in Release 1 (`r1-rc2`). Scoped Week 1 to console UX, dynamic template inputs, and pure Graph API v21.0 payload serializer unit testing. | G-1 remains 100% locked everywhere. | Highest: zero external network calls; zero operational risk. | **Current Baseline for Release 1 (`r1-rc2`)** |

---

## 4. Auditability & Emergency Kill-Switches (Proposed)

### 4.1 Audit Trail
Any future pilot dispatch admission must log an immutable audit event via `AuditWriter`:
- Action: `pilot.message_dispatched`
- Actor: `principal.userId`
- Organization: `principal.orgId`
- Payload: Masked recipient (`+1 •••• 0199` via `maskRecipientAddress`), template name, provider submission ID.

### 4.2 Multi-Tier Emergency Kill-Switch
1. `RELEASE_MESSAGING_DISABLED=true` (*Implemented*): Blanket global lock across all 14 guarded route handlers.
2. `PILOT_MESSAGING_ENABLED=false` (*Proposed*): Global env kill-switch disabling any future sandbox subsystem routes (default `false`).
3. Revoking the tenant capability (*Proposed*): Disable pilot capability via a dedicated platform CLI script under `apps/api/src/cli/` (e.g. extending the existing operator CLI suite; no `accctl` binary currently exists).

---

## 5. Review Dependencies & Mandatory Governance Gates

> [!IMPORTANT]
> **Mandatory Review Dependencies:**
> 1. This ADR is a **Design Specification Only**. No implementation code, interceptor exception, database migration, or worker loop modification may be written or merged under this ADR.
> 2. Implementation requires an **Independent Security Architecture Review**.
> 3. Activation requires **Explicit, Separate CTO Authorization**.
> 4. Tenant `qa-org-a2` (and all other QA/staging tenants) remains with ZERO live messaging authorization until all gates are satisfied.
> 5. The Release 1 G-1 guard remains unconditional, with zero exceptions.
