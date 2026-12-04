-- SMPP multi-provider P1 (CTO authorisation 04-Dec-2026; ADR-013 and ADR-017 amendments, as
-- corrected by P0-REV-01..05 at 44ed9a2): database storage for non-secret SMPP profiles and
-- SEALED provider bind credentials, provider soft deletion, and the worker's credential lookup.
--
-- Nothing here enables anything. No provider becomes active, no session starts, no route is
-- added: the API exposes none of these tables in P1, and acc_dispatch gains only the lookup
-- below. Plaintext never reaches the database: provider_credentials accepts only a fixed-length
-- `accpc2` AES-256-GCM envelope (a 1..256-byte secret always seals to the same length).
--
-- 1. providers.deleted_at: soft deletion. A deleted provider is disabled, stays deleted, and frees
--    its name for a new provider (the name index is scoped to live providers).
-- 2. provider_smpp_profiles: one non-secret SMPP profile per smpp provider (ADR-013 §2.1).
-- 3. provider_credentials: sealed envelopes only (ADR-017 §2.1). Each row is sealed for the
--    reference pg:provider/<providerId>/v<version>, which the AES-GCM AAD binds, so a row copied
--    to another provider or replayed as another version fails to open (P0-REV-01).
-- 4. acc_smpp_credential_owner: a dedicated NOLOGIN role that owns the lookup function and is
--    the only principal able to read an envelope (ADR-017 §2.2, P0-REV-02).
-- 5. app_smpp_bind_credential(uuid): the worker's lookup (session start, rebind, reconcile).
--    SECURITY DEFINER, executable by acc_dispatch only. It is separate from per-message claim
--    fencing: it takes no claim or message, reads no message table, and changes nothing.
-- 6. providers.credentials.manage: the catalogue permission that the credential write policies
--    name (ADR-017 §2.3). No route checks it in P1.

-- --- 1. providers.deleted_at ---------------------------------------------------
ALTER TABLE "providers" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "providers_deleted_is_disabled" CHECK ("providers"."deleted_at" IS NULL OR "providers"."status" = 'disabled');--> statement-breakpoint
CREATE FUNCTION fn_providers_deleted_at_write_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Deletion is an administrative change (ADR-017 §2.3: providers.manage), like the columns
  -- fn_providers_state_guard (0022) protects; platform scope alone is not enough.
  IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
     AND NOT public.app_session_bypasses_rls()
     AND NOT public.app_has_platform_permission('providers.manage') THEN
    RAISE EXCEPTION 'deleting a provider requires providers.manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'provider % is deleted; deletion cannot be changed or undone', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'providers_deleted_write_once';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER trg_providers_deleted_at_write_once BEFORE UPDATE OF deleted_at ON "providers"
  FOR EACH ROW EXECUTE FUNCTION fn_providers_deleted_at_write_once();--> statement-breakpoint
DROP INDEX "providers_channel_name_key";--> statement-breakpoint
CREATE UNIQUE INDEX "providers_channel_name_key" ON "providers" USING btree ("channel_id",lower("name")) WHERE "providers"."deleted_at" IS NULL;--> statement-breakpoint
-- A deletion is a configuration change: the worker must drop the provider (0024 revision).
DROP TRIGGER trg_providers_configuration_updated ON "providers";--> statement-breakpoint
CREATE TRIGGER trg_providers_configuration_updated
  AFTER UPDATE OF channel_id, name, adapter_key, status, deleted_at ON "providers"
  FOR EACH STATEMENT EXECUTE FUNCTION fn_provider_configuration_changed();--> statement-breakpoint

-- --- Shared guard: the provider must be a live smpp provider ------------------------
-- SECURITY INVOKER: it reads providers under the writer's own RLS, so a writer who cannot see
-- the provider cannot attach anything to it.
CREATE FUNCTION fn_provider_smpp_child_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.providers p
     WHERE p.id = NEW.provider_id AND p.adapter_key = 'smpp' AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'provider % is not a live smpp provider', NEW.provider_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_smpp_child_live_smpp';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION fn_provider_smpp_child_guard() FROM PUBLIC;--> statement-breakpoint

