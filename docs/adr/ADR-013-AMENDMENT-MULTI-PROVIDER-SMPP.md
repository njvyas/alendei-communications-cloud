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
3. **Dedicated Operational Gate for Connect-Only Probes (clarified by P0-REV-03):**
   - Probes are governed by their own ops-only flag, `SMPP_CONNECTIVITY_PROBE_ENABLED` (default `false`; environment only, never settable from the admin GUI or API). It is **independent of `SMPP_ADAPTER_ENABLED`**: with `SMPP_ADAPTER_ENABLED=false` (the Release 1 posture) the probe can still be enabled, and enabling the probe never enables the adapter, the dispatch worker, or any submit path. With the flag `false` the probe route answers `409` and opens no socket.
   - Probes run only against providers whose `status = 'disabled'` and `deleted_at IS NULL`. An `active` or `draining` provider is refused, so a probe never consumes a bind slot of a live session or is mistaken for runtime health.
   - The probe uses a **separate connector and connection type** that exposes `bind`, `enquire_link` and `unbind` only; it has no `submit_sm` method to call. It does not obtain, create or touch `SmppAdapter` sessions, `SmppLifecycle`, `ProviderSubmissionExecutor`, `CircuitAdmissions`, `SubmissionPermit`, the dispatcher or queue, provider `status`, health or circuit state, or tenant routing assignments. Its only persistent effect is an audit row with a sanitised outcome code.
   - Bind mode is `bind_transmitter` (no receiver role). Any unsolicited `deliver_sm` received during the probe is answered with a temporary-failure status (`ESME_RX_T_APPN`) so the SMSC keeps the message for the real session; it is never parsed into a receipt.
   - A probe success is a diagnostic only: it is not an activation pre-condition that can be satisfied automatically, and it never moves a provider out of `disabled`.

### 2.4 SSRF & Endpoint-Validation Policy for Connectivity Probes and Runtime Connects
Both `SmppConnectivityProbeService` (P3) and runtime `SMPP_LIBRARY_CONNECTOR` (P2) must enforce the same deterministic egress guard, implemented once and shared (corrected and extended by P0-REV-03):
1. **Syntactic Validation (implemented now in `provider-adapters/smpp/profile.ts`):**
   - Reject scheme prefixes (`http://`, `smpp://`), paths, query/fragments, userinfo (`@`), brackets, trailing dots/control chars, and wildcard `*` in `host`; enforce RFC 1123 FQDN or explicit IP literal (only when allowed).
   - **Non-canonical IPv4 literals are refused.** A host whose final label is all digits or a `0x` hex number is treated as an IPv4 literal and must be a canonical dotted quad: exactly four decimal octets `0..255` with no leading zeros. `127.1`, `2130706433`, `0x7f.0.0.1`, `0177.0.0.1`, `127.000.000.001`, `01.2.3.4` are refused, because `getaddrinfo`/`inet_aton` would turn them into addresses that bypass a textual review.
   - **IPv6 literals must parse** (`net.isIPv6`), and **zone identifiers (`%eth0`, `%25`) are refused** both here and in the resolution-time check: a scoped address names a host interface and is never a carrier endpoint.
   - Enforce `port` integer `1..65535` (disallowing privileged/host-local ports unless standard SMSC `2775`/`2776`/unprivileged `>= 1024` policy or explicit ops configuration is chosen).
2. **Resolution, Pinning and DNS Rebinding:**
   - Resolve `host` once per connection attempt via `dns.lookup(host, { all: true, verbatim: true })`. Validate **every** returned address against the denied ranges below; if **any** address is denied the host is refused (`EGRESS_POLICY_REFUSED`), rather than filtering to the "good" ones, so a split answer cannot be used to steer a later attempt.
   - Connect directly to the validated, pinned IP literal (`host: pinnedIp`). The library performs no second lookup, so the name cannot be rebound between check and connect.
   - **Re-resolution on reconnect:** every reconnect, rebind and probe resolves and validates again; a pinned IP is never cached across attempts. A name that later resolves to a denied address is refused at that point, and the session stays down.
   - **No redirects:** SMPP has no redirect or referral mechanism, and the connector follows none. Any future field that names another endpoint (failover host, callback URL, receipt URL) must pass this same guard before use; nothing received from the SMSC is ever used as a connection target.
