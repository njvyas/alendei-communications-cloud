# Multi-Provider Dynamic SMPP Architecture & Implementation Plan

- **Status:** P0 Architecture Specification (`c0f47b4` baseline + P0 readiness updates)
- **Date:** 03 December 2026
- **Companion ADRs:**
  - `docs/adr/ADR-013-AMENDMENT-MULTI-PROVIDER-SMPP.md`
  - `docs/adr/ADR-017-AMENDMENT-PROVIDER-CREDENTIAL-CUSTODY.md`

---

## 1. System Architecture

```mermaid
flowchart TB
  subgraph UI["Admin Console (apps/web)"]
    PList["/providers Registry & Wizard"]
    PDetail["/providers/[id] SMPP Profile, Masked Creds, Rotate, Connect Test"]
  end

  subgraph API["Control Plane (ProvidersController + SecretsModule)"]
    PM["providers.manage Routes (Profile CRUD, Enable/Disable/Drain, Connect Probe)"]
    PC["providers.credentials.manage Route (Write-Only Seal, Rotate, Revoke)"]
    Probe["SmppConnectivityProbeService (DNS->TCP->TLS->Bind->Unbind, SSRF Guard)"]
  end

  subgraph PlaneA["Plane A: PostgreSQL (RLS: app_has_platform_scope)"]
    DB_Prov["providers (+ deleted_at)"]
    DB_Prof["provider_smpp_profiles"]
    DB_Cred["provider_credentials (accpc2 envelopes + provider/version AAD)"]
    DB_Rev["provider_configuration_revision + pg_notify"]
  end

  subgraph PlaneB["Plane B: KEK Custody (SecretsPort)"]
    KMS["Managed KMS / Vault (Production) or Mode-600 Non-Symlink EnvFileSecretsAdapter (Pilot)"]
  end

  subgraph Workers["Dispatch Workers (DISPATCH_WORKER_ENABLED=true & SMPP_ADAPTER_ENABLED=true)"]
    Disp["DispatcherService (Priority Route -> Circuit Admit -> R-9 Allowlist -> No-Resend Outcome Unknown)"]
    Reg["Dynamic SmppSessionRegistry (Reconciled via pg_notify + 30s Sync)"]
    Sess["Per-Provider SmppSession Pool (Independent Window, TPS Bucket, Reconnect, D-6 Diagnostics)"]
  end

  UI --> PM & PC
  PM --> Probe & DB_Prov & DB_Prof
  PC --> PlaneB & DB_Cred
  DB_Prof & DB_Cred --> DB_Rev
  DB_Rev -. "LISTEN / 30s poll" .-> Reg
  Reg --> DB_Prof & DB_Cred & PlaneB
  Disp --> Reg --> Sess
```

---

## 2. Architecture Invariants Resolved in P0

1. **Conformance-Kit Compatibility (`SMPP-INT-01`):**
   - Integrated [`conformance-kit.spec.ts`](../apps/api/src/provider-adapters/conformance/conformance-kit.spec.ts) & [`simulator.conformance.spec.ts`](../apps/api/src/provider-adapters/conformance/simulator.conformance.spec.ts).
   - `conformance-kit.spec.ts` `rig()` supplies companion `ConformanceCompanionAdapter` stubs for remaining `PROVIDER_ADAPTER_KEYS` and passes `permittedRealRecipients: [RECIPIENT]`, keeping `ProviderAdapterRegistry` strict.
   - `scope-creep.architecture.spec.ts` pins `provider-adapters/` subdirectories to `['conformance', 'http-receipt', 'smpp']` and walks `provider-adapters/conformance/` recursively: only flat `*.spec.ts` regular files are permitted; any other file, subdirectory or symlink at any depth fails the guard (P0-REV-05).
2. **KEK File Custody Hardening (`SMPP-INT-03`):**
   - `EnvFileSecretsAdapter` (`apps/api/src/secrets/env-secrets.adapter.ts`) opens the KEK file once with `O_NOFOLLOW | O_NONBLOCK`, validates the opened descriptor with `fstatSync` (regular file, one hard link, no POSIX group/world permission bits, at most 64 KiB), reads only from that descriptor, and refuses malformed lines and duplicate names (P0-REV-04; ADR-017 §2.1.3).
3. **Unbounded Provider Catalogue:**
   - Removed the 10-provider product cap in target multi-provider architecture; worker safety scales via `SMPP_MAX_ACTIVE_SESSIONS_PER_WORKER` and connecting only `status IN ('active', 'draining')` providers.
4. **Pre-Release Admin Isolation (`RELEASE_MESSAGING_DISABLED=true`):**
   - Admin pre-configuration and `POST /providers/:id/smpp-connectivity-test` never queue messages, create `CircuitAdmission`, mint `SubmissionPermit`, send `submit_sm`, or start `DispatchWorker`. `POST /providers/:id/enable`, `POST /providers/:id/test-send`, org assignments, and messaging endpoints remain hard-locked (`409 MESSAGING_NOT_AVAILABLE`).

---

## 3. Revised Implementation Plan (P0–P5)

