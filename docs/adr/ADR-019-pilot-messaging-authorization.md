# ADR-019: Pilot Messaging Authorization Architecture & Tenant Capability Gating

**Status:** **PROPOSED (DESIGN ONLY — PENDING INDEPENDENT SECURITY REVIEW & CTO AUTHORIZATION)**  
**Date:** 30 November 2026 (Updated: Pre-Review Remediation)  
**Author:** Gemini (Antigravity)  
**Security Classification:** Highly Sensitive — Outbound Transmission Governance  
**Dependencies:** CTO Direction (30-Nov-2026), Release 1 Freeze (`r1-rc2`), ADR-014, ADR-015  

---

## 1. Context & Problem Statement

In Release 1 (`r1-rc2`), outbound messaging is disabled globally via `RELEASE_MESSAGING_DISABLED=true` (CTO decision G-1). All 13 routes capable of initiating, queuing, or scheduling messages return `409 MESSAGING_NOT_AVAILABLE` before validation, idempotency, or database writes. Background workers (`DispatchWorker`, `CampaignDispatchWorker`, `JourneyRunner`) are pinned off.

To execute the Week 1 milestone (**WhatsApp Customer Experience + Meta Sandbox Integration**) without weakening G-1 globally or exposing production to live sending, ACC requires a controlled, defense-in-depth authorization mechanism for sandbox and pilot tenants.

### The Invariant Conflict / Architectural Tension

A fundamental architectural tension exists between two non-negotiable requirements:
1. **Invariant 1 (Global Release Guard G-1):** `RELEASE_MESSAGING_DISABLED=true` must remain an unconditional, fail-closed barrier across all 13 production release routes. It executes before validation, idempotency, or database writes, answering `409 MESSAGING_NOT_AVAILABLE`. It must NOT be weakened or bypassed.
2. **Invariant 2 (Sandbox/Pilot Testing):** Engineering and product require testing WhatsApp message sending against Meta Developer Sandbox test numbers.

**The Conflict:** If any implementation inserts a conditional check (e.g. `if (isPilotAllowed)`) *inside* the G-1 guard on the 13 production routes, it punctures the G-1 release barrier, violates fail-closed semantics, and introduces the risk of accidental live transmission.

**Resolution Policy:** ACC resolves this tension by **never inserting exceptions into the G-1 guard**. Instead, sandbox messaging is isolated into separate architectural layers and evaluated under explicit architectural alternatives.

---

## 2. Four-Layer Defense-in-Depth Architecture

To satisfy safety, tenant isolation, and outbound control, the architecture explicitly separates four independent layers:

```mermaid
flowchart TD
    subgraph L1["Layer 1: Global Release Lock (G-1)"]
        G1Check{"RELEASE_MESSAGING_DISABLED=true?"}
        G1Refuse["409 MESSAGING_NOT_AVAILABLE (All 13 Release Routes Locked)"]
    end

    subgraph L2["Layer 2: Dedicated Route & Adapter Isolation"]
        SandboxRoute["Dedicated Sandbox Subsystem (/sandbox/whatsapp/send)"]
        AdapterIso["Physical Sandbox Adapter (MetaCloudApiSandboxAdapter)"]
    end

    subgraph L3["Layer 3: Tenant Capability Authorization"]
        AuthCheck["1. Principal JWT Authentication"]
        TenancyCheck["2. Organization Binding & RLS"]
        CapCheck{"3. organizations.capabilities.pilot_messaging_enabled?"}
    end

    subgraph L4["Layer 4: Hard Provider Egress Boundary"]
        EgressCheck{"4. Recipient in Meta Sandbox Allowlist?"}
        RejectLocal["Local Refusal: INVALID_RECIPIENT (No HTTP egress)"]
        MetaSandbox["Meta Cloud API Sandbox (graph.facebook.com)"]
    end

    G1Check -- "True" --> G1Refuse
    SandboxRoute --> AuthCheck
    AuthCheck --> TenancyCheck
    TenancyCheck --> CapCheck
    CapCheck -- "False / Missing" --> G1Refuse
    CapCheck -- "True" --> AdapterIso
    AdapterIso --> EgressCheck
    EgressCheck -- "Not Allowed" --> RejectLocal
    EgressCheck -- "Allowed" --> MetaSandbox
```

