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
- **`acc_dispatch`, corrected by P0-REV-02, and again by threat-model finding F-3 (migration `0072`, §2.6.3).** Since 0072, path 1 below belongs to the separate session-registry principal `acc_smpp_session`, and `acc_dispatch` holds no EXECUTE on the lookup. Read "`acc_dispatch`" in path 1 as "`acc_smpp_session`". Two separate paths, which must not be merged:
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

### 2.6 Threat-Model Remediation Record (migration `0072_smpp_p1_threat_model_remediation.sql`, 05 December 2026)

Remediates findings F-1 to F-6 of the ADR-014 / SMPP P1 threat-model review, from base `30c485f`. Migration 0071 is unchanged: every correction is a forward change in 0072. Nothing is enabled. No provider becomes active, no session starts, no route is added, and no principal receives `LOGIN`.

#### 2.6.1 F-1: configuration revision and notification for credential-only custodians
- **Defect.** 0024's `fn_provider_configuration_changed()` is `SECURITY INVOKER`. Its `UPDATE` of `provider_configuration_revision` passes RLS only with `providers.manage`. A custodian holding only `providers.credentials.manage` therefore wrote a credential without bumping the revision or sending `pg_notify`, so workers would not learn of a rotation or revocation until reconciliation.
- **Fix.**
  - A dedicated `SECURITY DEFINER` trigger function, `fn_provider_credentials_configuration_changed()`, performs the same `+1` and the same `pg_notify('acc_provider_configuration', revision)`, and nothing else.
    - `search_path = pg_catalog, pg_temp`; no argument; no credential column read; `REVOKE ALL … FROM PUBLIC`.
  - It is attached to `provider_credentials` as two `AFTER … FOR EACH STATEMENT` triggers with a `NEW TABLE` transition table, one for `INSERT` and one for `UPDATE`. It bumps only when the statement actually changed a row, so a write that RLS filtered away announces nothing.
  - The 0071 invoker trigger on `provider_credentials` is dropped. Other tables keep 0024's invoker trigger.
  - `providers.manage` is not granted to custodians, and no RLS policy on `provider_configuration_revision` is widened. An `UPDATE` policy for custodians was rejected because it would let a custodian set an arbitrary revision, for example near the `bigint` limit.
  - The definer is owned by the migration runner, as `fn_providers_revoke_credentials` (DBSEC-7) is; see §2.6.5.

#### 2.6.2 F-2: provider/credential concurrency
- **Defect** (reproduced on 0071). The live-smpp guard reads `providers` without serialisation, and the DBSEC-7 revocation only sees committed rows. A credential insert racing a soft deletion, or a move off `smpp`, left an **active credential on a deleted or non-smpp provider**. This happened in all four interleavings (insert first or change first; deletion or adapter change).
- **Fix.** The ADR-014 D29 pattern (0033), with a new two-`int4` advisory-lock class `PROVIDER_CHILD_LOCK_CLASS = 482019312` (`@acc/db`), keyed by `hashtext(provider_id)`:
  - **Provider side (exclusive).** `BEFORE UPDATE OF deleted_at, adapter_key ON providers`, only on soft deletion or a move off `smpp`. The lock is held to commit, so the DBSEC-7 `AFTER` revocation runs after any in-flight child write has committed, with a fresh snapshot that sees it.
  - **Child side (shared).** Taken on credential `INSERT` and on profile `INSERT`/`UPDATE`, by triggers named `…_0_serialize` so they fire before the live-smpp guard. The guard's read is a new statement, so it sees a deletion it waited for. Child writes never wait for each other.
  - **Rotation.** `ProviderCredentialStore.rotate` takes the shared key itself before its first row lock (the retire). This keeps the lock order compatible with the deletion side (provider row → key → credential rows), so there is no deadlock.
  - **Status updates.** Credential status `UPDATE`s (retire and revoke) take no advisory lock. They can only move a row away from `active`, so they cannot strand one. Locking them would invert the lock order against the revocation.
  - **Isolation.** Both sides refuse anything other than `READ COMMITTED` (`invalid_transaction_state`). Under `REPEATABLE READ` or `SERIALIZABLE`, the snapshot predates the wait.
  - **Least privilege.** Advisory locks need no table privilege, so a credential-only custodian takes part without new grants.
- **Proof.** `packages/db/src/test/smpp-p1-threat-model.int-spec.ts` covers:
  - both orders against both provider changes, with the blocked side observed in `pg_stat_activity` (wait event `advisory`);
  - profile insert and update races;
  - the no-deadlock status update (it waits on the row, not the key);
  - the isolation refusals.

  `apps/api/test/smpp-p1-credential-store.int-spec.ts` repeats both orders through the real `rotate`.

