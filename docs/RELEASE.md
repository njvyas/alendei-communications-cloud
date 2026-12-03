# Controlled-MVP release runbook (first release)

Scope: the first, controlled release of ACC on a single Linux host with Docker Compose. It covers WhatsApp sending through the provider **simulator** only: no real provider, credential or webhook exists yet (`ROADMAP.md` §6–7). Kubernetes/Helm remain the PLANNED production topology (`DEPLOYMENT.md` §3); nothing here replaces them.

Artifacts: `deploy/api.Dockerfile`, `deploy/web.Dockerfile`, `deploy/compose.release.yml`, `deploy/release.env.example`. Every command below is run from the repository root with

```bash
C="docker compose -f deploy/compose.release.yml --env-file deploy/release.env"
```

## 1. Environments and the deployment mode

| Environment | How it runs | Configuration | Credentials |
|---|---|---|---|
| Local development | `docker-compose.yml` (infrastructure) + `npm run dev:api` / `dev:web` on the host | `.env` (from `.env.example`) | Well-known development passwords; the dispatch credential may be omitted (`APP_ENV=development`) |
| Test / CI | Ephemeral service containers (`.github/workflows/ci.yml`), disposable clones locally (`scripts/with-db-clone.mjs`) | `APP_ENV=test` | CI-generated; dispatch loop off except in its own suites |
| **Controlled MVP** | `deploy/compose.release.yml` on the release host | `deploy/release.env`, **`APP_ENV=staging`** | Generated per host |
| Production | Not runnable yet | `APP_ENV=production` | Refuses to start with `SECRETS_BACKEND=env`; no other secrets backend exists |

### 1a. Why the controlled MVP runs as `staging`

`APP_ENV=production` deliberately refuses to read secrets from environment variables (`SECURITY.md` §3, `env.schema.ts`), and no secrets-manager backend (Vault or a cloud KMS) is implemented. The production safeguards are not weakened for this release; the controlled MVP runs as `staging` instead.

**Controls that hold in `staging` exactly as in production:**

- Configuration is validated before startup; any problem refuses the start and names the variable, never its value.
- **Dispatch credential (B3):** `DATABASE_DISPATCH_PASSWORD` or `DATABASE_DISPATCH_URL` is mandatory; the development password and a URL for another principal are refused; at startup the API proves the dispatch pool logs in as `acc_dispatch` and that `acc_app`, `acc_auth` and `acc_dispatch` are RLS-bound (not superuser, no `BYPASSRLS`, no table ownership, no role membership).
- **Delivery receipts (Phase 5.0):** `DELIVERY_WEBHOOKS_ENABLED` defaults to `false` and must stay `false` in every environment until reverse-proxy access-log redaction of the ingress path (OD-19) is implemented and verified there. Off, the API opens no `acc_delivery` connection. On, the same B3 rules apply to `DATABASE_DELIVERY_PASSWORD`/`DATABASE_DELIVERY_URL`, and startup refuses unless `acc_delivery` connects and is RLS-bound (fail closed). The PR-A release contains no ingress route.
- **Webhook ingress (Phase 5.0 PR-C):** `POST /api/v1/webhooks/providers/:providerKey` answers 404 while `DELIVERY_WEBHOOKS_ENABLED=false`. Before setting it to `true` in an environment, in this order: (1) apply the reverse-proxy access-log redaction `deploy/nginx/acc-webhook-ingress-redaction.conf` (OD-19) and verify it on that host as its header describes — record the result, and meet the log-redaction acceptance criteria including the proxy-hop inventory (`DELIVERY_OUTCOMES.md` §3a); (2) set `WEBHOOK_INGRESS_KEY_PEPPER_REF` (and, for simulator testing only, `SIMULATOR_WEBHOOK_SIGNING_KEY_REF`); (3) run `db:roles:reconcile` so `acc_delivery` can log in; (4) issue provider keys with `POST /providers/:id/webhook-ingress-key` (the key is shown once) and switch providers on with `POST /providers/:id/webhook-ingress/enable`. `deploy/nginx/verify-webhook-redaction.sh` proves the shipped nginx configuration against a throwaway nginx container. **Phase 5.0 PR-E:** the same location also serves the header form `POST /api/v1/webhooks/providers` (`X-Acc-Webhook-Ingress-Key`); the host verification in step (1) must cover both forms (the script does). The operator simulator trigger `POST /providers/:id/simulator/delivery-events` is refused (409) until the flag is on. Full sequence S0–S8 and the trigger: `DELIVERY_OUTCOMES.md` §3–§4.
- Tenant isolation (PostgreSQL RLS beneath the authorization layer), five-scope RBAC, R-6 delegation, the audit trail, rate limits, the `Secure` refresh cookie (only development and test omit it) and the protected OpenAPI document (served to signed-in sessions only, no UI).