| Phase | Scope & Deliverables | Dependencies | Est. | Status |
|---|---|---|---|---|
| **P0** | ADR-013 & ADR-017 amendments, Multi-Provider Spec, `SMPP-INT-01` conformance sync, `SMPP-INT-03` KEK-file hardening (descriptor-based since P0-REV-04) | CTO P0 authorization | 1.5 d | **Complete (awaiting review/approval)** |
| **P1** | PostgreSQL migration (`provider_smpp_profiles`, `provider_credentials`, `providers.deleted_at`, RLS, triggers, `db:roles:reconcile`), DTO/schema contracts (`@acc/contracts`), initial `credential-absence` pin update | CTO approval of ADR-013 & ADR-017 drafts | 2.5 d | **Implemented 04-Dec-2026 as migration 0071 on `feat/smpp-p1-credential-storage` (not merged; awaiting independent review). Also delivered from the P2 row: the database envelope store (`ProviderCredentialStore`, unregistered) and the provider/version AAD binding. See ADR-017 amendment §2.5.** |
| **P2** | ~~Secrets DB envelope store + provider/version AAD binding~~ (delivered in P1), managed KMS/Vault `SecretsPort` adapter, dynamic `SmppSessionRegistry` (`pg_notify` + 30s reconcile + drain + `SMPP_MAX_ACTIVE_SESSIONS_PER_WORKER`), DNS-pinned SSRF guard in transport | P1 | 4 d | Pending |
| **P3** | Backend CRUD/rotation/soft-delete APIs, `providers.credentials.manage` RBAC + `M2-AR-3` dual-control enforcement, `SmppConnectivityProbeService`, audit actions, `release-messaging` G-1 guard review (if unguarding disabled `POST /providers`), SMPP `conformance` consumer via `FakeSmsc` | P1, P2 | 3.5 d | Pending |
| **P4** | Admin Console UI (`/providers`, `/providers/[id]` SMPP profile wizard/editor, write-only bind password rotation, step-by-step Connect Test panel, decommission dialogs) + `@acc/web` unit & Playwright E2E tests | P3 | 3.5 d | Pending |
| **P5** | End-to-end multi-SMSC soak/failover tests, security audit (`with-db-clone.mjs`, `credential-absence`, `circuit-admission`, SSRF negative suite), runbook & rollout verification | P2–P4 | 2 d | Pending |

**Remaining Engineering Effort (P1–P5):** ~15.5 engineering days after P0 sign-off.

---

## 4. Revised Acceptance Criteria (Required for Release Sign-off)

1. **Dynamic Multi-Provider Concurrency:** Provision 12+ SMPP profiles (> previous 10 limit) via Admin API/UI without host config files or restarts; enable a subset and verify only `active`/`draining` providers hold open SMSC binds while `disabled`/`deleted` providers close sockets cleanly within 5s.
2. **SSRF & DNS Rebinding Resistance:** `POST /providers/:id/smpp-connectivity-test` refuses `127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `::1`, `fc00::/7`, every range in the ADR-013 §2.4 machine-readable deny list (including NAT64/6to4/Teredo/IPv4-compatible IPv6, `198.18.0.0/15` benchmarking and documentation ranges), zone-scoped IPv6, non-canonical IPv4 literals (`127.1`, `2130706433`, `0x7f.0.0.1`), any host with at least one denied resolved address, and DNS-rebinding double-lookup attacks (re-resolved and re-validated on every reconnect) unless explicit non-production override applies; TLS to the pinned IP verifies the original hostname; zero `submit_sm` PDUs emitted during any probe.
3. **Credential Custody & Two-Person Control:** Plaintext password never returned by `GET`, never present in DB/logs/audit; `accpc2` envelope fails unseal if transplanted across `providerId` or `version`; dual-control rejects enablement by same principal who uploaded credential when active.
4. **Release-Lock Safety (`RELEASE_MESSAGING_DISABLED=true`):** Attempted `enable`, `test-send`, org assignment, or message send returns `409 MESSAGING_NOT_AVAILABLE` cleanly; connect-only probe runs only under the dedicated ops flag `SMPP_CONNECTIVITY_PROBE_ENABLED` (independent of `SMPP_ADAPTER_ENABLED`), only against `disabled` providers, through a connector with no `submit_sm`, and cannot trigger outbound dispatch, provider activation, routing assignment, or mutate provider health/circuit (ADR-013 §2.3 item 3).
5. **Failure, Routing & Recovery:** Multi-provider failover switches `PROVIDER_ERROR`/`RATE_LIMITED` from Priority 1 to Priority 2 per `organization_provider_assignments`; `TIMEOUT`/`UNKNOWN` settles terminal `outcome_unknown` with zero retries; `deliver_sm` logs redacted `informational_only` correlation only.
6. **Conformance & Guards:** All workspace `test:unit`, `simulator.conformance.spec.ts`, new `smpp.conformance.spec.ts`, architecture specs, `test:security`, `test:integration`, `format:check`, `lint`, `typecheck`, `openapi:check`, and `npm run audit` pass with zero skipped security assertions.
