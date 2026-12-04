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
   - Database `CHECK` enforces strict `accpc2` grammar (`^accpc2\.[a-z0-9][a-z0-9_-]{0,31}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{344}\.[A-Za-z0-9_-]{22}$`; in migration 0071 the `{344}` is written `{172}[A-Za-z0-9_-]{172}`, an equivalent form, because PostgreSQL caps a regex repetition count at 255) — fixed 344-character ciphertext hides secret length (1..256 bytes); plaintext and legacy `accpc1.*` envelopes are rejected at schema, service, and seal layers.
   - At most one `active` row per `provider_id` (`UNIQUE (provider_id) WHERE status = 'active'`).
2. **AAD Cryptographic Binding (`Prevents Swap/Rollback`), corrected by P0-REV-01:**
   - A database-persisted SMPP credential is sealed for the credential reference
     ```text
     pg:provider/<providerId>/v<version>
     ```
     where `<providerId>` is the provider's lower-case UUID and `<version>` the decimal `provider_credentials.version` (no leading zeros). The AES-256-GCM AAD is exactly what `sealProviderCredential` / `unsealProviderCredential` build for that reference (`apps/api/src/secrets/provider-credential-seal.ts`, `aad()`), UTF-8 encoded, with `\n` a single LF byte:
     ```text
     accpc2\n<kid>\npg:provider/<providerId>/v<version>
     ```
   - **Why not `pg:provider:<providerId>:v<version>`** (the earlier draft): every reference must match `PROVIDER_CREDENTIAL_REFERENCE` = `^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9_./-]{1,200}$`, whose locator alphabet has no `:`. The earlier form is refused by both seal and unseal (`reference_invalid`); the `/`-separated form is accepted. Both facts are pinned by `provider-credential-seal.spec.ts` (P0-REV-01), which also opens an envelope with an independently built decipher using the AAD string above, proving this document and the implementation agree.
   - `pg` is an AAD namespace, **not a `SecretsPort` backend**: a database envelope is read by the P1 repository and opened with `unsealProviderCredential` directly; it is never passed to `SecretsPort.resolve` or `resolveProviderCredential`, whose backend check would refuse it.
   - Unsealing requires an exact `(kid, providerId, version)` match, so an envelope copied to another provider's row, or a retired version replayed into the active slot, fails authentication (`unseal_failed`).
3. **Key Custody on Plane B (`Mandatory Separation`):**
   - KEKs never enter PostgreSQL, `release.env`, `app.module` configs, or API responses.
   - **Production Requirement:** KEK material MUST be served by an implemented managed `SecretsPort` (`aws` KMS / `vault` Transit / `gcp` / `azure` adapter). `SECRETS_BACKEND=env` and `PROVIDER_CREDENTIAL_KEK_FILE` remain rejected when `APP_ENV=production`.
   - **Non-Production / Isolated Host Pilot:** `EnvFileSecretsAdapter` reads the KEK file through a single descriptor (corrected by P0-REV-04; replaces the P0 `lstatSync` then `readFileSync(path)` sequence, which could be raced): `openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`; `fstatSync(fd)` on the opened descriptor must show a regular file, exactly one hard link, `(mode & 0o077) === 0` (`mode 600` or stricter) and at most 64 KiB; the bytes are read with `readSync(fd)` from that descriptor only, and the buffer is zeroed after parsing. The parser fails closed: any line that is not blank, a `#` comment or `NAME=value` (with optional matching quotes) refuses the whole file, as does a repeated name; error messages name the line number, never its content. Platform limits are recorded in `docs/PROVIDER_CREDENTIAL_SEALING.md` §3. Plus `RLIMIT_CORE=0` / inspector disabled.