#### 2.6.3 F-3: session-registry credential isolation
- **Defect.** 0071 granted `EXECUTE` on `app_smpp_bind_credential(uuid)` to `acc_dispatch`. `acc_dispatch` is the per-message dispatch principal, so any code running as it could fetch the envelope of every live smpp provider on the platform.
- **Enforced in P1 (0072).**
  - The new cluster role `acc_smpp_session` (`DB_ROLES.SMPP_SESSION`) is created `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL`.
  - It receives `USAGE ON SCHEMA public` and `EXECUTE` on `app_smpp_bind_credential(uuid)`, and nothing else: no table privilege, no policy and no membership.
  - `EXECUTE` is revoked from `acc_dispatch`.
  - Tests prove a genuine `acc_dispatch` login is refused (`42501`), and that the function behaves as before for `acc_smpp_session`.
  - `db:roles:reconcile` does not give it `LOGIN`: it is not in `ROLE_PASSWORD_VARIABLES`.
  - **N-2 and follow-ups N2R-1..7 and P2-A..D / O-1 / O-2 (reviews of `9bdb592`, `cdbc08a` and `c1fc930`).** The role is created only if absent. **Privilege boundary:** whether 0072 creates the role or finds it, the role must end in exactly this state, or the migration fails with `42501` and rolls back.
    - Attributes are `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, with no password.
    - It is a member of no role.
    - It has no member, except the migrating role's automatic `ADMIN`-only grant (no `INHERIT`, no `SET`), which PostgreSQL 16+ gives a `CREATEROLE` runner and which it cannot remove. A membership with no options at all is refused too.
    - It has no role-level setting (`pg_db_role_setting`, in any database).
    - It has no shared dependency (`pg_shdepend`, cluster-wide), except:
      - in this database, the ACL entries for `EXECUTE` on `app_smpp_bind_credential(uuid)` and `USAGE` on schema `public`, with no grant option and nothing more (`CREATE` on `public` is refused);
      - in each other database of the cluster, at most one function ACL entry and one schema ACL entry. **Their content is not verified (P2-A).** A database's catalogue can be read only from inside that database. Such an entry is admitted whatever it grants: a grant option, `CREATE` on a schema, or `EXECUTE` on any `SECURITY DEFINER` function. It is admitted even in a database where 0072 never ran. The independent review of `c1fc930` demonstrated this. P1 does not close it; the pre-LOGIN gate below does.
    - This excludes:
      - table, column, sequence and other function privileges, including direct access to `provider_credentials`;
      - RLS policies naming the role;
      - default privileges;
      - ownership of any object;
      - database and tablespace privileges;
      - grants made by the role.
  - **How it is enforced.** A session-temporary check function (`pg_temp`, invoker rights, read-only catalogue queries, dropped at the end) enforces this boundary:
    - **Before the grants.** Anything found on a pre-existing role is **refused, never revoked or repaired**. An administrator's configuration is left exactly as found.
    - **Unconditional restatement.** `NOLOGIN NOCREATEROLE NOINHERIT PASSWORD NULL` is then restated for every role, outside the creation block.
      - `SUPERUSER`, `REPLICATION`, `BYPASSRLS` and `CREATEDB` are refused rather than cleared, because a non-superuser `CREATEROLE` runner cannot change them (PostgreSQL 17 requires `CREATEDB` even to clear `CREATEDB`).
      - Section 5 therefore runs for a runner with or without `CREATEDB`.
    - **After the grants (N2R-7).** The same check runs again, before 0072 completes. It also requires:
      - the attributes above and both expected grants;
      - **(P2-B)** that the `EXECUTE` grant list on `app_smpp_bind_credential(uuid)` contains exactly its designated owner `acc_smpp_credential_owner` and `acc_smpp_session`: no `PUBLIC` entry and no other grantee. A grantee carried over from 0071 or granted out of band is refused, not revoked.
  - **Deployment constraints recorded by this boundary.**
    - **One migration runner per cluster (N2R-4).** A role created by one `CREATEROLE` runner carries that runner's `ADMIN` grant, which another runner sees as a foreign member. Using a second runner is refused.
    - **PostgreSQL 16 or later (N2R-6, O-2).** The check reads `pg_auth_members.inherit_option` and `set_option`, which PostgreSQL 15 lacks. 0072's first statement is an explicit guard. Below `server_version_num` 160000 it fails with `0A000` and "migration 0072 requires PostgreSQL 16 or later", before any other statement of 0072 runs. **This is not a guard for the whole history (O-A).** The migrator commits each batch of migrations up to a barrier separately (`schema-migrate.ts`). On a fresh PostgreSQL 15 install, the earlier batches are therefore already committed when 0072's batch fails: the review of `ac1cf97` observed 69 history rows. Only 0072's own batch rolls back.
    - **TEMP on the database (D-2).** The check function lives in `pg_temp`, so the migration runner needs `TEMP`. PostgreSQL grants it to `PUBLIC` by default. Where it has been revoked, 0072 fails with "permission denied to create temporary tables", and nothing is applied.
    - **Default `createrole_self_grant` (D-2).** A runner whose `createrole_self_grant` adds `INHERIT` or `SET` gives itself more than the `ADMIN`-only grant. The check refuses that self-grant as a foreign member, for a newly created role as well as a pre-existing one. The runner's setting must be empty, which is the default.
  - **Residual limits.**
    - **PUBLIC (P2-D).** Privileges granted to `PUBLIC` are not specific to this role, so the role check does not see them. The exception is the bind lookup, whose `PUBLIC` entry is refused (P2-B). The review showed that `GRANT SELECT ON provider_credentials TO PUBLIC` and `PUBLIC` default privileges pass 0072. The tests confirm that, without such grants, the role cannot read `provider_credentials`, `providers`, `messages` or `users`. The pre-LOGIN gate requires these grants to be absent.
    - **Other databases (P2-A).** For other databases, the check can only count function and schema ACL entries; it cannot read or name them (see above).
    - **Concurrency window (O-1).** The final check runs after the grants, but 0072 commits later. 0072 runs in the migrator's final batch, which is one transaction together with any migrations pending after the last barrier. Earlier batches are committed separately (O-A). A grant by a concurrent administrator, committed after that final check, is visible to the migration and survives its commit. A concurrent `ALTER ROLE` on the role is serialised and fails. Any change made after the final check is therefore outside this migration, and P2 must re-verify the boundary before it gives the role `LOGIN`.
    - **The runner's `ADMIN` grant (P2-C, operational risk).** 0072 accepts the migration runner's automatic `ADMIN`-only membership, because a `CREATEROLE` runner cannot remove it. With it, the runner can at any time:
      - grant itself `SET`, act as `acc_smpp_session` and call the bind lookup;
      - give the role `LOGIN` and a password.
      This is the posture §2.6.5(b) calls a weakening for the definer owner. For `acc_smpp_session` it is accepted only as a recorded operational risk, under two conditions:
      - **Monitoring.** Membership rows for `acc_smpp_session` must be monitored, and any row other than that single `ADMIN`-only grant must alert.
      - **Revalidation before `LOGIN`.** The pre-LOGIN gate must revalidate memberships before `LOGIN` is granted.
    - On a managed service, section 5's `GRANT`/`REVOKE` still need ownership of the bind lookup and schema `public`, which the runner lacks. That is F-5 (§2.6.5), still open.
- **P2 architecture (required; not implemented here).**

  | Aspect | Requirement |
  |---|---|
  | Principal ownership | `acc_smpp_session` is owned by the platform's database administration (created by migration, `LOGIN` only via `db:roles:reconcile`). Its only capability is the bind lookup. The function stays owned by `acc_smpp_credential_owner` (NOLOGIN, no members). |
  | Grants | `EXECUTE` on `app_smpp_bind_credential(uuid)` only. Any P2 profile read for the session registry gets its own reviewed column grant and policy. It never receives `providers.*` writes, message tables, claim functions or `acc_dispatch` membership, and `acc_dispatch` never receives it. |
  | Connection | A dedicated pool with its own credential (`DATABASE_SMPP_SESSION_PASSWORD`, added in P2), used only by the session registry. It is never shared with the dispatcher's claim/settle pool, and never derived from `DATABASE_URL`. |
  | Process / KEK custody | The Plane B KEK (`PROVIDER_CREDENTIAL_KEK_REF`/`_PREVIOUS_REF`) is configured only for the session-registry process. A process that runs per-message dispatch holds neither the `acc_smpp_session` credential nor the KEK. Opened credentials live only inside `ResolvedCredential` in that process, and are never logged, cached across rotation notices, or passed to dispatch code. |
  | Trust boundary | Dispatch → session registry is a one-way "use session for provider X" request. No credential, envelope or KEK crosses it. A compromised dispatcher can at most ask for submission on an existing session under ADR-014 claim fencing, and cannot extract a bind secret. |
- **P2 gate.** Finding F-3 is closed at the database level. P2 must not ship until:
  - the separate connection, process placement and KEK custody above are implemented;
  - an architecture test pins that no dispatch module imports the session pool or the KEK reference;
  - the ADR-014 threat-model re-review accepts them.
- **Mandatory pre-LOGIN security gate (P2; nothing here is implemented in P1).** Immediately before `acc_smpp_session` receives `LOGIN`, in the same change window and with its results recorded, all of the following must pass. Any failure blocks `LOGIN`.
  1. **Fresh full boundary check.** Re-run the complete §2.6.3 privilege-boundary check: attributes, memberships, role settings, shared dependencies, ACL contents, and the exact bind-lookup grant list.
  2. **Every database (P2-A).** Either:
     - run that check inside every database of the cluster that holds a `pg_shdepend` entry for the role, verifying each entry's content; or
     - refuse any `pg_shdepend` entry for the role outside the target database.

     In addition, restrict the role to the target database: a `pg_hba.conf` rule allowing it only there, and/or `REVOKE CONNECT … FROM PUBLIC` on the other databases.
  3. **Bind-lookup grantees (P2-B).** The `EXECUTE` grant list on `app_smpp_bind_credential(uuid)` contains exactly `acc_smpp_credential_owner` and `acc_smpp_session`: no `PUBLIC`, no other grantee.
  4. **Memberships (P2-C).** `acc_smpp_session` belongs to no role. Its only member is the migration runner's single `ADMIN`-only grant, and that runner is the cluster's one designated migration role. Membership monitoring is in place.
  5. **No PUBLIC access to credential-bearing objects (P2-D).** None of the following carries any `PUBLIC` entry (directly, or for any column):
     - `provider_credentials`, including its columns;
     - `provider_smpp_profiles`;
     - `app_smpp_bind_credential(uuid)`.

     No default privilege in schema `public` grants anything to `PUBLIC` or to `acc_smpp_session`.
  6. **Prerequisites.** PostgreSQL 16 or later; one migration runner per cluster.
  7. **No membership in the definer owner (AC1-1).** `acc_smpp_credential_owner` has zero members and is a member of nothing, by any path:
     - inherited (`INHERIT`);
     - `SET`-capable;
     - `ADMIN`;
     - a row with no options;
     - nested through an intermediate role, which is refused at the owner's edge.

     A member reaches the bind lookup through the owner's own `EXECUTE` entry, and `provider_credentials.envelope` through the owner's column grant. The check on the function's grant list (item 3) cannot see this.

     This is a pre-LOGIN condition, deliberately **not** a refusal in migration 0072. On a managed service, the runner's unavoidable `ADMIN` grant on the owner is the F-5 problem, and F-5 option (b) (§2.6.5) must stay open as an owner decision.
  8. **Exact owner ownership (AC1-3).** `acc_smpp_credential_owner` owns exactly `public.app_smpp_bind_credential(uuid)` in the target database, and no other object of any type (from `pg_shdepend`). That includes:
     - other functions and overloads;
     - tables, sequences, schemas and types;
     - default-privilege entries;
     - shared objects.

     In addition, no other function anywhere bears the bind lookup's name, whoever owns it. In other databases, ownership can only be counted. Unexpected ownership is refused, never repaired.
  9. **Order (AC1-2).** Every check above runs first. The `LOGIN` grant is the final activation step, issued only after all checks pass, in the same transaction, so a failed check leaves no role with a new `LOGIN`.

  **Status in P1 (this branch).** `db:roles:reconcile` already enforces items 7–9 for the roles it activates (`acc_app`, `acc_auth`, `acc_relay`, `acc_dispatch`, `acc_delivery`):
  - It runs on one connection, in one transaction.
  - `reconcileRoleActivation` runs the definer-owner checks first: attributes, memberships of every kind, exact ownership and overloads.
  - The `ALTER ROLE … LOGIN PASSWORD` statements come last. A refusal issues none and rolls back everything, so `acc_dispatch` cannot be left with `LOGIN` (the review of `ac1cf97` observed it was).
  - `reconcileRoles` refuses `acc_smpp_session` outright: it receives `LOGIN` only through this gate.

  Items 1–6, which concern `acc_smpp_session` itself, are not implemented. The gate as a whole is implemented with P2's `db:roles:reconcile` change, and P2's threat-model re-review must accept it.

#### 2.6.4 F-4: creator attribution
- **Fix.** `fn_provider_credentials_guard` (replaced in 0072, otherwise identical) refuses an `INSERT` whose `created_by_user_id` is NULL or differs from `app_current_user_id()` (`provider_credentials_created_by_self`). This applies to every session for which `app_session_bypasses_rls()` is false.
- **Bypass exception.** A bypass session (superuser, `BYPASSRLS`, or a member of the schema owner: the operator and test-fixture path, already outside RLS) may leave the creator NULL. This exception is tested explicitly.
- **Immutability.** The attribution remains immutable (0071).
- **Store.** `ProviderCredentialStore.rotate(…, actorUserId: string)` no longer accepts `null`. A missing or malformed actor is refused with `actor_required` before any SQL; a mismatched one is refused by the database (`write_refused`).
- **Dual control.** The attribution the dual-control rule (§2.3.3) relies on can no longer be forged or omitted by an application writer, so the rule's semantics are preserved.

#### 2.6.5 F-5: managed PostgreSQL role posture (deployment gate, unresolved)
Verified on a disposable PostgreSQL 17.11 instance, with a non-superuser `LOGIN CREATEROLE CREATEDB` runner (the shape of a managed service's administrative role), on 05 December 2026:

| Statement / check | Result for a non-superuser `CREATEROLE` runner |
|---|---|
| `CREATE ROLE acc_smpp_credential_owner NOLOGIN …` | Succeeds. The runner is granted `ADMIN OPTION` on the new role (`inherit=false, set=false`, grantor = bootstrap superuser). This is PostgreSQL 16+ behaviour. |
| 0071 `ALTER ROLE … NOSUPERUSER … NOREPLICATION NOBYPASSRLS` | **Fails.** Only a role with SUPERUSER, REPLICATION or BYPASSRLS may name those attributes, even to restate their current value. `reconcileDefinerOwnerRoles` issues the same clauses and fails the same way. |
| `ALTER FUNCTION … OWNER TO acc_smpp_credential_owner` | **Fails** ("must be able to SET ROLE"). After the runner grants itself `SET` (it holds ADMIN), it **still fails**: the new owner needs `CREATE` on schema `public`. |
| Removing the runner's own ADMIN membership | **Not possible for the runner.** The grant's grantor is the bootstrap superuser. Only a superuser removed it in the probe. |
| `reconcileDefinerOwnerRoles` membership check | Would refuse (`DefinerOwnerPostureRefused`) because of the runner's ADMIN membership, which persists. With ADMIN alone the runner cannot `SET ROLE`, but it can grant itself `SET` at any time. |

**Conclusion.**
- The P1 definer-owner posture (no member of any kind) is **unattainable on a service that gives the customer no superuser**. This matches DBSEC-3 and is now evidenced.
- The role checks were **not weakened**, and `DefinerOwnerPostureRefused` is not bypassed.
- 0072 hardens the owner with `ALTER ROLE … PASSWORD NULL` only, so it adds no superuser-only clause of its own.
- **The target managed PostgreSQL service has not been confirmed. This is a hard pre-deployment gate for any environment whose migration runner is not a superuser.**
- Options for the owner's decision, none implemented:
  - (a) Run migrations and `db:roles:reconcile` as a superuser in every environment, including a self-managed or superuser-capable service.
  - (b) A reviewed posture change that accepts exactly one ADMIN-only membership held by the designated administrative role (`set=false, inherit=false`), with a monitored invariant and a break-glass procedure. This is a weakening, and needs explicit approval.
  - (c) Replace definer ownership with a design that needs no dedicated owner role. This needs a new review.

#### 2.6.6 F-6: DDL hardening
- `REVOKE ALL … FROM PUBLIC` on `fn_providers_deleted_at_write_once()` and `fn_provider_smpp_profiles_guard()`, the two 0071 trigger functions that kept the default PUBLIC `EXECUTE`. A test pins that none of the eight 0071/0072 trigger functions is executable by PUBLIC, `acc_app`, `acc_dispatch` or `acc_smpp_session`.
- `ALTER ROLE acc_smpp_credential_owner PASSWORD NULL`. `acc_smpp_session` is created `PASSWORD NULL`. `db:roles:reconcile` already enforced this at runtime.

#### 2.6.7 Safeguards preserved
- Release 1 no-send and no-resend behaviour is unchanged. No adapter, route, worker or session is registered.
- No plaintext credential reaches the database, API, logs, audit or UI.
- The envelope AAD (`pg:provider/<id>/v<version>`) and cross-provider isolation are unchanged and still tested.
- No shared database or shared cluster role was changed. All runs used disposable PostgreSQL containers.

---

## 3. Items Explicitly Deferred Beyond P0

- Database migrations `0071+` (`P1`) — **delivered in P1 as migration 0071, see §2.5.**
- Implementing managed KMS/Vault `SecretsPort` adapters (`P2` production blocker).
- Updating `credential-absence.architecture.spec.ts` allowlists (`P1/P2`, reviewed alongside implementation PRs).