### Layer 1: Global Release Lock (`RELEASE_MESSAGING_DISABLED`)
- **Nature:** Platform-wide fail-closed kill-switch.
- **Scope:** Enforced across all 13 standard release routes (`POST /messages`, `/campaigns/:id/dispatch`, `/journeys/:id/enrol`, etc.).
- **Invariant:** When `RELEASE_MESSAGING_DISABLED=true`, 100% of these routes return `409 MESSAGING_NOT_AVAILABLE` before validation, idempotency, or database writes. Zero exceptions, bypasses, or conditional pilot checks exist inside this guard.

### Layer 2: Dedicated Sandbox Route Subsystem & Physical Adapter Isolation
- **Nature:** Complete architectural separation of test endpoints and adapters from production pipelines.
- **Route Isolation:** Outbound sandbox requests never traverse the 13 protected production release routes. They target a dedicated, explicitly segregated route (e.g. `POST /workspaces/:workspaceId/sandbox/whatsapp/messages`).
- **Adapter Isolation:** The `MetaCloudApiSandboxAdapter` is physically distinct from production provider adapters. It targets Meta Developer Sandbox endpoints only, and cannot bind to production WhatsApp Business Account credentials.

### Layer 3: Tenant Capability Authorization (`pilot_messaging_enabled`)
- **Nature:** Tenant-level capability gating stored in `organizations.capabilities` JSONB.
- **Execution Order:** Evaluated strictly *after* authentication (JWT/session validation), tenancy binding (`X-Acc-Organization` context verification), and RBAC permission checks (`messages.send`).
- **Default:** Fail-closed. Only explicitly provisioned organizations (e.g. designated developer sandbox tenants) hold `pilot_messaging_enabled = true`. Standard tenants receive immediate refusal.

### Layer 4: Provider Recipient Allowlist (Hard Outbound Egress Boundary)
- **Nature:** Adapter-level egress firewall enforced locally before making any network call.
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
| **Alternative 1: Dedicated Sandbox Route Subsystem** | Introduce a dedicated endpoint (`/sandbox/whatsapp/messages`) separate from the 13 release routes. Wired exclusively to `MetaCloudApiSandboxAdapter`. | G-1 remains 100% locked on all 13 production routes. | High: complete structural separation; G-1 is never modified or weakened. | **Recommended for Future Implementation** |
| **Alternative 2: Isolated Environment Segregation** | Deploy a separate, dedicated developer sandbox host where `RELEASE_MESSAGING_DISABLED=false`, but only `simulator` and `meta_sandbox` are compiled in the adapter catalogue. | G-1 disabled only on isolated sandbox host; QA and Production remain G-1 locked. | High: physical network and container isolation; zero production provider keys exist. | Viable alternative for dedicated staging infrastructure. |
| **Alternative 3: Defer Outbound Network Dispatch to Release 2** | Keep G-1 globally active across all routes and environments in Release 1 (`r1-rc2`). Scoped Week 1 to console UX, dynamic template inputs, and pure Graph API v21.0 payload serializer unit testing. | G-1 remains 100% locked everywhere. | Highest: zero external network calls; zero operational risk. | **Current Baseline for Release 1 (`r1-rc2`)** |

---

## 4. Auditability & Emergency Kill-Switches

### 4.1 Audit Trail
Every pilot dispatch admission logs an immutable audit event:
- Action: `pilot.message_dispatched`
- Actor: `principal.userId`
- Organization: `principal.orgId`
- Payload: Masked recipient (`+1202***0199`), template name, provider submission ID.

### 4.2 Multi-Tier Emergency Kill-Switch
Any of the following operations terminates outbound messaging immediately:
1. `RELEASE_MESSAGING_DISABLED=true`: Blanket global lock across all standard routes.
2. `PILOT_MESSAGING_ENABLED=false`: Global kill-switch disabling sandbox subsystem routes.
3. Revoking the tenant capability via CLI: `accctl organization update-capability <orgId> --pilot-messaging=false`.

---

## 5. Review Dependencies & Mandatory Governance Gates

> [!IMPORTANT]
> **Mandatory Review Dependencies:**
> 1. This ADR is a **Design Specification Only**. No implementation code, interceptor exception, database migration, or worker loop modification may be written or merged under this ADR.
> 2. Implementation requires an **Independent Security Architecture Review**.
> 3. Activation requires **Explicit, Separate CTO Authorization**.
> 4. Tenant `qa-org-a2` (and all other QA/staging tenants) remains with ZERO live messaging authorization until all gates are satisfied.
> 5. The Release 1 G-1 guard remains unconditional, with zero exceptions.