3. **TLS Identity With a Pinned IP:**
   - TLS connects to the pinned IP but sets `servername: originalHost` (the configured hostname, not the IP), with `rejectUnauthorized: true` and min TLS 1.2. Node uses `servername` both for SNI and for `checkServerIdentity`, so the certificate must carry `originalHost` in its SAN; a certificate valid only for the IP or for another name fails with `ERR_TLS_CERT_ALTNAME_INVALID`. Pinning therefore does not weaken hostname verification (pinned by `provider-adapters/smpp/smpp-transport.spec.ts`, "TLS to a pinned IP keeps hostname verification").
   - `servername` is never set to an IP literal. If `host` is itself an IP literal (ops exemption only), no SNI is sent and the certificate must carry that IP as an IP SAN.
4. **Denied IP Ranges (Fail Closed):** Unconditionally blocked unless explicitly exempted below. The machine-readable list is the source of truth and is pinned by `ssrf-deny-ranges.spec.ts`; the P2 guard must load or mirror it exactly.
   - IPv4-mapped IPv6 (`::ffff:0:0/96`) is **unwrapped** and checked as IPv4. Every other IPv6 prefix that embeds or translates IPv4 (NAT64, 6to4, Teredo, IPv4-compatible, SIIT) is **denied outright**, because the embedded IPv4 address cannot be validated reliably for every translator.

<!-- ssrf-deny-ranges:begin -->
```text
# IPv4
0.0.0.0/8          this network
10.0.0.0/8         private
100.64.0.0/10      CGNAT shared address space
127.0.0.0/8        loopback
169.254.0.0/16     link-local, cloud metadata 169.254.169.254
172.16.0.0/12      private
192.0.0.0/24       IETF protocol assignments
192.0.2.0/24       TEST-NET-1 documentation
192.88.99.0/24     6to4 relay anycast (deprecated)
192.168.0.0/16     private
198.18.0.0/15      benchmarking
198.51.100.0/24    TEST-NET-2 documentation
203.0.113.0/24     TEST-NET-3 documentation
224.0.0.0/4        multicast
240.0.0.0/4        reserved
255.255.255.255/32 limited broadcast
# IPv6
::/128             unspecified
::1/128            loopback
::/96              IPv4-compatible (deprecated)
::ffff:0:0:0/96    SIIT IPv4-translated
64:ff9b::/96       NAT64 well-known prefix
64:ff9b:1::/48     NAT64 local-use prefix
100::/64           discard-only
2001::/32          Teredo
2001:2::/48        benchmarking
2001:db8::/32      documentation
2002::/16          6to4
fc00::/7           unique local
fe80::/10          link-local
fec0::/10          site-local (deprecated)
ff00::/8           multicast
```
<!-- ssrf-deny-ranges:end -->

   - **Operational Exemptions (Ops Env-Only, Never Admin GUI):**
     - `SMPP_ALLOW_PRIVATE_ENDPOINTS=true`: allowed only when `APP_ENV !== 'production'` (for local `FakeSmsc` / QA isolated VPC SMSCs); startup fails if set in `production`. Note: release hosts run `APP_ENV=staging`, so this check is not a host boundary on its own.
     - `SMPP_PERMITTED_PRIVATE_CIDRS`: optional production/staging ops-configured CIDR list solely for dedicated VPN/DirectConnect carrier peering (still blocks loopback `127.0.0.0/8`, `::1`, metadata `169.254.0.0/16`, and every IPv4-embedding IPv6 prefix above **even when set**).
5. **Protocol & Rate Hardening:**
   - Ephemeral probe socket uses `transport: 'tls'` (`rejectUnauthorized: true`, min TLS 1.2) when configured, bounded timeouts (3s DNS+TCP, 3s TLS, 4s bind+unbind, 10s hard total ceiling), strict `try/finally` socket `destroy()`, per-provider mutex + rate limit (e.g. max 5 probes/min per provider), and sanitized error responses (`DNS_FAILED`, `EGRESS_POLICY_REFUSED`, `TCP_CONNECT_FAILED`, `TLS_HANDSHAKE_FAILED`, `SMPP_BIND_FAILED`, `TIMEOUT`) without echoing resolved private IPs or secrets.

---

## 3. Preserved Invariants

- **R-9 E.164 Allowlisting:** Enforced in `ProviderSubmissionExecutor` and `SmppAdapter`; unmodified.
- **No Resend on `TIMEOUT` / `UNKNOWN`:** `SmppSession` & `DispatcherService` preserve `outcome_unknown` terminal handling; unmodified.
- **D-6 Informational SMPP Receipts:** `deliver_sm` feeds bounded redacted `SmppReceiptDiagnosticStore` only and never writes `delivery_status` or billing; unmodified.
