-- SMPP P1 threat-model remediation (ADR-014 / SMPP P1 Threat-Model Review, findings F-1..F-6;
-- ADR-017 amendment §2.6). Follows 0071 and leaves its reviewed bytes unchanged. Nothing here
-- enables anything: no provider becomes active, no session starts, no route is added, and no
-- principal receives LOGIN.
--
-- 1. F-6  The two 0071 trigger functions still executable by PUBLIC are revoked, and the definer
--         owner role is declared PASSWORD NULL in DDL (db:roles:reconcile already enforced it).
-- 2. F-2  Provider/credential serialisation, the ADR-014 D29 pattern (0033): a provider's soft
--         deletion or move off the smpp adapter takes pg_advisory_xact_lock(PROVIDER_CHILD_LOCK_CLASS,
--         hashtext(provider_id)) EXCLUSIVE; every credential insert and every profile insert or
--         update takes the same key SHARED before the live-smpp guard reads providers. Advisory
--         locks need no table privilege, so a credential-only custodian takes part. Writes on
--         either side are refused outside READ COMMITTED, where a transaction snapshot taken
--         before the wait would hide the other side's committed change.
-- 3. F-1  Credential writes announce a configuration change without providers.manage: a fixed
--         SECURITY DEFINER bump, fired only when the statement actually inserted or updated a row
--         (transition tables), so a write that RLS filtered away announces nothing.
-- 4. F-4  provider_credentials.created_by_user_id must name the session's own user
--         (app_current_user_id()) for every non-bypass writer, and may not be NULL.
-- 5. F-3  The bind lookup leaves acc_dispatch: EXECUTE moves to acc_smpp_session, a dedicated
--         NOLOGIN principal reserved for the P2 session registry. P2 alone may give it LOGIN
--         (db:roles:reconcile), on a connection and in a process of its own. Its attributes are
--         restated even when the role already exists (N-2), and a pre-existing role carrying any
--         attribute, membership, setting or privilege beyond that posture is refused (N2R-1..7).
--
-- Requires PostgreSQL 16 or later (guard below). Assumes one migration runner per cluster, a runner
-- with TEMP on the database and the default createrole_self_grant (section 5).

-- --- 0. Version guard (O-2) ------------------------------------------------------------------
-- Section 5 reads pg_auth_members.inherit_option / set_option, which PostgreSQL 15 lacks; fail with a
-- clear message before anything else runs, instead of an undefined-column error midway.
DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::integer < 160000 THEN
    RAISE EXCEPTION 'migration 0072 requires PostgreSQL 16 or later (server_version_num %)',
      pg_catalog.current_setting('server_version_num')
      USING ERRCODE = 'feature_not_supported';
  END IF;
END
$$;--> statement-breakpoint

