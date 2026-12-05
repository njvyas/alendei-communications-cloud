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
--         restated even when the role already exists (N-2), and a pre-existing role whose unsafe
--         posture a non-superuser runner cannot correct is refused.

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
-- here, with no table privilege, no membership and EXECUTE on the bind lookup alone.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'acc_smpp_session') THEN
    CREATE ROLE acc_smpp_session NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL;
  END IF;
END
$$;--> statement-breakpoint
-- N-2: a role that already existed (created out of band, or left by an earlier attempt) must leave
-- this migration with the same posture as a new one. SUPERUSER, REPLICATION and BYPASSRLS cannot be
-- changed by a non-superuser CREATEROLE runner (F-5), so a role holding any of them is refused, not
-- altered; so is one that belongs to another role, or that another role inherits, can SET ROLE to
-- or administers (ADMIN lets a holder grant itself SET). The role running this migration is the one
-- exception: a CREATEROLE runner holds ADMIN on every role it creates (F-5) and cannot drop it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles
              WHERE rolname = 'acc_smpp_session' AND (rolsuper OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'acc_smpp_session holds SUPERUSER, REPLICATION or BYPASSRLS; refusing to grant it the bind lookup'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members am JOIN pg_catalog.pg_roles r ON r.oid = am.member
              WHERE r.rolname = 'acc_smpp_session') THEN
    RAISE EXCEPTION 'acc_smpp_session is a member of another role; refusing to grant it the bind lookup'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members am
               JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
               JOIN pg_catalog.pg_roles m ON m.oid = am.member
              WHERE r.rolname = 'acc_smpp_session' AND (am.inherit_option OR am.set_option OR am.admin_option)
                AND m.rolname <> current_user) THEN
    RAISE EXCEPTION 'another role inherits, can SET ROLE to or administers acc_smpp_session; refusing to grant it the bind lookup'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;--> statement-breakpoint
-- Unconditional: the clauses a non-superuser CREATEROLE runner may set (F-5 probe 2).
ALTER ROLE acc_smpp_session NOLOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD NULL;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO acc_smpp_session;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) FROM acc_dispatch;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) TO acc_smpp_session;