### 2.2 Database Principal Isolation (`M2-AR-1`)
- **`acc_app`:** Permitted to insert/rotate/revoke `provider_credentials` rows exclusively inside `SecretsModule` / authorized platform service calls (`app_has_platform_scope()`), returning **only non-secret masked status** (`{ configured, version, kekId, updatedAt }`) to controllers and UI (`CR-3`, `CR-7`).
- **`acc_dispatch`, corrected by P0-REV-02.** Two separate paths, which must not be merged:
  1. **Worker credential lookup (session start-up, rebind and reconciliation only).**
     - `acc_dispatch` has **no table privilege** on `provider_credentials`.
     - It reads an envelope only through one function, `app_smpp_bind_credential(p_provider_id uuid) RETURNS TABLE (version int, kek_id text, envelope text)`:
       - `SECURITY DEFINER`, owned by a dedicated `NOLOGIN` owner role that holds `SELECT` on `provider_credentials` and `providers` only;
       - `SET search_path = pg_catalog, pg_temp` (no caller-controlled resolution; corrected in P1 from the draft's `pg_catalog, public`, see §2.5), with every object schema-qualified;
       - `REVOKE ALL ON FUNCTION … FROM PUBLIC`; `GRANT EXECUTE … TO acc_dispatch` only. `acc_app` and every other role is refused.
     - It returns at most one row, and only when all of the following hold. Otherwise it returns no row, without saying which condition failed:
       - `providers.adapter_key = 'smpp'`;
       - `providers.status IN ('active', 'draining')`;
       - `providers.deleted_at IS NULL`;
       - the credential row has `status = 'active'`.
     - Disabled, soft-deleted, non-SMPP and revoked providers are therefore unreadable to the worker.
     - It is called only by the session registry (P2), when a session starts, rebinds after a refused bind or a credential-rotation notice, or during the 30-second reconciliation. It is never called per message.
     - The envelope is opened in process with the Plane B KEK. The returned row carries no plaintext; the function and its callers never log the envelope.
  2. **Per-message claim fencing (unchanged, ADR-014).**
     - Submitting a message is authorised only by the dispatch claim (claim token and epoch fencing) and the circuit admission (ADR-015 R-13), on the message path.
     - **Separation:** holding or reading a bind credential grants no submission authority, and a valid claim grants no credential access.
       - The claim functions do not touch `provider_credentials`, and `app_smpp_bind_credential` takes no claim or message argument and changes no message state.
       - A compromised claim therefore cannot extract a credential, and a credential read cannot settle, claim or send a message.
     - The ADR-014 threat-model re-review covers this function before P2 ships.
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

### 2.5 P1 Implementation Record (migration `0071_smpp_p1_provider_credential_storage.sql`, 04 December 2026)

Implemented on `feat/smpp-p1-credential-storage` from baseline `44ed9a2f2f1603917408e907b29533f334eefaa8`. Not merged, not deployed. No route, worker, session or provider uses the store; dispatch and outbound messaging are unchanged.

1. **Schema.**
   - `providers.deleted_at` (soft deletion): write-once (`providers_deleted_write_once`), a deleted provider must be `disabled` (`providers_deleted_is_disabled`), only a `providers.manage` holder (or the owner session) may set it (the trigger refuses a `providers.test_send`-only writer, which passes the observation UPDATE policy), and the `(channel_id, name)` uniqueness now applies to live providers only.
   - Soft deletion, or a change of `adapter_key` away from `smpp`, revokes the provider's active credential in the same statement (`trg_providers_revoke_credentials`, DBSEC-7). Retired rows keep their status and retirement time.
   - `provider_smpp_profiles`: one non-secret JSON profile per provider (≤ 16 KiB). A `CHECK` refuses top-level keys `password`, `passwd`, `secret`, `bindPassword`, `credentialRef`, `credential`. The revision must advance by exactly 1.
   - `provider_credentials`: as §2.1. In addition:
     - the envelope's `kid` must equal `kek_id`;
     - `status IN ('active', 'retired', 'revoked')`, with `retired_at` set exactly when not active;
     - a row is created `active`, with a version above every earlier version of the provider;
     - only `status` and `retired_at` may change, forward only (`active → retired → revoked`, `active → revoked`).
   - A credential or profile row attaches only to a non-deleted `smpp` provider (`provider_smpp_child_live_smpp`). Any write to either table bumps `provider_configuration_revision`.
2. **Grants (least privilege).**
   - `acc_app`, on `provider_credentials`:
     - SELECT on every column except `envelope`, so `acc_app` can write an envelope but never read one back, even with `RETURNING`;
     - INSERT on `(provider_id, version, kek_id, envelope, created_by_user_id)`;
     - UPDATE on `(status, retired_at)`;
     - no DELETE.
   - `acc_app`, on `provider_smpp_profiles`: SELECT, INSERT and UPDATE.
   - RLS for `acc_app`:
     - reads require `app_has_platform_scope()`;
     - credential writes require `providers.credentials.manage`;
     - profile writes require `providers.manage`.
   - `acc_dispatch`, `acc_auth`, `acc_relay`, `acc_delivery`, `acc_campaign`, `acc_journey` and `PUBLIC` hold no privilege on either table. Access for `acc_dispatch` to `provider_smpp_profiles` is deferred to P2.
3. **Lookup function and owner.**
   - The owner of `app_smpp_bind_credential(uuid)` is `acc_smpp_credential_owner`. The role has these attributes: `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, and no membership. It holds:
     - USAGE on schema `public`;
     - column SELECT on `providers (id, adapter_key, status, deleted_at)`;
     - column SELECT on `provider_credentials (provider_id, version, kek_id, envelope, status)`.
   - Its own RLS policies admit only live smpp providers and `active` credential rows. The credential policy checks the provider itself, through `EXISTS` on `public.providers`, so it holds even for a query without the join (DBSEC-1). The function's `WHERE` clause is therefore not the only barrier.
   - The function is `LANGUAGE sql STABLE STRICT SECURITY DEFINER`, with `SET search_path = pg_catalog, pg_temp`. Every relation and type is schema-qualified, and the function has `LIMIT 1`. EXECUTE is held by `acc_dispatch` only.
   - **Deviation from §2.2 draft text:** the draft listed `public` in the search_path. It is replaced with `pg_temp`, placed last, so that no unqualified name can resolve to an object a caller creates. Integration tests plant same-named `pg_temp` tables to check this.
   - The role is kept out of `DB_ROLES`, because it is not an application principal.
   - `db:roles:reconcile` enforces its attributes (`reconcileDefinerOwnerRoles`) and refuses if the role is missing or a member of any role.
4. **Permission.** `providers.credentials.manage` is seeded `platform_catalogue`, platform scope only, and granted to `alendei_super_admin` only. It is inert in P1 (`INERT_PERMISSION_KEYS`): no route checks it, so the API permission surface and OpenAPI are unchanged.
5. **Code.**
   - `apps/api/src/secrets/provider-credential.ts` adds:
     - `storedProviderCredentialReference` (lower-case UUID, version 1..2³¹−1);
     - `sealStoredProviderCredential` (value `^[\x20-\x7e]{1,8}$`, current KEK only);
     - `openStoredProviderCredential` (current and previous KEK; the reference is rebuilt from the provider asked for and the row's version).
   - `apps/api/src/secrets/provider-credential-store.ts` (`ProviderCredentialStore`) is the only code naming `provider_credentials`. It returns masked status only, and maps every database failure to a fixed `version_conflict` or `write_refused` without passing the driver error on. It is not registered with Nest.
   - `packages/contracts/src/provider-smpp.ts` holds DTO shapes only.
6. **Guards.** `credential-absence.architecture.spec.ts` admits exactly the files above. It pins the migration's table set, columns, `CHECK`s, grants and revokes, the function's `SECURITY DEFINER` and search_path, and the single `GRANT EXECUTE`. No guard rule was relaxed elsewhere.
7. **Operational notes.**
   - The migration creates a cluster-wide role, resets its attributes if it already existed, and transfers function ownership.
     - **The migration and `db:roles:reconcile` must run as a superuser (DBSEC-3).** On PostgreSQL 16 and later, a non-superuser with `CREATEROLE` that creates a role receives an `ADMIN` membership in it, and `ALTER FUNCTION … OWNER TO` needs membership in the new owner. Either membership makes `reconcileDefinerOwnerRoles` refuse, by design (fail closed). On a managed service without a superuser runner, this must be resolved before P2 is deployed.
     - `db:roles:reconcile` must run after `db:migrate` has applied 0071. Before that, it refuses because the role is missing.
   - `ProviderCredentialStore.rotate` runs under a savepoint (`acc_provider_credential_rotate`). A failed insert rolls back the retire, so a provider is never left without its active version by a failed rotation. A caller outside a transaction block is refused, because the savepoint cannot be taken there (DBSEC-2).
   - KEK re-wrap is a new credential version (rows are immutable apart from status). The `provider-credentials:rewrap-kek` job (§2.4.2) is not implemented in P1.

8. **Independent review, round 1 (Antigravity, Gemini 4 Hydrogen (High), 04 December 2026): APPROVE WITH CONDITIONS.** No Critical or High findings. Evidence is in `~/acc-evidence/2026-12-04-smpp-p1/antigravity-review/round-1/`. Dispositions:

   | ID | Severity | Disposition |
   |---|---|---|
   | DBSEC-1 | Medium | Fixed: the owner's credential policy checks a live smpp provider itself. Tested by behaviour, as the owner, without the join. |
   | DBSEC-2 | Medium | Fixed: `rotate` runs under a savepoint and refuses a caller outside a transaction. A test shows the earlier version survives a failed insert (forced by an actor id that names no user). A concurrent-rotation test checks one winner, `version_conflict` for the other, and one active row. |
   | DBSEC-3 | Medium | Partly fixed: the migration resets the role's attributes when the role already exists. The superuser runner requirement is documented above. The managed-PostgreSQL execution model stays open as a pre-P2 deployment condition. |
   | DBSEC-4 | Low | Fixed: `REVOKE ALL ON provider_smpp_profiles FROM PUBLIC`. Tested: no grantee other than `acc_app`, and no `PUBLIC` ACL on either table. |
   | DBSEC-5 | Low | Fixed: `retired_at` is immutable once set, including across `retired → revoked`. A profile must start at revision 1. **Accepted residual:** there is no parent-row lock on credential insert. The version-uniqueness and one-active indexes, and the row lock taken by the retire, decide concurrent writers; the concurrency test covers this. |
   | DBSEC-6 | Low | Fixed: every store method checks the provider id (a lower-case UUID) before any SQL. The bind value is checked before any SQL. `openStoredProviderCredential` refuses a row whose `kekId` is not the envelope's `kid`. |
   | DBSEC-7 | Info | Fixed in P1 (no longer deferred to P3): the `AFTER UPDATE` trigger `trg_providers_revoke_credentials` revokes the active credential in the same statement when a provider is soft-deleted or leaves the `smpp` adapter. It is `SECURITY DEFINER`, so revocation does not depend on the writer holding `providers.credentials.manage`. Tests cover a rollback that keeps the credential, a deleter with `providers.manage` only, and the adapter change; disabling or renaming alone revokes nothing. Additional fix found during this work: soft deletion now requires `providers.manage`. Before this, a `providers.test_send` holder could set `deleted_at`, because it passes the 0022 observation UPDATE policy and the 0022/0036 state guard did not cover `deleted_at`. Combined with this trigger, that would have let the holder revoke the credential. (`acc_dispatch` has no UPDATE on `deleted_at`. Holders of platform scope only match no UPDATE policy.) |
   | DBSEC-8 | Medium | Fixed: added negative tests (DB and API integration, and unit). Several cases it listed were already covered: no `DELETE`, no envelope `UPDATE`, `acc_dispatch` without privilege, and the four `reconcileDefinerOwnerRoles` unit tests in `role-reconcile.spec.ts`, which were outside the review package. |

---

## 3. Items Explicitly Deferred Beyond P0

- Database migrations `0071+` (`P1`) — **delivered in P1 as migration 0071, see §2.5.**
- Implementing managed KMS/Vault `SecretsPort` adapters (`P2` production blocker).
- Updating `credential-absence.architecture.spec.ts` allowlists (`P1/P2`, reviewed alongside implementation PRs).