**Production rules that `staging` does not enforce by itself, so `release.env` must set them** (the template does):

| Rule | Setting |
|---|---|
| https-only CORS, no wildcard | `CORS_ORIGINS=https://<console host>` |
| explicit proxy hop count | `TRUSTED_PROXY_HOPS=1` (one TLS proxy) |
| structured logs | `LOG_PRETTY=false` |
| database TLS | `DATABASE_SSL=false` is acceptable **only** because PostgreSQL is on the private compose network of the same host; a managed or remote database requires `true` |

**Known `staging` differences (accepted for the MVP):** the API sends no Content-Security-Policy header (helmet enables it only in production; API responses are JSON), and API keys carry the `ak_test_` prefix instead of `ak_live_`.

### 1b. Before a future production-mode deployment

1. A non-env secrets backend implemented behind `SecretsPort` (Vault or a cloud KMS) and `SECRETS_BACKEND` set to it.
2. `DATABASE_SSL=true` with a TLS-capable database.
3. https-only `CORS_ORIGINS` and an explicit `TRUSTED_PROXY_HOPS` (then enforced by validation).
4. Bootstrap run with its production confirmation; credentials rotated from the controlled-MVP values.
5. Real provider credentials and webhooks, if leaving the simulator, under their own decisions (ADR-013 F-1).

## 2. MVP onboarding scope (frozen)

- **Platform administrators** create organizations, create each organization's administrator with the seeded `org_admin` role (an audited R-6 delegation), assign providers, and activate users (§5a).
- **Organization administrators** run their organization: they create its users (`POST /users`, e.g. `read_only`), templates, contacts and messages. Their new users still need the operator activation in §5a.
- **Reseller administrators do not appoint organization administrators.** `org_admin` carries the tenant-content permissions, which a reseller administrator does not hold, and delegation is platform-only (`RBAC.md` §7b). No reseller onboarding or new delegation path is part of this release.
- There is no self-service invitation link or email delivery.

## 3. Release host prerequisites (owner-provided)