-- --- 2. provider_smpp_profiles -------------------------------------------------------
-- Non-secret transport and protocol settings, validated in full by validateSmppProfile() before
-- they are written. The CHECKs here are a backstop: a JSON object, bounded, and none of the
-- top-level names a bind secret or a reference to one would take (the bind credential lives in
-- provider_credentials only).
CREATE TABLE "provider_smpp_profiles" (
	"provider_id" uuid PRIMARY KEY NOT NULL,
	"profile" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_smpp_profiles_object" CHECK (jsonb_typeof("provider_smpp_profiles"."profile") = 'object'),
	CONSTRAINT "provider_smpp_profiles_bounded" CHECK (octet_length("provider_smpp_profiles"."profile"::text) <= 16384),
	CONSTRAINT "provider_smpp_profiles_no_secret_field" CHECK (NOT ("provider_smpp_profiles"."profile" ?| ARRAY['password', 'passwd', 'secret', 'bindPassword', 'credentialRef', 'credential'])),
	CONSTRAINT "provider_smpp_profiles_revision_positive" CHECK ("provider_smpp_profiles"."revision" >= 1)
);--> statement-breakpoint
ALTER TABLE "provider_smpp_profiles" ADD CONSTRAINT "provider_smpp_profiles_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_smpp_profiles" ADD CONSTRAINT "provider_smpp_profiles_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_smpp_profiles_updated_by_user_id_idx" ON "provider_smpp_profiles" USING btree ("updated_by_user_id");--> statement-breakpoint
CREATE TRIGGER trg_provider_smpp_profiles_updated_at BEFORE UPDATE ON "provider_smpp_profiles"
  FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();--> statement-breakpoint
CREATE TRIGGER trg_provider_smpp_profiles_live_smpp BEFORE INSERT OR UPDATE ON "provider_smpp_profiles"
  FOR EACH ROW EXECUTE FUNCTION fn_provider_smpp_child_guard();--> statement-breakpoint
CREATE FUNCTION fn_provider_smpp_profiles_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 1 THEN
      RAISE EXCEPTION 'provider_smpp_profiles revision starts at one'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_smpp_profiles_revision_advances';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'provider_smpp_profiles provider and creation time are immutable'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_smpp_profiles_immutable';
  END IF;
  IF NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'provider_smpp_profiles revision must advance by exactly one'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_smpp_profiles_revision_advances';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER trg_provider_smpp_profiles_guard BEFORE INSERT OR UPDATE ON "provider_smpp_profiles"
  FOR EACH ROW EXECUTE FUNCTION fn_provider_smpp_profiles_guard();--> statement-breakpoint
CREATE TRIGGER trg_provider_smpp_profiles_configuration_changed
  AFTER INSERT OR UPDATE ON "provider_smpp_profiles"
  FOR EACH STATEMENT EXECUTE FUNCTION fn_provider_configuration_changed();--> statement-breakpoint
ALTER TABLE "provider_smpp_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "provider_smpp_profiles" FROM PUBLIC;--> statement-breakpoint
CREATE POLICY provider_smpp_profiles_platform_read ON "provider_smpp_profiles" FOR SELECT TO acc_app
  USING (app_has_platform_scope());--> statement-breakpoint
CREATE POLICY provider_smpp_profiles_platform_insert ON "provider_smpp_profiles" FOR INSERT TO acc_app
  WITH CHECK (app_has_platform_permission('providers.manage'));--> statement-breakpoint
CREATE POLICY provider_smpp_profiles_platform_update ON "provider_smpp_profiles" FOR UPDATE TO acc_app
  USING (app_has_platform_permission('providers.manage'))
  WITH CHECK (app_has_platform_permission('providers.manage'));--> statement-breakpoint
-- No DELETE: a profile goes with its provider's soft deletion. acc_dispatch receives no grant in
-- P1; the session registry's read path is P2 and is reviewed with it.
GRANT SELECT, INSERT, UPDATE ON "provider_smpp_profiles" TO acc_app;--> statement-breakpoint

