# ADR-013 Amendment: Multi-Provider Dynamic SMPP Profiles, Pre-Release Diagnostics & Probe Security

- **Status:** **PROPOSED DRAFT (P0 DELIVERABLE — AWAITING INDEPENDENT REVIEW & CTO APPROVAL BEFORE P1)**
- **Date:** 03 December 2026
- **Amends:** ADR-013 (`D-2`, `PD-2`, `F-1`, `F-9`, `§3a`), `PROVIDER_ADAPTER.md` (`§2`, `§4`, `§6h`), and Release 1 `G-1` Admin Setup Interaction (`docs/RELEASE.md`)
- **Baseline:** `c0f47b48eaaba855516a0789103ebb2f19772f31`

---

## 1. Context

`SmppAdapter` (`apps/api/src/provider-adapters/smpp/smpp.adapter.ts`) and `SmppSession` (`session.ts`) already isolate sessions, rate buckets, send windows, and throttling state per `providerId`. However, `SmppRuntimeModule` (`apps/api/src/provider-runtime/smpp-runtime.module.ts`) binds SMPP configuration statically at process boot from a host-local JSON file (`SMPP_PROFILE_FILE`, capped at `SMPP_RUNTIME_CONFIG_MAX_PROVIDERS = 10`), and `ProvidersController` / Admin UI cannot create, edit, probe, or remove `smpp` provider profiles dynamically.

This amendment defines the database-backed multi-provider SMPP control plane, dynamic session lifecycle, arbitrary-scale profile model, pre-launch diagnostic rules under `RELEASE_MESSAGING_DISABLED=true`, and SSRF protections for connectivity tests.

---

## 2. Decisions Amending ADR-013

### 2.1 Dynamic Database-Backed SMPP Profiles (`Amends ADR-013 D-2 / PD-2 / F-1`)
1. Non-secret SMS/SMPP transport and protocol settings move from `SMPP_PROFILE_FILE` to a new platform-scoped table **`provider_smpp_profiles`** referencing `providers(id)` (`adapter_key = 'smpp'`, SMS channel only).
2. `SMPP_PROFILE_FILE` remains supported only as an optional bootstrap/override mode during pilot migration; once P2 ships, `SMPP_PROFILE_FILE` is deprecated in favour of PostgreSQL as authoritative source of truth.
3. All profile mutations bump `provider_configuration_revision` (migration `0024` trigger + `pg_notify`), causing active dispatch worker instances to reconcile `SmppSession` instances dynamically without restarts.
4. No vendor-specific branches or hard-coded hostnames, ports, sender IDs, or credentials are permitted (`ADR-013 F-9`, `B-1`); every SMSC difference remains profile data validated by `validateSmppProfile()`.
5. **`credential-absence.architecture.spec.ts` Impact (Deferred to P1/P2):** Guard updates allowing the new secrets repository and `provider_smpp_profiles` / `provider_credentials` migrations must be explicitly reviewed and pinned in P1/P2; **no guard rules are relaxed in P0**.

### 2.2 Removal of Arbitrary 10-Provider Product Cap (`Amends runtime-config.ts R-2`)
1. The fixed product ceiling `SMPP_RUNTIME_CONFIG_MAX_PROVIDERS = 10` is **removed** from the target database-backed design. Platform administrators may register as many `smpp` provider profiles as operationally required (active, draining, disabled, or soft-deleted).
2. Resource stability on worker nodes is governed by **operational infrastructure bounds**, not an arbitrary product catalogue cap:
   - Active SMPP TCP/TLS sessions open **only** for providers in `status IN ('active', 'draining')` (and only on instances with `DISPATCH_WORKER_ENABLED=true` and `SMPP_ADAPTER_ENABLED=true`). `disabled` and soft-deleted providers maintain zero open sockets.
   - Configurable worker safety ceiling `SMPP_MAX_ACTIVE_SESSIONS_PER_WORKER` (default e.g. `100`, tunable per container FD/memory budget; `enable` fails cleanly if exceeding worker capacity alert threshold, or shard workers in future horizontal scaling).
   - Process-wide TLV tag conflict check in `registerSmppVendorTlvs` validates tag compatibility across all active/non-deleted SMPP profiles on `PUT /providers/:id/smpp-profile`.
3. Soft deletion (`providers.deleted_at`) allows decommissioning unreferenced or historical providers cleanly (`status = 'disabled'`, active assignments disabled, credential revoked, `providers_channel_name_key` scoped `WHERE deleted_at IS NULL`) without breaking foreign-key integrity on `message_attempts`, `provider_health`, or `usage_ledger`.