1. A Linux host (x86_64; 2 vCPU / 4 GB RAM / 40 GB disk is ample) with Docker Engine and the Compose plugin, and the repository checked out at the release commit.
2. A DNS name for the console, e.g. `acc.<domain>`.
3. A TLS certificate for it and a reverse proxy on the host terminating HTTPS (nginx, Caddy or the organization's standard). It forwards `/api/` → `http://127.0.0.1:3001` (keep the `/api/v1` prefix) and everything else → `http://127.0.0.1:3000`, and does **not** expose `/metrics` or `/health*` publicly.
4. Firewall: inbound 443 (and 80 only for ACME, if used) and restricted SSH. `compose.release.yml` publishes only the API and console, only on `127.0.0.1`; PostgreSQL and Redis have no published port.
5. A backup location off the host for `pg_dump` output (§7).

## 4. Secrets and configuration

1. `cp deploy/release.env.example deploy/release.env && chmod 600 deploy/release.env`; fill every `<…>`, generating each secret independently (`openssl rand -hex 24`). Never reuse a development value.
2. `deploy/release.env` is excluded by `.gitignore` and `.dockerignore` (`deploy/*.env`). Never commit it, attach it to a ticket or paste it into chat.
3. Do not run `docker compose … config` where its output is logged or shared: it prints the resolved environment, including secrets.
4. User passwords are given to `activate-user` on stdin only (§5a); never as an argument or environment variable.
5. **Billing dual-control threshold** (`BILLING_DUAL_CONTROL_THRESHOLD_PAISE`, Phase 7 PR 7-6c, `DECISIONS.md` §1zi.12, owner decision O-2). Leave it unset unless the owner has approved a value in writing: unset, every operator charge and write-off of an unknown outcome needs a second approver. A value is set or changed only by a controlled deployment: the approved value goes into `deploy/release.env`, the API is redeployed (§6), and the API's startup log line `Billing dual-control threshold (BILLING_DUAL_CONTROL_THRESHOLD_PAISE): …` is checked against the approval and kept with the release record. Whatever the value, a charge without provider evidence always needs a second approver. Since Phase 7 PR 7-6d-1 (§1zi.13 D-76d-1) the same value also governs credit-limit increases, measured on the increase; an unfreeze always needs a second approver. An empty value means unset.

## 5. Build and first installation

### 5.1 Build

From a commit whose CI run is green:

```bash
VERSION=$(date +%Y.%m.%d)-$(git rev-parse --short HEAD)
docker build -f deploy/api.Dockerfile -t acc-api:$VERSION .
docker build -f deploy/web.Dockerfile \
  --build-arg NEXT_PUBLIC_API_BASE_URL=https://<console host>/api/v1 \
  --build-arg NEXT_PUBLIC_APP_ENV=staging \
  --build-arg NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED=true -t acc-web:$VERSION .
docker image inspect --format '{{.Id}}' acc-api:$VERSION acc-web:$VERSION   # record both
```

Set `ACC_VERSION=$VERSION` in `deploy/release.env`. The console image is built per environment because `NEXT_PUBLIC_API_BASE_URL` is compiled into it.

### 5.2 Fresh database installation

| Step | Command | Pass criterion |
|---|---|---|
| 1. Data services | `$C up -d --wait postgres redis` | both healthy |
| 2. Schema | `$C run --rm migrate` | `Barrier messages_org_id_id_desc_idx before 0042_messages_org_id_id_desc_guard: created`, `Barrier messages_org_id_created_at_idx before 0043_messages_org_id_created_at_guard: created`, `Barrier message_attempts delivery indexes before 0045_message_attempts_delivery_indexes_guard: created`, `Barrier uq_messages_campaign_recipient before 0069_phase8b3_campaign_recipient_unique_guard: created`, `Applied 71 migration(s) after 0 verified`, `No role LOGIN or password was changed` (Phase 5.0: migration 0044 creates the missing role `acc_delivery` `NOLOGIN`, as 0032 created `acc_dispatch`), then the Phase 7 owner step `Ledger partitions: created 0 partition(s).` and `usage_ledger partitions ok: headroom 24 month(s); 25 partition(s); no gaps; all protected; no orphans` (0050 itself creates the first 25 months; a critical verdict fails the run) |
| 3. History proof | `$C exec -T postgres psql -U postgres -d acc -Atc "SELECT count(*), md5(string_agg(hash \|\| ':' \|\| created_at, ',' ORDER BY id)) FROM drizzle.__drizzle_migrations"` | `71\|9d80e465280d1c0a4a625397287066b7` — exactly the 71 committed migrations `0000`–`0070` (last: `0070_phase8b3b_campaign_scheduled_start`; Release 1 adds no migration) |
| 4. Role logins | `$C run --rm roles` | `Roles reconciled … acc_app, acc_auth, acc_relay, acc_dispatch, acc_delivery` (Phase 5.0: `release.env` must set `DATABASE_DELIVERY_PASSWORD`; the owner or operator provisions it, and `roles` refuses without it) |
| 5. Seed | `$C run --rm seed` | completes (idempotent) |
| 6. First operator | `$C run --rm bootstrap` | `Platform administrator created` (a re-run: `Already bootstrapped`) |
| 7. Start | `$C up -d --wait api web` | both healthy; `$C logs api` shows `Database principals verified RLS-bound: acc_app, acc_auth, acc_dispatch`, `message dispatch is disabled on this instance (DISPATCH_WORKER_ENABLED)`, `campaign dispatch is disabled on this instance (CAMPAIGN_DISPATCH_ENABLED)` and `journey runner is disabled on this instance (JOURNEY_RUNNER_ENABLED)` (Release 1: the three loops are pinned off, so `message dispatch started`, `campaign executor started` and `journey runner started` must not appear) |
| 8. Acceptance | §9 | every item passes |

Migrations run as a one-off container. `db:migrate` behaves as follows (U14.1a and U14.1b, `DECISIONS.md` §§1zc, 1zd):
- It takes a session-level advisory lock for the whole run. A second `db:migrate` waits at most 30 s (`ACC_MIGRATION_LOCK_WAIT_MS`), then refuses and names the holder.
- It verifies the full history against the committed files before applying anything, and refuses on any mismatch.
- Four barriers build indexes with `CREATE INDEX CONCURRENTLY`, outside any transaction, immediately before their guard migration, in this order: `messages_org_id_id_desc_idx` before `0042_messages_org_id_id_desc_guard`; `messages_org_id_created_at_idx` before `0043_messages_org_id_created_at_guard`; `message_attempts_provider_message_uq` and `uq_message_attempts_id_message_id` before `0045_message_attempts_delivery_indexes_guard`; `uq_messages_campaign_recipient` before `0069_phase8b3_campaign_recipient_unique_guard`. The migrations between barriers are applied in order in between. These builds are the long steps. They do not block reads or writes, but each waits for older transactions; each has `lock_timeout` 10 min and no statement timeout.
- A barrier runs, and prints its line, only while its guard migration is still pending: `Barrier <label> before <migration>: created` when it builds the index, `present` when the exact index already exists (for example, built earlier by its runner). A fresh install prints all four lines (§5.2 step 2). An upgrade prints only the lines for the guard migrations it applies. A rerun on an up-to-date database prints none (`Schema up to date (71 migrations verified).`). For guard migrations already recorded, every run re-verifies the index and refuses on any drift before applying anything.

**Index gate.** After `migrate`, before starting `api`, run all four checks. Each must exit 0:
- `$C run --rm migrate npm run db:index:messages-org-id-desc --workspace @acc/db -- --check` prints `index public.messages_org_id_id_desc_idx is present, exact and valid`;
- `$C run --rm migrate npm run db:index:messages-org-created-at --workspace @acc/db -- --check` prints `index public.messages_org_id_created_at_idx is present, exact and valid`;
- `$C run --rm migrate npm run db:index:message-attempts-delivery --workspace @acc/db -- --check` prints `index public.message_attempts_provider_message_uq is present, exact and valid` and `index public.uq_message_attempts_id_message_id is present, exact and valid`;
- `$C run --rm migrate npm run db:index:messages-campaign-recipient --workspace @acc/db -- --check` prints `index public.uq_messages_campaign_recipient is present, exact and valid`.

If `db:migrate` stops at a barrier, the error names the index and its runner:
- An interrupted build leaves an INVALID index, refused by default. Run that index's command with `--recover-invalid` instead of `--check` (for example `$C run --rm migrate npm run db:index:messages-org-created-at --workspace @acc/db -- --recover-invalid`), then rerun `migrate`. It drops only that exact invalid index, concurrently, and rebuilds it.
- An index that is valid but defined differently, or an equivalent index under another name, is refused by both commands, and nothing is dropped. Stop and investigate.
- Never apply the migrations with any other tool.

### 5a. Activating a user (operator)

Users created through the API are `invited` and have no password. A platform administrator activates each one on the host:

```bash
read -rs PW                                   # typed, not echoed, not in shell history
printf '%s\n' "$PW" | $C run --rm -T activate-user \
  --operator <platform admin email> --organization <organization id or slug> \
  --email <user email> --password-stdin
unset PW
```

It refuses (exit 1, `user activation refused: <reason>`) unless the operator is an active platform administrator holding `users.reactivate`, the organization is active, and the user is `invited`, has no credential, holds a grant in that organization and no platform or reseller grant. The password must be 12–256 characters without surrounding whitespace. Success and refusals are audited as `user.activated` (outcome `success` / `denied`, actor = the operator, label `user_activation_cli`); the password is never logged or stored in plaintext. Hand the password to the user over a separate channel.

## 6. Upgrade

1. Build and record new images (§5.1) from a green commit.
2. Back up: `$C exec -T postgres pg_dump -U postgres -d acc -Fc > acc-<date>-pre-<version>.dump`, copied off-host. Confirm the dump restores (§7) before continuing; without a tested restore there is no rollback after a migration.
3. Record the current history with the §5.2 history query, before changing anything. Do not assume the entry count from earlier records or documentation; the recorded count decides how many migrations the release will apply.
4. Set `ACC_VERSION=<new>`; `$C run --rm migrate` — refuses before applying anything if the recorded history does not match the committed files.
5. **Mandatory history proof.** Before starting `api` or `web`, run the §5.2 history query again and compare it with the expected proof for the release commit (for Release 1, `0000`–`0070`: `71|9d80e465280d1c0a4a625397287066b7`; the proof of every earlier prefix of the committed history, to identify the starting state recorded in step 3 (computed by applying the committed migrations to an empty database; the values previously listed here are unchanged): `70|d5fcd4d0b2b239bcb63562543d44731d` (`0000`–`0069`), `69|a498353101ac790bfe4aabd8a24066cf` (`0000`–`0068`), `68|881b228373c0727abf31fee5e8bc18cd` (`0000`–`0067`), `67|b9d9559c545fc0d0ebc01c09776b1994` (`0000`–`0066`), `66|6e0292d6a5b71190fd3f14c952c3694a` (`0000`–`0065`), `65|4a9c5dcf7ca0fe8617665c967d5a5ebb` (`0000`–`0064`), `64|3c96eb485fa64e6e074083bca81e628d` (`0000`–`0063`), `63|d7db54605d263fbc4598f2ceb91a35c3` (`0000`–`0062`), `62|7a3898277442949a5652454b5c12150c` (`0000`–`0061`), `61|da9371bb1f6a3e2cdc765f88823e8f02` (`0000`–`0060`), `60|52f403f970a0ef1bc9b591f6d70d7e25` (`0000`–`0059`), `59|4206e53da0a1d89c07dabebf8adcd45f` (`0000`–`0058`), `58|6fa278509fb2ffbad8e328f804dfec9a` (`0000`–`0057`), `57|9ca199b262ad93e21fb8af9560e58147` (`0000`–`0056`), `56|95f97adb857d43b157d7e1fe405df8bb` (`0000`–`0055`), `55|b34a6d943bbb01bbfa705d9267771665` (`0000`–`0054`), `54|1944fe4dd79e7e3f5e4d1453609b5fb5` (`0000`–`0053`), `53|8b3f4018a42c3c46607b956d3dc7fdae` (`0000`–`0052`), `52|599f200526136d721a9a0a065f5f2768` (`0000`–`0051`), `51|b1f2a7a36c020f3833f86d942d689a56` (`0000`–`0050`), `50|36a91c1259daa5bcf6ec6847880dea98` (`0000`–`0049`), `49|3ca664f078e279b8b77f9763e9213a17` (`0000`–`0048`), `48|1c006bafd52a01ef24606b8eef665b7d` (`0000`–`0047`), `47|80ef025557d1402469540e8d237e6c80` (`0000`–`0046`), `46|9a7c6652d50b741f29753ca4f29c10d4` (`0000`–`0045`), `45|de72d91712cfd2dccdada502f61d205c` (`0000`–`0044`), `44|d02a30795d21707f7e9b83563fa3500f` (`0000`–`0043`), `43|fbfdb9c50a8e1639595ea0a35f7dcea0` (`0000`–`0042`), `42|28f641d658abc3a41e5bfb91a09a284c` (`0000`–`0041`), `41|4231dbd6b96656ff71c2882214679ee3` (`0000`–`0040`)). Record the actual result in the upgrade record. If the count or the hash differs, **stop**: do not start the new application; investigate, or restore the pre-upgrade dump (§7). A proof computed on a disposable database clone shows what the committed migrations produce; it is not evidence of the target database's state.
6. `$C up -d --wait api web`; re-run §9.

## 7. Rollback and recovery

- **Application only**: set `ACC_VERSION` back to the previous recorded tag; `$C up -d --wait api web`. Safe whenever no migration ran in between.
- **After a migration**: migrations are forward-only. Stop `api` and `web`. Set `DUMP_FILE="/secure/path/to/backup.dump"` to the pre-upgrade backup taken in §6, restore it (`$C exec -T postgres pg_restore -U postgres -d acc --clean --if-exists < "$DUMP_FILE"`), and start the previous version. Data written after the backup is lost — the point of no return; take the dump immediately before migrating.
- **Crash or host restart**: containers restart (`unless-stopped`). A message left mid-submission is settled by lease recovery within ~30 s as `outcome_unknown` and never resubmitted; queued messages are dispatched on the next poll.
- **Redis loss**: rate-limit counters and short-lived WebSocket tickets only; all business state is in PostgreSQL.
- **Database loss or fresh-cluster recovery**: restore the latest dump; the recovery point is the backup interval. Set `DUMP_FILE="/secure/path/to/backup.dump"` to the actual backup path before running commands. Distinguish between an existing cluster and a fresh cluster:
  - *Restoring over an existing database cluster* (e.g. rollback on the same host): roles already exist in `pg_roles`. Stop `api` and `web`, then run:
    ```bash
    $C exec -T postgres pg_restore -U postgres -d acc --clean --if-exists < "$DUMP_FILE"
    ```
  - *Restoring into a fresh cluster or volume* (disaster recovery or new host): `pg_dump` exports database objects, not cluster-global roles (`pg_roles`). Restoring with `--exit-on-error` fails at the first RLS policy or grant with `role "acc_auth" does not exist` (reported finding QAF-007). Pre-create the five application roles as `NOLOGIN` before restore (`acc_delivery` from Phase 5.0, migration 0044):
    ```bash
    $C exec -T postgres psql -U postgres -d postgres -c "DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'acc_app') THEN CREATE ROLE acc_app NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'acc_auth') THEN CREATE ROLE acc_auth NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'acc_relay') THEN CREATE ROLE acc_relay NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'acc_dispatch') THEN CREATE ROLE acc_dispatch NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'acc_delivery') THEN CREATE ROLE acc_delivery NOLOGIN; END IF;
    END \$\$;"
    $C exec -T postgres pg_restore -U postgres -d acc --exit-on-error < "$DUMP_FILE"
    ```
    Pre-creating `NOLOGIN` roles satisfies object ownership, RLS policies, and grants. A successful restore recreates database objects and data, but does not prove the application is operational. To return application services to operation:
    1. Reconcile role credentials: `$C run --rm roles` (§5.2 step 4). This grants `LOGIN` and configures passwords cluster-wide from `release.env`.
    2. Start the application: `$C up -d --wait api web`.
    3. Verify operational readiness: confirm `$C logs api` shows `Database principals verified RLS-bound: acc_app, acc_auth, acc_dispatch`, `message dispatch is disabled on this instance (DISPATCH_WORKER_ENABLED)`, `campaign dispatch is disabled on this instance (CAMPAIGN_DISPATCH_ENABLED)` and `journey runner is disabled on this instance (JOURNEY_RUNNER_ENABLED)`, and none of `message dispatch started`, `campaign executor started` or `journey runner started` (Release 1, as in §5.2 step 7), and verify `/health/ready` (§9 step 1).

## 8. Shutdown

`$C stop` sends SIGTERM. The API stops taking requests, lets the dispatch cycle in progress finish, closes its pools and exits within `SHUTDOWN_TIMEOUT_SECONDS` (compose grace: 30 s); its log ends `Shutdown complete`.

## 9. Release acceptance (pass/fail)

1. **Health**: `curl -fsS http://127.0.0.1:3001/health/ready` → `"status":"ok"` (PostgreSQL and Redis up); the console answers on `https://<console host>/login`.
2. **Credential refusal**: `$C run --rm --no-deps -e DATABASE_DISPATCH_PASSWORD=acc_dispatch_dev_password api` exits with `DATABASE_DISPATCH_PASSWORD must not be the development password when APP_ENV=staging`; with an empty value it is refused as too short.
3. **Operator sign-in** over HTTPS.
4. **Onboarding**: the operator creates an organization and its administrator (`org_admin`) and activates the administrator (§5a). Release 1 creates no provider and no provider assignment (item 5).
5. **Outbound refusal (Release 1)**: first record `SELECT count(*) FROM messages`, `SELECT count(*) FROM providers`, `SELECT count(*) FROM organization_provider_assignments` (through `$C exec -T postgres psql -U postgres -d acc -Atc`) and the §10 item 7a preflight `SUMMARY`. Then, through the API with each user's access token (`POST /api/v1/auth/login`; the console hides these actions), the organization administrator's send (`POST /api/v1/messages`, organization header set), the operator's provider-assignment creation (`POST /api/v1/organizations/<id>/provider-assignments`) and the operator's provider creation (`POST /api/v1/providers`) each answer `409` with error code `MESSAGING_NOT_AVAILABLE`. Afterwards the three counts and the preflight `SUMMARY` are unchanged.
6. **Isolation**: the first organization's administrator creates a template; another organization's administrator gets `404` (`RESOURCE_NOT_FOUND`) for it, and `403` (`TENANCY_CONTEXT_MISMATCH`) when selecting the first organization.
7. **Least privilege**: a `read_only` member gets `403` (`AUTHZ_SCOPE_DENIED`) on inviting a user (`POST /api/v1/users`) and on creating a template. Under Release 1 its send answers `409 MESSAGING_NOT_AVAILABLE`, because the release refusal comes before the send permission check; the send permission itself is covered by the automated suites below, which run with the flag off.
8. **Failure handling**: not applicable in Release 1. No provider can be created or assigned (item 5), so there is no provider fallback to exercise.
9. **Audit**: the organization administrator's Audit Logs show the organization, the invitation and the grant.
10. **Restart**: `$C stop api && $C up -d --wait api` — the log shows `Shutdown complete`, the API is healthy again, the log again shows the three `… is disabled on this instance (…)` lines of §5.2 step 7, and the preflight `SUMMARY` is unchanged.

Automated equivalents run against disposable clones: `apps/api/test/release-messaging-disabled.int-spec.ts` (Release 1 refusals with no state change), `apps/api/test/org-admin-onboarding.sec-spec.ts`, `user-activation.sec-spec.ts`, `dispatch-worker.int-spec.ts`, `messages-api.int-spec.ts`, the full API security suite, `env.schema.spec.ts` / `dispatch-credential.spec.ts`, and `apps/web/e2e/whatsapp-console.spec.ts` (WA-01–WA-06).

## 10. Deployment checklist

| # | Item | Done when |
|---|---|---|
| 1 | Host | Docker Engine + Compose plugin; repository at the release commit; CI green on it |
| 2 | DNS | `acc.<domain>` resolves to the host |
| 3 | TLS + proxy | certificate installed; proxy routes `/api/` → 127.0.0.1:3001, rest → 127.0.0.1:3000; `/metrics`, `/health*` not public |
| 4 | Firewall | only 443 (+80 for ACME) and restricted SSH inbound |
| 5 | Secrets | `deploy/release.env` filled, mode 600, every secret generated for this host |
| 6 | Images | both built (§5.1), IDs recorded, `ACC_VERSION` set |
| 7 | Database | §5.2 steps 1–6 pass, history proof exact, all four index gates `present, exact and valid` |
| 7a | Outbound preflight (Release 1) | Before start (item 8), and on an existing database before the release flag goes on: `$C exec -T postgres psql -U postgres -d acc -X -v ON_ERROR_STOP=1 -f - < deploy/r1-outbound-preflight.sql > preflight-<UTC>.txt`, output and its SHA-256 recorded. The script is read-only (`READ ONLY` transaction, ends in `ROLLBACK`) and changes nothing. Fresh install: every `SUMMARY` row `n = 0`; any non-zero row is a stop. Existing database: every `SUMMARY` row with `n > 0` is listed individually (its `DETAIL` rows), explained and given a proposed disposition for CTO review; nothing is cancelled, disabled, paused, deleted or otherwise changed without separate written CTO approval |
| 8 | Start + health | §5.2 step 7 and §9.1 |
| 9 | Acceptance | §9.2–9.10 pass |
| 10 | Backups | first `pg_dump` taken and copied off-host; schedule set |
| 11 | Post-deployment (Release 1, no outbound delivery) | 24 h: health green; `$C config` shows `RELEASE_MESSAGING_DISABLED=true` and `DISPATCH_WORKER_ENABLED`, `CAMPAIGN_DISPATCH_ENABLED`, `JOURNEY_RUNNER_ENABLED` all `false` for `api`; the item 7a preflight re-run gives the same `SUMMARY` as before deployment (fresh install: every `n = 0`) and `SELECT count(*) FROM messages` is unchanged; sending and outbound actions answer `409 MESSAGING_NOT_AVAILABLE` |
| 12 | Rollback ready | previous image IDs recorded (none on first install) and §7 understood |

## 11. Known limitations of the controlled MVP

- **Release 1 (CTO decision G-1, 28-Nov-2026): no outbound delivery.** `deploy/compose.release.yml` enforces four settings for every service built from the API image: `RELEASE_MESSAGING_DISABLED=true`, `DISPATCH_WORKER_ENABLED=false`, `CAMPAIGN_DISPATCH_ENABLED=false` and `JOURNEY_RUNNER_ENABLED=false` (compose `environment` overrides `release.env`, so an edited `release.env` cannot change them; they change only with the Release 1.1 go). Message sending, provider create/enable/test-send, provider-assignment create/update/enable, campaign dispatch/schedule/resume and journey activate/resume/enrolment answer `409 MESSAGING_NOT_AVAILABLE` (after authentication, before validation or any write); startup refuses the flag with any sending or execution loop on. The console hides these actions (G-2); the backend refusal is authoritative.

- Simulator only: nothing reaches a real WhatsApp, SMS or RCS recipient.
- Users are activated by the operator (§5a); no self-service invitation or password reset.
- Reseller administrators cannot appoint organization administrators (§2).
- `APP_ENV=production` cannot start until a secrets-manager backend exists (§1b).
- One host, one API instance, no high availability; images are not slimmed or digest-pinned.
- WhatsApp template sends are not provider-ready. The send path checks only that the template exists, belongs to the organization, matches the channel and is approved; it does not render the template or validate its variables, and stores the payload unchanged. `ProviderSubmission` has no structured template identity or variables, and the WhatsApp mapping serializes a payload without `text` as JSON text (`submission-mapping.ts`). Template use in sends is unresolved (P3-D22/P3-D24); a structured template contract is required before any real WhatsApp provider is integrated (`ROADMAP.md`, Phase 4.3 known limitation).