-- --- 3. provider_credentials ----------------------------------------------------------
-- Envelope grammar (PROVIDER_CREDENTIAL_SEALING.md §2): accpc2.<kid>.<iv:16>.<ct:344>.<tag:22>,
-- base64url without padding. The kid segment must equal kek_id. A plaintext secret, an accpc1
-- envelope or any other text is refused. PostgreSQL caps a regex repetition count at 255, so the
-- 344-character ciphertext is written as two 172-character runs (the same language).
CREATE TABLE "provider_credentials" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"provider_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"kek_id" text NOT NULL,
	"envelope" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "provider_credentials_version_positive" CHECK ("provider_credentials"."version" >= 1),
	CONSTRAINT "provider_credentials_kek_id_format" CHECK ("provider_credentials"."kek_id" ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
	CONSTRAINT "provider_credentials_envelope_format" CHECK ("provider_credentials"."envelope" ~ '^accpc2\.[a-z0-9][a-z0-9_-]{0,31}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{172}[A-Za-z0-9_-]{172}\.[A-Za-z0-9_-]{22}$'),
	CONSTRAINT "provider_credentials_envelope_kid" CHECK (split_part("provider_credentials"."envelope", '.', 2) = "provider_credentials"."kek_id"),
	CONSTRAINT "provider_credentials_status" CHECK ("provider_credentials"."status" IN ('active', 'retired', 'revoked')),
	CONSTRAINT "provider_credentials_retired_at" CHECK (("provider_credentials"."status" = 'active') = ("provider_credentials"."retired_at" IS NULL))
);--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_credentials_provider_version_key" ON "provider_credentials" USING btree ("provider_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_credentials_one_active_key" ON "provider_credentials" USING btree ("provider_id") WHERE "provider_credentials"."status" = 'active';--> statement-breakpoint
CREATE INDEX "provider_credentials_created_by_user_id_idx" ON "provider_credentials" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE TRIGGER trg_provider_credentials_live_smpp BEFORE INSERT ON "provider_credentials"
  FOR EACH ROW EXECUTE FUNCTION fn_provider_smpp_child_guard();--> statement-breakpoint
-- A new row is the provider's next version and starts active. An existing row only moves
-- forward: active -> retired | revoked, retired -> revoked; nothing else changes, so a sealed
-- envelope is never rewritten in place (re-sealing is a new version).
CREATE FUNCTION fn_provider_credentials_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'a provider credential is created active'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'provider_credentials_created_active';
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
CREATE TRIGGER trg_provider_credentials_guard BEFORE INSERT OR UPDATE ON "provider_credentials"
  FOR EACH ROW EXECUTE FUNCTION fn_provider_credentials_guard();--> statement-breakpoint
CREATE TRIGGER trg_provider_credentials_configuration_changed
  AFTER INSERT OR UPDATE ON "provider_credentials"
  FOR EACH STATEMENT EXECUTE FUNCTION fn_provider_configuration_changed();--> statement-breakpoint
ALTER TABLE "provider_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "provider_credentials" FROM PUBLIC;--> statement-breakpoint
-- acc_app: masked status reads at platform scope; writes need providers.credentials.manage.
-- acc_app can WRITE an envelope but never READ one: it holds no SELECT on the envelope column,
-- so neither a query nor INSERT ... RETURNING can return it.
CREATE POLICY provider_credentials_platform_read ON "provider_credentials" FOR SELECT TO acc_app
  USING (app_has_platform_scope());--> statement-breakpoint
CREATE POLICY provider_credentials_platform_insert ON "provider_credentials" FOR INSERT TO acc_app
  WITH CHECK (app_has_platform_permission('providers.credentials.manage'));--> statement-breakpoint
CREATE POLICY provider_credentials_platform_update ON "provider_credentials" FOR UPDATE TO acc_app
  USING (app_has_platform_permission('providers.credentials.manage'))
  WITH CHECK (app_has_platform_permission('providers.credentials.manage'));--> statement-breakpoint