-- --- 1. F-6: DDL hardening ---------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_providers_deleted_at_write_once() FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fn_provider_smpp_profiles_guard() FROM PUBLIC;--> statement-breakpoint
-- PASSWORD NULL only: restating SUPERUSER/REPLICATION/BYPASSRLS needs those attributes, and this
-- migration adds no superuser-only clause of its own (F-5; 0071's attribute reset already applies).
ALTER ROLE acc_smpp_credential_owner PASSWORD NULL;--> statement-breakpoint

-- --- 2. F-2: provider/credential serialisation ---------------------------------------------
-- 482019312 = PROVIDER_CHILD_LOCK_CLASS (@acc/db): the two-int4 keyspace of ORG_ADMIN (…308),
-- RESELLER_ADMIN (…309), ORG_LIFECYCLE (…310) and LEDGER_PARTITION (…311); one key per provider.

-- The provider side: exclusive, taken by the deleting (or adapter-changing) statement before the
-- row is written, and held until commit, so trg_providers_revoke_credentials (AFTER, 0071) runs
-- only once no child write is in flight, and with a fresh READ COMMITTED snapshot that sees it.
CREATE FUNCTION fn_providers_child_serialize() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Under REPEATABLE READ or SERIALIZABLE the snapshot predates the wait for the lock below.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'provider credential and profile writes, provider deletion and adapter changes require READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(482019312, pg_catalog.hashtext(NEW.id::text));
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION fn_providers_child_serialize() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER trg_providers_child_serialize
  BEFORE UPDATE OF deleted_at, adapter_key ON "providers"
  FOR EACH ROW
  WHEN ((OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
     OR (OLD.adapter_key = 'smpp' AND NEW.adapter_key IS DISTINCT FROM 'smpp'))
  EXECUTE FUNCTION fn_providers_child_serialize();--> statement-breakpoint

-- The child side: shared, so child writes for one provider never wait for each other. The
-- trigger names sort first ("0_"), so the lock is held before fn_provider_smpp_child_guard reads
-- providers; that read is a new statement and so a new READ COMMITTED snapshot, taken after any
-- deletion it waited for has committed.
CREATE FUNCTION fn_provider_child_serialize() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Under REPEATABLE READ or SERIALIZABLE the snapshot predates the wait for the lock below.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'provider credential and profile writes, provider deletion and adapter changes require READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(482019312, pg_catalog.hashtext(NEW.provider_id::text));
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION fn_provider_child_serialize() FROM PUBLIC;--> statement-breakpoint
-- Credentials: INSERT only. A status UPDATE only moves a row towards retired/revoked, which can
-- never leave an active row behind; locking it would only add a lock-order inversion with the
-- deletion's revocation (row lock, then advisory). ProviderCredentialStore.rotate takes the
-- shared key itself, before its retire, for the same reason.
CREATE TRIGGER trg_provider_credentials_0_serialize BEFORE INSERT ON "provider_credentials"
  FOR EACH ROW EXECUTE FUNCTION fn_provider_child_serialize();--> statement-breakpoint
CREATE TRIGGER trg_provider_smpp_profiles_0_serialize BEFORE INSERT OR UPDATE ON "provider_smpp_profiles"
  FOR EACH ROW EXECUTE FUNCTION fn_provider_child_serialize();--> statement-breakpoint

-- --- 3. F-1: configuration revision for credential-only custodians ----------------------------
-- 0024's fn_provider_configuration_changed() is SECURITY INVOKER and its UPDATE needs
-- providers.manage under RLS: a custodian holding only providers.credentials.manage bumped
-- nothing and announced nothing. This definer does exactly one thing — the same +1 and the same
-- notification — and only when the statement changed at least one row. It takes no argument,
-- reads no credential column, and cannot be called except as this trigger.
CREATE FUNCTION fn_provider_credentials_configuration_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_revision bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM changed_rows) THEN
    RETURN NULL;
  END IF;
  UPDATE public.provider_configuration_revision
     SET revision = revision + 1, changed_at = pg_catalog.now()
   WHERE scope = 'platform'
  RETURNING revision INTO v_revision;
  IF v_revision IS NOT NULL THEN
    PERFORM pg_catalog.pg_notify('acc_provider_configuration', v_revision::text);
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION fn_provider_credentials_configuration_changed() FROM PUBLIC;--> statement-breakpoint
DROP TRIGGER trg_provider_credentials_configuration_changed ON "provider_credentials";--> statement-breakpoint
-- A trigger with a transition table names one event, so insert and update are two triggers.
CREATE TRIGGER trg_provider_credentials_configuration_inserted
  AFTER INSERT ON "provider_credentials"
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION fn_provider_credentials_configuration_changed();--> statement-breakpoint
CREATE TRIGGER trg_provider_credentials_configuration_updated
  AFTER UPDATE ON "provider_credentials"
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION fn_provider_credentials_configuration_changed();--> statement-breakpoint

-- --- 4. F-4: creator attribution -------------------------------------------------------------
-- The 0071 guard, with one addition in the INSERT branch: a non-bypass writer must name itself.
-- A bypass session (superuser, BYPASSRLS, or a member of the schema owner) is the operator and
-- fixture path, already outside RLS; it is the only writer that may leave the creator NULL.
CREATE OR REPLACE FUNCTION fn_provider_credentials_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'a provider credential is created active'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_created_active';
    END IF;
    IF NOT public.app_session_bypasses_rls()
       AND (NEW.created_by_user_id IS NULL
            OR NEW.created_by_user_id IS DISTINCT FROM public.app_current_user_id()) THEN
      RAISE EXCEPTION 'a provider credential is attributed to the user who writes it'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_created_by_self';
    END IF;
    IF EXISTS (SELECT 1 FROM public.provider_credentials c
                WHERE c.provider_id = NEW.provider_id AND c.version >= NEW.version) THEN
      RAISE EXCEPTION 'a provider credential version must exceed every earlier version'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_version_advances';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.provider_id IS DISTINCT FROM OLD.provider_id
     OR NEW.version IS DISTINCT FROM OLD.version OR NEW.kek_id IS DISTINCT FROM OLD.kek_id
     OR NEW.envelope IS DISTINCT FROM OLD.envelope
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a provider credential row is immutable except its status'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_immutable';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'active' AND NEW.status IN ('retired', 'revoked'))
    OR (OLD.status = 'retired' AND NEW.status = 'revoked')
  ) THEN
    RAISE EXCEPTION 'a provider credential cannot move from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_status_forward';
  END IF;
  IF (OLD.retired_at IS NOT NULL OR NEW.status = OLD.status)
     AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'a provider credential retirement time is set once'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_retired_at_once';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION fn_provider_credentials_guard() FROM PUBLIC;--> statement-breakpoint