### 2.3 Configuration & Connect-Only Testing Under `RELEASE_MESSAGING_DISABLED=true` (`Clarifies Release 1 G-1`)
To allow platform administrators to onboard, edit, credential-seal, and connectivity-test SMS providers prior to commercial messaging activation **without creating any outbound SMS capability**:
1. **Must Remain Guarded (`@ReleaseMessagingGuarded()` -> `409 MESSAGING_NOT_AVAILABLE`):**
   - `POST /providers/:id/enable` (no provider may transition to `active`)
   - `POST /providers/:id/test-send`
   - `POST /organizations/:orgId/providers` (tenant routing assignment)
   - `POST /messages`, campaign dispatch, journey send/runner, and `DISPATCH_WORKER_ENABLED=true` / `SMPP_ADAPTER_ENABLED=true` runtime startup interlocks.
2. **Permitted Pre-Launch Setup & Diagnostic Operations (Pending CTO Approval & P3 `release-messaging.spec.ts` Update):**
   - Creating a provider strictly in `status = 'disabled'` (`POST /providers` — currently `@ReleaseMessagingGuarded()`; unguarding requires an invariant proving `create()` hard-codes `status = 'disabled'` and cannot accept/set `'active'` or `'draining'`).
   - Reading/editing disabled provider metadata and SMPP profiles (`GET /providers/:id/smpp-profile`, `PUT /providers/:id/smpp-profile`, `PATCH /providers/:id`).
   - Sealing/rotating credentials (`PUT /providers/:id/smpp-credential`).
   - Running **connect-only** connectivity diagnostics (`POST /providers/:id/smpp-connectivity-test`), which executes DNS → TCP → TLS → SMPP `bind` → optional `enquire_link` → `unbind` strictly without `submit_sm`, circuit admissions, or queue persistence.
   - Disabling or soft-deleting (`POST /providers/:id/disable`, `DELETE /providers/:id`).

### 2.4 SSRF & Endpoint-Validation Policy for Connectivity Probes and Runtime Connects
Both `SmppConnectivityProbeService` (P3) and runtime `SMPP_LIBRARY_CONNECTOR` (P2) must enforce deterministic egress controls:
1. **Syntactic Validation:**
   - Reject scheme prefixes (`http://`, `smpp://`), paths, query/fragments, userinfo (`@`), trailing dots/control chars, and wildcard `*` in `host`; enforce RFC 1123 FQDN or explicit IP literal (only when allowed).
   - Enforce `port` integer `1..65535` (disallowing privileged/host-local ports unless standard SMSC `2775`/`2776`/unprivileged `>= 1024` policy or explicit ops configuration is chosen).
2. **DNS Rebinding Prevention (Single-Pin Lookup):**
   - Resolve `host` once via `dns.lookup(..., { all: true })`, validate **every** returned IPv4/IPv6 address against the SSRF IP policy below, and connect directly to the validated pinned IP literal (`servername: originalHost` preserved for TLS SNI and X.509 SAN validation) so a second lookup cannot rebind to a loopback/metadata IP.
3. **Denied IP Ranges (Fail Closed):**
   - Unconditionally block unless explicitly exempted below: `0.0.0.0/8`, `127.0.0.0/8`, `::1/128`, `169.254.0.0/16` (cloud metadata `169.254.169.254`), `fe80::/10` (link-local), `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (CGNAT), `fc00::/7` (ULA), `::/128`, IPv4-mapped IPv6 (`::ffff:0:0/96` unwrapped and checked identically), and multicast (`224.0.0.0/4`, `ff00::/8`).
   - **Operational Exemptions (Ops Env-Only, Never Admin GUI):**
     - `SMPP_ALLOW_PRIVATE_ENDPOINTS=true`: allowed only when `APP_ENV !== 'production'` (for local `FakeSmsc` / QA isolated VPC SMSCs); startup fails if set in `production`.
     - `SMPP_PERMITTED_PRIVATE_CIDRS`: optional production/staging ops-configured CIDR list solely for dedicated VPN/DirectConnect carrier peering (still blocks loopback `127.0.0.0/8`, `::1`, and metadata `169.254.0.0/16` **even when set**).
4. **Protocol & Rate Hardening:**
   - Ephemeral probe socket uses `transport: 'tls'` (`rejectUnauthorized: true`, min TLS 1.2) when configured, bounded timeouts (3s DNS+TCP, 3s TLS, 4s bind+unbind, 10s hard total ceiling), strict `try/finally` socket `destroy()`, per-provider mutex + rate limit (e.g. max 5 probes/min per provider), and sanitized error responses (`DNS_FAILED`, `EGRESS_POLICY_REFUSED`, `TCP_CONNECT_FAILED`, `TLS_HANDSHAKE_FAILED`, `SMPP_BIND_FAILED`, `TIMEOUT`) without echoing resolved private IPs or secrets.

---

## 3. Preserved Invariants

- **R-9 E.164 Allowlisting:** Enforced in `ProviderSubmissionExecutor` and `SmppAdapter`; unmodified.
- **No Resend on `TIMEOUT` / `UNKNOWN`:** `SmppSession` & `DispatcherService` preserve `outcome_unknown` terminal handling; unmodified.
- **D-6 Informational SMPP Receipts:** `deliver_sm` feeds bounded redacted `SmppReceiptDiagnosticStore` only and never writes `delivery_status` or billing; unmodified.