GRANT SELECT ("id", "provider_id", "version", "kek_id", "status", "created_by_user_id", "created_at", "retired_at") ON "provider_credentials" TO acc_app;--> statement-breakpoint
GRANT INSERT ("provider_id", "version", "kek_id", "envelope", "created_by_user_id") ON "provider_credentials" TO acc_app;--> statement-breakpoint
GRANT UPDATE ("status", "retired_at") ON "provider_credentials" TO acc_app;--> statement-breakpoint
-- DBSEC-7: deleting a provider, or moving it off the smpp adapter, revokes its active credential
-- in the same statement, so no caller can leave a live envelope behind. SECURITY DEFINER because
-- the writer holds providers.manage (or platform scope), not providers.credentials.manage, and
-- the credential write policies would otherwise filter the revocation away without an error.
-- The body is one fixed UPDATE keyed on the trigger row: it takes no argument, returns nothing,
-- reads no envelope, and only moves rows forward (fn_provider_credentials_guard still applies).
-- Retired rows stay retired: they are already unreadable, and their retirement time is final.
CREATE FUNCTION fn_providers_revoke_credentials() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.provider_credentials
     SET status = 'revoked', retired_at = pg_catalog.now()
   WHERE provider_id = NEW.id AND status = 'active';
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION fn_providers_revoke_credentials() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER trg_providers_revoke_credentials
  AFTER UPDATE OF deleted_at, adapter_key ON "providers"
  FOR EACH ROW
  WHEN ((OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
     OR (OLD.adapter_key = 'smpp' AND NEW.adapter_key IS DISTINCT FROM 'smpp'))
  EXECUTE FUNCTION fn_providers_revoke_credentials();--> statement-breakpoint

-- --- 4. acc_smpp_credential_owner -----------------------------------------------------
-- Owns app_smpp_bind_credential and nothing else. NOLOGIN, no password, no attribute, no member
-- (db:roles:reconcile enforces and verifies this; it never grants it LOGIN). It may read the
-- columns the lookup needs, and only rows the lookup may return (policies below), so even a
-- replaced function body could not reach a disabled, deleted or non-smpp provider's envelope.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'acc_smpp_credential_owner') THEN
    CREATE ROLE acc_smpp_credential_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
  -- A role that already existed (roles are cluster-wide) is brought to the same attributes.
  -- Any stored authentication secret is cleared by db:roles:reconcile (NOLOGIN already makes
  -- it unusable); the migration names none.
  ALTER ROLE acc_smpp_credential_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
END
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO acc_smpp_credential_owner;--> statement-breakpoint
GRANT SELECT ("id", "adapter_key", "status", "deleted_at") ON "providers" TO acc_smpp_credential_owner;--> statement-breakpoint
GRANT SELECT ("provider_id", "version", "kek_id", "envelope", "status") ON "provider_credentials" TO acc_smpp_credential_owner;--> statement-breakpoint
CREATE POLICY providers_smpp_credential_owner_select ON "providers" FOR SELECT TO acc_smpp_credential_owner
  USING (adapter_key = 'smpp' AND status IN ('active', 'draining') AND deleted_at IS NULL);--> statement-breakpoint
CREATE POLICY provider_credentials_smpp_credential_owner_select ON "provider_credentials" FOR SELECT TO acc_smpp_credential_owner
  USING (status = 'active' AND EXISTS (
    SELECT 1 FROM public.providers p
     WHERE p.id = provider_credentials.provider_id
       AND p.adapter_key = 'smpp'
       AND p.status IN ('active'::public.provider_status, 'draining'::public.provider_status)
       AND p.deleted_at IS NULL));--> statement-breakpoint

-- --- 5. app_smpp_bind_credential(uuid) -------------------------------------------------
-- At most one row: the active envelope of a live (active or draining), non-deleted smpp
-- provider. Every other case — unknown id, NULL, disabled, deleted, another adapter, retired or
-- revoked credential, no credential — returns no row and says nothing about why.
-- search_path is fixed to pg_catalog then pg_temp (pg_temp last, so a caller's temporary table
-- or function can never shadow anything), and every object is schema-qualified.
CREATE FUNCTION public.app_smpp_bind_credential(p_provider_id uuid)
RETURNS TABLE (version integer, kek_id text, envelope text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.version, c.kek_id, c.envelope
    FROM public.provider_credentials c
    JOIN public.providers p ON p.id = c.provider_id
   WHERE c.provider_id = p_provider_id
     AND c.status = 'active'
     AND p.adapter_key = 'smpp'
     AND p.status IN ('active'::public.provider_status, 'draining'::public.provider_status)
     AND p.deleted_at IS NULL
   LIMIT 1
$$;--> statement-breakpoint
-- Ownership moves to the dedicated role. The migration runner must be able to act as that role
-- (a superuser, as in CI and local runs); otherwise this statement fails and nothing applies.
ALTER FUNCTION public.app_smpp_bind_credential(uuid) OWNER TO acc_smpp_credential_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_smpp_bind_credential(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) TO acc_dispatch;--> statement-breakpoint

-- --- 6. providers.credentials.manage ----------------------------------------------------
-- Catalogued as 0018 did for providers.*: platform scope only, attached to alendei_super_admin
-- (the role defined as the whole catalogue) and to no other role. seed.ts upserts the same row.
INSERT INTO permissions (key, domain, action, description, classification, allowed_scope_types) VALUES
  ('providers.credentials.manage', 'providers.credentials', 'manage',
   'Write, rotate and revoke sealed provider bind credentials', 'platform_catalogue', '{platform}')
ON CONFLICT (key) DO NOTHING;--> statement-breakpoint
SELECT set_config('app.provisioning', 'on', true);--> statement-breakpoint
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.org_id IS NULL
  AND r.key = 'alendei_super_admin'
  AND p.key = 'providers.credentials.manage'
ON CONFLICT DO NOTHING;--> statement-breakpoint
SELECT set_config('app.provisioning', 'off', true);