-- --- 5. F-3: the session-registry principal --------------------------------------------------
-- acc_dispatch runs per-message work; it must not be able to fetch any provider's envelope.
-- acc_smpp_session is the P2 session registry's own principal (ADR-017 amendment §2.6.3): NOLOGIN
-- here, holding USAGE on schema public and EXECUTE on the bind lookup, and nothing else.
--
-- N-2 / N2R-1..7: a role that already existed (created out of band, or left by an earlier attempt)
-- must leave this migration with exactly the posture of a new one, or the migration fails. Nothing
-- found on a pre-existing role is revoked or repaired: an administrator's configuration is refused,
-- never silently changed. acc_smpp_session_posture() (a session-temporary helper, dropped below)
-- refuses, with 42501, a role that:
--   * holds SUPERUSER, REPLICATION, BYPASSRLS or CREATEDB. A non-superuser CREATEROLE runner cannot
--     change these (F-5; CREATEDB needs CREATEDB, even to clear it), so they are refused, not altered;
--   * is a member of any role, whatever the options (predefined roles included);
--   * has any member other than the migrating role's automatic ADMIN-only grant (no INHERIT, no SET):
--     PG16+ gives a CREATEROLE runner that grant on every role it creates, and it cannot drop it. A
--     membership with no options at all is refused too. One migration runner per cluster follows;
--   * has role-level settings (pg_db_role_setting, any database);
--   * has any shared dependency (pg_shdepend, cluster-wide) other than, in this database, an ACL entry
--     on the bind lookup and on schema public, and, in each other database of the cluster, at most one
--     function ACL entry and one schema ACL entry. Those other-database entries are only COUNTED: their
--     content cannot be read from here, so they are admitted whatever they grant, even where 0072 never
--     ran (review P2-A). The P2 pre-LOGIN gate (ADR-017 amendment §2.6.3, items 1-2) must inspect every
--     database, or refuse entries outside the target database, before the role gets LOGIN. This refuses
--     table, column, sequence and other function grants, RLS policies naming the role, default
--     privileges, object ownership, database and tablespace privileges, and grants made by the role;
--   * holds, on the bind lookup or schema public, anything but EXECUTE / USAGE, or a grant option
--     (CREATE on public shares the USAGE dependency entry, so the ACL itself is read).
-- It runs before the grants and again after them, when it also requires NOLOGIN, NOCREATEROLE,
-- NOINHERIT, both expected grants, and an EXECUTE grant list on the bind lookup of exactly its
-- designated owner (acc_smpp_credential_owner) and this role: no PUBLIC entry, no other grantee
-- (P2-B). Migration prerequisites (fail closed otherwise): TEMP on the database (the helper lives in
-- pg_temp) and the default createrole_self_grant (a runner self-grant with INHERIT or SET is refused).
-- Requires PostgreSQL 16+ (pg_auth_members options; section 0 guard).
CREATE FUNCTION pg_temp.acc_smpp_session_posture(p_stage text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_role oid;
  v_runner oid;
  v_db oid;
  v_bind oid := 'public.app_smpp_bind_credential(uuid)'::pg_catalog.regprocedure;
  v_public oid := 'public'::pg_catalog.regnamespace;
  v_after boolean := p_stage = 'after grants';
  v_reason text;
BEGIN
  SELECT oid INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'acc_smpp_session';
  SELECT oid INTO v_runner FROM pg_catalog.pg_roles WHERE rolname = current_user;
  SELECT oid INTO v_db FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database();
  IF v_role IS NULL THEN
    v_reason := 'does not exist';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE oid = v_role
                   AND (rolsuper OR rolreplication OR rolbypassrls OR rolcreatedb)) THEN
    v_reason := 'holds SUPERUSER, REPLICATION, BYPASSRLS or CREATEDB';
  ELSIF v_after AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE oid = v_role
                               AND (rolcanlogin OR rolcreaterole OR rolinherit)) THEN
    v_reason := 'is not NOLOGIN NOCREATEROLE NOINHERIT';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = v_role) THEN
    v_reason := 'is a member of another role';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = v_role
                   AND NOT (member = v_runner AND admin_option AND NOT inherit_option AND NOT set_option)) THEN
    v_reason := 'has a member other than the migrating role''s automatic ADMIN-only grant';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting WHERE setrole = v_role) THEN
    v_reason := 'has role-level settings';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d
                 WHERE d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND d.refobjid = v_role
                   AND NOT (d.deptype = 'a' AND d.objsubid = 0 AND (
                         (d.dbid = v_db AND (
                             (d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = v_bind)
                          OR (d.classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass AND d.objid = v_public)))
                      OR (d.dbid NOT IN (0, v_db) AND d.classid IN ('pg_catalog.pg_proc'::pg_catalog.regclass,
                                                               'pg_catalog.pg_namespace'::pg_catalog.regclass)))))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d
                 WHERE d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND d.refobjid = v_role
                   AND d.dbid NOT IN (0, v_db)
                 GROUP BY d.dbid, d.classid HAVING pg_catalog.count(*) > 1) THEN
    v_reason := 'holds privileges, ownership, policies or default privileges beyond the bind lookup and schema usage';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
                 WHERE p.oid = v_bind AND a.grantee = v_role AND (a.privilege_type <> 'EXECUTE' OR a.is_grantable))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
                 WHERE n.oid = v_public AND a.grantee = v_role AND (a.privilege_type <> 'USAGE' OR a.is_grantable)) THEN
    v_reason := 'holds CREATE on schema public or a grant option';
  ELSIF v_after AND (
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
                     WHERE p.oid = v_bind AND a.grantee = v_role AND a.privilege_type = 'EXECUTE')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
                     WHERE n.oid = v_public AND a.grantee = v_role AND a.privilege_type = 'USAGE')) THEN
    v_reason := 'lacks EXECUTE on the bind lookup or USAGE on schema public';
  ELSIF v_after AND (
        (SELECT p.proacl IS NULL
                OR p.proowner IS DISTINCT FROM (SELECT oid FROM pg_catalog.pg_roles
                                                 WHERE rolname = 'acc_smpp_credential_owner')
           FROM pg_catalog.pg_proc p WHERE p.oid = v_bind)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
                 WHERE p.oid = v_bind AND a.grantee NOT IN (p.proowner, v_role))) THEN
    -- P2-B: an upgrade must not carry other holders (or PUBLIC, grantee 0) of the bind lookup over
    -- from 0071 or from out-of-band grants. Refused, not revoked, like every other finding here.
    v_reason := 'bind lookup EXECUTE grant list is not exactly its designated owner acc_smpp_credential_owner and the session role';
  END IF;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'acc_smpp_session % (%); refusing to grant it the bind lookup', v_reason, p_stage
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'acc_smpp_session') THEN
    CREATE ROLE acc_smpp_session NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL;
  END IF;
END
$$;--> statement-breakpoint
SELECT pg_temp.acc_smpp_session_posture('before grants');--> statement-breakpoint
-- Unconditional: the clauses a non-superuser CREATEROLE runner may set, with or without CREATEDB
-- (CREATEDB is refused above instead of cleared here).
ALTER ROLE acc_smpp_session NOLOGIN NOCREATEROLE NOINHERIT PASSWORD NULL;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO acc_smpp_session;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) FROM acc_dispatch;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) TO acc_smpp_session;--> statement-breakpoint
SELECT pg_temp.acc_smpp_session_posture('after grants');--> statement-breakpoint
DROP FUNCTION pg_temp.acc_smpp_session_posture(text);
