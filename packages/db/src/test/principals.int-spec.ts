/**
 * Database principals, privileges and RLS coverage, asserted against the
 * catalog and then proven behaviourally (Gate-B security audit, Blocker 2).
 *
 * Catalog assertions say what is configured; the negative controls prove the
 * configuration is what holds the boundary — each one weakens exactly one thing
 * (a policy, a role attribute, table ownership), shows cross-tenant rows become
 * reachable through `acc_app`, and restores it. A suite that stayed green with
 * the control removed would prove nothing.
 *
 * FORCE ROW LEVEL SECURITY — decision. It is deliberately **not** enabled. FORCE
 * only changes anything for a table *owner* that is not a superuser; the
 * owner here is the schema/migration principal, which must stay exempt so
 * retention, test teardown and seeding can work (and a superuser owner ignores
 * FORCE anyway). What FORCE would protect against — an application principal
 * owning a table — is instead made impossible to deploy unnoticed: this suite
 * asserts no application principal owns, or is a member of the owner of, any
 * table, and the API refuses to start if its principal does
 * (`assertRlsBoundPrincipal`, exercised below).
 */
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';

import { createDatabase, withTenantTransaction } from '../client';
import { DB_ROLES } from '../constants';
import { assertRlsBoundPrincipal, PrincipalPostureError } from '../principal-guard';
import {
  connect,
  createTenant,
  destroyTenant,
  loadTestEnv,
  type Principals,
  type TenantFixture,
} from './harness';

/** Every table in `public`. A new table fails here until it is classified. */
const TABLES = [
  'api_keys',
  'audit_logs',
  // Phase 8B PR 8B-3a (migration 0068): the shared automation identity — capabilities and the
  // organisation controls; definer-only, no grant, RLS on.
  'automation_capabilities',
  'automation_controls',
  // Phase 8C PR 8C-4 (migration 0065): the journey event inbox; definer-only, no grant, RLS on.
  'automation_events',
  // Phase 7 PR 7-6d-1 (migration 0059): definer-only billing-account operations; no grant, RLS on.
  'billing_account_operations',
  // Phase 7 PR 7-6c (migration 0057): definer-only operator resolutions; no grant, RLS on.
  'billing_unknown_resolutions',
  // Phase 8B PR 8B-3a (migration 0068): the content-free claim row of a running campaign.
  'campaign_dispatch',
  // Phase 8B.1 (migration 0052): campaigns and campaign recipients
  'campaign_recipients',
  'campaigns',
  // Phase 2.1 (migration 0018): the global provider/channel catalogue. No tenant
  // column; RLS admits only a validated platform-scope claim (ADR-013 F-3).
  'channels',
  // Phase 3.1 (migration 0031): tenant content tables
  'consent_events',
  'contact_identities',
  'contacts',
  // Phase 7 PR 7-1 (migration 0050): billing accounts and the partitioned ledger parent. No
  // application role holds any privilege on them (pinned in phase7_1-ledger); RLS is on with no
  // policy. The monthly partitions are not listed (they are their parent's), but each must have
  // RLS enabled too, which the RLS assertion below covers.
  'credit_accounts',
  // Phase 7 PR 7-2 (migration 0051): the pricing catalogue (acc_app only under a validated
  // platform-scope claim) and the definer-only pricing evaluations.
  'customer_pricing_assignments',
  'idempotency_keys',
  // Phase 8C PR 8C-4 (migration 0065): the platform event-capture switch (singleton, created
  // off); no grant, RLS on — only the definer capture functions and the owner read it.
  'journey_event_capture',
  // Phase 8C PR 8C-2 (migration 0063): executions, their claim queue and step history, triggers.
  'journey_execution_queue',
  'journey_execution_steps',
  'journey_executions',
  'journey_triggers',
  // Phase 8C PR 8C-1 (migration 0062): journey definitions and versions.
  'journey_versions',
  'journeys',
  // Phase 7 PR 7-5 (migration 0054): the definer-only attempt classification; no grant, RLS on.
  'message_attempt_billing',
  // Phase 3.3 (migration 0033): message orchestrator and dispatch tables
  'message_attempts',
  'message_dispatch_queue',
  'message_events',
  'messages',
  // Phase 4 (migration 0038): organization domains (U12)
  'organization_domains',
  // Phase 3.2 (migration 0032): organization provider assignments
  'organization_provider_assignments',
  'organizations',
  'permissions',
  'pricing_evaluation_components',
  'pricing_evaluations',
  'pricing_plan_versions',
  'pricing_plans',
  'pricing_rules',
  'provider_capabilities',
  // Gate D.3 remediation (migration 0023): the platform circuit policy, one row.
  'provider_circuit_policy',
  // Phase 2.4 (migration 0024): the configuration revision, one row.
  'provider_configuration_revision',
  'provider_cost_rates',
  // SMPP P1 (migration 0071): sealed bind credentials (envelopes only; acc_app writes without
  // read-back, the worker reads through app_smpp_bind_credential) and non-secret SMPP profiles.
  'provider_credentials',
  // Phase 2.3 (migration 0022): append-only health samples, same global posture.
  'provider_health',
  'provider_smpp_profiles',
  'providers',
  'resellers',
  'role_permissions',
  'roles',
  'segments',
  'sessions',
  'suppressions',
  'teams',
  'templates',
  'usage_ledger',
  'user_roles',
  'users',
  'wallets',
  // Phase 5.0 (migration 0044): inbound provider delivery events. Control-plane table: no
  // tenant-facing principal holds any privilege on it (pinned in phase5_0-delivery-schema).
  'webhook_events',
  'workspaces',
  'ws_tickets',
].sort();

/**
 * The complete intended table-privilege map, per principal. Anything else is a
 * defect. Migration `0025` (ADR-015 R-2, R-3, R-4) moved UPDATE on the tenancy
 * and identity tables from table level to named columns (`EXPECTED_COLUMN_GRANTS`)
 * and removed `acc_app`'s INSERT on sessions, DELETE on teams and
 * idempotency_keys, and UPDATE on user_roles and role_permissions.
 */
const EXPECTED_GRANTS: Record<string, Record<string, string>> = {
  acc_app: {
    api_keys: 'INSERT,SELECT',
    audit_logs: 'INSERT,SELECT',
    // Phase 8B-3a (0068): acc_app creates and removes a running campaign's claim row.
    campaign_dispatch: 'DELETE,INSERT,SELECT',
    campaign_recipients: 'INSERT,SELECT,UPDATE',
    campaigns: 'INSERT,SELECT,UPDATE',
    // Phase 2.1: the channel catalogue is read-only (seeded by migration); a
    // provider is never deleted; its capability set is replaced as a whole.
    channels: 'SELECT',
    consent_events: 'INSERT,SELECT',
    contact_identities: 'INSERT,SELECT,UPDATE',
    contacts: 'INSERT,SELECT,UPDATE',
    // Phase 7 PR 7-6a (0055, D-76-2): tenant reads of the billing accounts and the ledger
    // parent, under organization-scoped RLS SELECT policies. No write privilege; the
    // ledger partitions carry no grant.
    credit_accounts: 'SELECT',
    // Phase 7 PR 7-2: append-only; platform scope only (RLS).
    customer_pricing_assignments: 'INSERT,SELECT',
    idempotency_keys: 'INSERT,SELECT',
    // Phase 8C PR 8C-2 (0063): the queue row goes when its execution ends; history is
    // append-only (no UPDATE; the guard trigger also refuses it).
    journey_execution_queue: 'DELETE,INSERT,SELECT,UPDATE',
    journey_execution_steps: 'INSERT,SELECT',
    journey_executions: 'INSERT,SELECT,UPDATE',
    journey_triggers: 'INSERT,SELECT,UPDATE',
    journey_versions: 'INSERT,SELECT,UPDATE',
    journeys: 'INSERT,SELECT,UPDATE',
    message_attempts: 'INSERT,SELECT,UPDATE',
    message_dispatch_queue: 'DELETE,INSERT,SELECT,UPDATE',
    message_events: 'INSERT,SELECT',
    messages: 'INSERT,SELECT,UPDATE',
    organization_domains: 'DELETE,INSERT,SELECT,UPDATE',
    organization_provider_assignments: 'INSERT,SELECT,UPDATE',
    organizations: 'INSERT,SELECT',
    permissions: 'SELECT',
    // Phase 7 PR 7-2: the pricing catalogue, platform scope only (RLS). A version is updated
    // only to activate it; a draft's rules are replaced; nothing is ever deleted otherwise.
    // pricing_evaluations and pricing_evaluation_components carry no grant at all.
    pricing_plan_versions: 'INSERT,SELECT,UPDATE',
    pricing_plans: 'INSERT,SELECT',
    pricing_rules: 'DELETE,INSERT,SELECT',
    provider_capabilities: 'DELETE,INSERT,SELECT,UPDATE',
    // Gate D.3 remediation: seeded by migration, read and replaced, never added or removed.
    provider_circuit_policy: 'SELECT,UPDATE',
    // Phase 2.4: bumped by triggers in the writer's transaction; never added or removed.
    provider_configuration_revision: 'SELECT,UPDATE',
    // Phase 2.3: samples are appended, never changed or removed.
    provider_health: 'INSERT,SELECT',
    // Phase 7 PR 7-2: append-only.
    provider_cost_rates: 'INSERT,SELECT',
    // SMPP P1 (0071): platform scope; written with providers.manage; no DELETE.
    provider_smpp_profiles: 'INSERT,SELECT,UPDATE',
    providers: 'INSERT,SELECT,UPDATE',
    resellers: 'INSERT,SELECT',
    role_permissions: 'DELETE,INSERT,SELECT',
    roles: 'DELETE,INSERT,SELECT',
    segments: 'INSERT,SELECT,UPDATE',
    sessions: 'SELECT',
    suppressions: 'INSERT,SELECT,UPDATE',
    teams: 'INSERT,SELECT',
    templates: 'INSERT,SELECT,UPDATE',
    usage_ledger: 'SELECT',
    user_roles: 'DELETE,INSERT,SELECT',
    users: 'INSERT,SELECT',
    wallets: 'SELECT',
    workspaces: 'INSERT,SELECT',
    ws_tickets: 'INSERT,SELECT',
  },
  acc_auth: {
    api_keys: 'SELECT',
    audit_logs: 'INSERT',
    organization_domains: 'SELECT',
    organizations: 'SELECT',
    permissions: 'SELECT',
    resellers: 'SELECT',
    role_permissions: 'SELECT',
    roles: 'SELECT',
    sessions: 'INSERT,SELECT',
    teams: 'SELECT',
    user_roles: 'SELECT',
    users: 'SELECT',
    workspaces: 'SELECT',
    ws_tickets: 'SELECT',
  },
  // SELECT on audit_logs is granted for the planned SIEM projection, but no RLS
  // policy targets acc_relay, so it reads zero rows today (asserted below).
  acc_relay: {
    audit_logs: 'SELECT',
  },
};

/**
 * The complete intended column-level privilege map (migration `0025`): every
 * privilege a principal holds on a column without holding it on the table.
 * Only UPDATE is narrowed by column — INSERT stays table-level because Drizzle
 * names every column in an INSERT (`DATABASE.md` §2). A credential column
 * (`email`, `password_hash`, `mfa_*`), a tenant key (`org_id`, `workspace_id`,
 * `user_id`), `slug`, or a session's `expires_at` appearing here is a defect.
 */
const EXPECTED_COLUMN_GRANTS: Record<string, Record<string, Record<string, string[]>>> = {
  acc_app: {
    api_keys: { UPDATE: ['revoked_at', 'revoked_reason', 'updated_at'] },
    idempotency_keys: {
      UPDATE: [
        'actor_api_key_id',
        'actor_user_id',
        'completed_at',
        'correlation_id',
        'expires_at',
        'failure_reason',
        'request_hash',
        'response_snapshot',
        'response_status_code',
        'status',
      ],
    },
    // SMPP P1 (0071): column grants only. The envelope may be inserted but never selected,
    // so no statement acc_app runs can return it; only status and retirement time change.
    provider_credentials: {
      INSERT: ['created_by_user_id', 'envelope', 'kek_id', 'provider_id', 'version'],
      SELECT: [
        'created_at',
        'created_by_user_id',
        'id',
        'kek_id',
        'provider_id',
        'retired_at',
        'status',
        'version',
      ],
      UPDATE: ['retired_at', 'status'],
    },
    organizations: {
      UPDATE: [
        'billing_mode',
        'billing_policy',
        'brand_config',
        'gstin',
        'legal_name',
        'name',
        'reseller_id',
        'status',
        'status_changed_at',
        'status_reason',
      ],
    },
    resellers: {
      UPDATE: [
        'brand_config',
        'default_markup_pct',
        'domain',
        'is_platform_default',
        'name',
        'status',
      ],
    },
    roles: { UPDATE: ['allowed_scope_types', 'description', 'name', 'updated_at'] },
    sessions: { UPDATE: ['revoked_at', 'revoked_reason'] },
    teams: { UPDATE: ['name', 'status'] },
    users: { UPDATE: ['phone', 'status', 'updated_at'] },
    workspaces: { UPDATE: ['name', 'status'] },
  },
  acc_auth: {
    api_keys: { UPDATE: ['last_used_at'] },
    sessions: {
      UPDATE: [
        'family_id',
        'last_used_at',
        'replaced_by_session_id',
        'reuse_detected_at',
        'revoked_at',
        'revoked_reason',
        'rotated_at',
      ],
    },
    users: { UPDATE: ['last_login_at', 'password_hash', 'password_updated_at'] },
    ws_tickets: { UPDATE: ['consumed_at', 'consumed_ip'] },
  },
  acc_relay: {},
};

describe('database principals and RLS coverage', () => {
  let db: Principals;
  let orgA: TenantFixture;
  let orgB: TenantFixture;

  beforeAll(async () => {
    loadTestEnv();
    db = connect();
    orgA = await createTenant(db.admin, 'prin-a');
    orgB = await createTenant(db.admin, 'prin-b');
  }, 60_000);

  afterAll(async () => {
    await destroyTenant(db.admin, orgA);
    await destroyTenant(db.admin, orgB);
    await db.close();
  }, 60_000);

  const principals = Object.values(DB_ROLES);

  // ===========================================================================
  describe('catalog', () => {
    it('every table in public is classified, and every one has RLS enabled', async () => {
      const { rows } = await db.admin.execute<{ relname: string; rls: boolean; part: boolean }>(sql`
        SELECT c.relname, c.relrowsecurity AS rls, c.relispartition AS part
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        ORDER BY c.relname`);
      expect(rows.filter((r) => !r.part).map((r) => r.relname)).toEqual(TABLES);
      // Every partition is a usage_ledger month (Phase 7 PR 7-1); partitions are checked for RLS too.
      for (const row of rows.filter((r) => r.part))
        expect(row.relname).toMatch(/^usage_ledger_p\d{6}$/);
      for (const row of rows) expect(`${row.relname}:${row.rls}`).toBe(`${row.relname}:true`);
    });

    it('FORCE is not relied on: no table is owned by, or by a role granted to, an application principal', async () => {
      const { rows } = await db.admin.execute<{ relname: string; owner: string }>(sql`
        SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`);
      for (const row of rows) {
        for (const principal of principals) {
          const { rows: member } = await db.admin.execute<{ m: boolean }>(
            sql`SELECT pg_has_role(${principal}, ${row.owner}, 'MEMBER') AS m`,
          );
          expect(`${row.relname}/${principal}:${member[0]!.m}`).toBe(
            `${row.relname}/${principal}:false`,
          );
        }
      }
    });

    it('each application principal is LOGIN, not superuser, not BYPASSRLS, and holds no role-management attribute', async () => {
      const { rows } = await db.admin.execute<Record<string, unknown>>(sql`
        SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
        FROM pg_roles WHERE rolname IN ('acc_app', 'acc_auth', 'acc_relay') ORDER BY rolname`);
      expect(rows.map((r) => r.rolname)).toEqual(['acc_app', 'acc_auth', 'acc_relay']);
      for (const row of rows) {
        expect(row).toEqual({
          rolname: row.rolname,
          rolcanlogin: true,
          rolsuper: false,
          rolbypassrls: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolreplication: false,
        });
      }
    });

    it('no application principal is a member of any role, and none is granted to another', async () => {
      const { rows } = await db.admin.execute<{ member: string; role: string }>(sql`
        SELECT m.rolname AS member, r.rolname AS role
        FROM pg_auth_members am
        JOIN pg_roles m ON m.oid = am.member
        JOIN pg_roles r ON r.oid = am.roleid
        WHERE m.rolname IN ('acc_app', 'acc_auth', 'acc_relay')
           OR r.rolname IN ('acc_app', 'acc_auth', 'acc_relay')`);
      expect(rows).toEqual([]);
    });

    it('each principal holds exactly its intended table privileges and nothing else', async () => {
      const { rows } = await db.admin.execute<{
        grantee: string;
        table_name: string;
        privs: string;
      }>(sql`
        SELECT grantee, table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs
        FROM information_schema.role_table_grants
        WHERE grantee IN ('acc_app', 'acc_auth', 'acc_relay') AND table_schema = 'public'
        GROUP BY grantee, table_name`);
      const actual: Record<string, Record<string, string>> = {
        acc_app: {},
        acc_auth: {},
        acc_relay: {},
      };
      for (const row of rows) actual[row.grantee]![row.table_name] = row.privs;
      expect(actual).toEqual(EXPECTED_GRANTS);
    });

    it('each principal holds exactly its intended column-level privileges and nothing else', async () => {
      // Column privileges a principal holds without holding the same privilege
      // on the table — the narrowed grants of migration 0025, and nothing else.
      const { rows } = await db.admin.execute<{
        grantee: string;
        table_name: string;
        privilege_type: string;
        columns: string[];
      }>(sql`
        SELECT grantee, table_name, privilege_type,
               array_agg(column_name::text ORDER BY column_name COLLATE "C") AS columns
        FROM information_schema.column_privileges
        WHERE grantee IN ('acc_app', 'acc_auth', 'acc_relay') AND table_schema = 'public'
          AND (grantee, table_name, privilege_type) NOT IN (
            SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
            WHERE table_schema = 'public')
        GROUP BY grantee, table_name, privilege_type`);
      const actual: Record<string, Record<string, Record<string, string[]>>> = {
        acc_app: {},
        acc_auth: {},
        acc_relay: {},
      };
      for (const row of rows) {
        (actual[row.grantee]![row.table_name] ??= {})[row.privilege_type] = row.columns;
      }
      expect(actual).toEqual(EXPECTED_COLUMN_GRANTS);
    });

    it('no principal holds TRUNCATE or CREATE on the schema', async () => {
      const { rows: truncate } = await db.admin.execute(sql`
        SELECT 1 FROM information_schema.role_table_grants
        WHERE grantee IN ('acc_app', 'acc_auth', 'acc_relay') AND privilege_type = 'TRUNCATE'`);
      expect(truncate).toEqual([]);
      for (const principal of principals) {
        const { rows } = await db.admin.execute<{ c: boolean }>(
          sql`SELECT has_schema_privilege(${principal}, 'public', 'CREATE') AS c`,
        );
        expect(`${principal}:${rows[0]!.c}`).toBe(`${principal}:false`);
      }
    });

    it('acc_relay reads zero audit rows: no RLS policy targets it', async () => {
      const { rows: policies } = await db.admin.execute(
        sql`SELECT 1 FROM pg_policies WHERE 'acc_relay' = ANY(roles)`,
      );
      expect(policies).toEqual([]);
      const relay = new Pool({ connectionString: process.env.DATABASE_RELAY_URL!, max: 1 });
      try {
        const { rows } = await relay.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM audit_logs',
        );
        expect(rows[0]!.n).toBe('0');
        await expect(relay.query('SELECT 1 FROM users LIMIT 1')).rejects.toThrow(
          /permission denied/,
        );
      } finally {
        await relay.end();
      }
    });

    it('no security-definer function is owned by an application principal or executable by PUBLIC', async () => {
      const { rows } = await db.admin.execute<{
        proname: string;
        owner: string;
        public_exec: boolean;
      }>(sql`
        SELECT p.proname, pg_get_userbyid(p.proowner) AS owner,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
          AND p.prorettype <> 'trigger'::regtype`);
      for (const row of rows) {
        expect(principals).not.toContain(row.owner);
      }
      // The two lookups that disclose tenancy facts are not callable by PUBLIC.
      const byName = new Map(rows.map((r) => [r.proname, r.public_exec]));
      expect(byName.get('app_org_reseller')).toBe(false);
      expect(byName.get('app_session_bypasses_rls')).toBe(false);
      // ADR-015 R-7 (migration 0027): the tenant-content helper — acc_app only.
      expect(byName.get('app_content_context_valid')).toBe(false);
    });

    it('app_content_context_valid() is executable by acc_app and by no other principal (ADR-015 R-7)', async () => {
      const { rows } = await db.admin.execute<{ grantee: string; can: boolean }>(sql`
        SELECT g.grantee, has_function_privilege(g.grantee, 'public.app_content_context_valid()', 'EXECUTE') AS can
        FROM (VALUES ('public'), ('acc_app'), ('acc_auth'), ('acc_relay')) AS g(grantee)
        ORDER BY g.grantee`);
      expect(rows.map((r) => `${r.grantee}:${r.can}`)).toEqual([
        'acc_app:true',
        'acc_auth:false',
        'acc_relay:false',
        'public:false',
      ]);
    });
  });

  // ===========================================================================
  describe('no privilege path out of the application principals', () => {
    const loginPrincipals = ['acc_app', 'acc_auth', 'acc_relay'] as const;
    it.each(loginPrincipals)(
      '%s cannot SET ROLE to the owner or to another application principal',
      async (principal) => {
        const url =
          principal === 'acc_app'
            ? process.env.DATABASE_URL!
            : principal === 'acc_auth'
              ? process.env.DATABASE_AUTH_URL!
              : process.env.DATABASE_RELAY_URL!;
        const pool = new Pool({ connectionString: url, max: 1 });
        try {
          const { rows } = await db.admin.execute<{ owner: string }>(
            sql`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'public.users'::regclass`,
          );
          const targets = [rows[0]!.owner, ...principals.filter((p) => p !== principal)];
          for (const target of targets) {
            await expect(pool.query(`SET ROLE ${target}`)).rejects.toThrow(/permission denied/);
            await expect(pool.query(`SET SESSION AUTHORIZATION ${target}`)).rejects.toThrow(
              /permission denied/,
            );
          }
        } finally {
          await pool.end();
        }
      },
    );
  });

  // ===========================================================================
  describe('start-up posture guard (assertRlsBoundPrincipal)', () => {
    it('accepts acc_app and acc_auth as configured', async () => {
      for (const url of [process.env.DATABASE_URL!, process.env.DATABASE_AUTH_URL!]) {
        const pool = new Pool({ connectionString: url, max: 1 });
        try {
          await expect(assertRlsBoundPrincipal(pool, 'test')).resolves.toMatchObject({
            superuser: false,
            bypassRls: false,
            ownedTables: [],
            memberOf: [],
          });
        } finally {
          await pool.end();
        }
      }
    });

    it('refuses the schema owner — the misconfiguration of pointing DATABASE_URL at it', async () => {
      await expect(assertRlsBoundPrincipal(db.adminPool, 'test')).rejects.toBeInstanceOf(
        PrincipalPostureError,
      );
    });

    it('refuses acc_app the moment it gains BYPASSRLS', async () => {
      const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max: 1 });
      await db.admin.execute(sql`ALTER ROLE acc_app BYPASSRLS`);
      try {
        await expect(assertRlsBoundPrincipal(pool, 'test')).rejects.toThrow(/BYPASSRLS/);
      } finally {
        await db.admin.execute(sql`ALTER ROLE acc_app NOBYPASSRLS`);
        await pool.end();
      }
    });

    it('refuses acc_app the moment it owns a table', async () => {
      const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max: 1 });
      const owner = await currentOwner('teams');
      await db.admin.execute(sql`ALTER TABLE teams OWNER TO acc_app`);
      try {
        await expect(assertRlsBoundPrincipal(pool, 'test')).rejects.toThrow(/owns .*teams/);
      } finally {
        await restoreOwnership('teams', owner);
        await pool.end();
      }
    });
  });

  /**
   * Hands `table` back to `owner` and re-applies exactly the intended grants.
   * Transferring ownership rewrites the ACL — the application principals'
   * grants do not survive a round trip through `OWNER TO acc_app` — so a
   * mutation test that only restored the owner would silently leave the
   * database broken for every later suite.
   */
  async function restoreOwnership(table: string, owner: string): Promise<void> {
    await db.admin.execute(sql.raw(`ALTER TABLE ${table} OWNER TO ${owner}`));
    for (const [principal, grants] of Object.entries(EXPECTED_GRANTS)) {
      await db.admin.execute(sql.raw(`REVOKE ALL ON ${table} FROM ${principal}`));
      const privileges = grants[table];
      if (privileges) {
        await db.admin.execute(
          sql.raw(`GRANT ${privileges.split(',').join(', ')} ON ${table} TO ${principal}`),
        );
      }
      for (const [privilege, columns] of Object.entries(
        EXPECTED_COLUMN_GRANTS[principal]?.[table] ?? {},
      )) {
        await db.admin.execute(
          sql.raw(`GRANT ${privilege} (${columns.join(', ')}) ON ${table} TO ${principal}`),
        );
      }
    }
  }

  async function currentOwner(table: string): Promise<string> {
    const { rows } = await db.admin.execute<{ owner: string }>(
      sql`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = ${`public.${table}`}::regclass`,
    );
    return rows[0]!.owner;
  }

  // ===========================================================================
  describe('negative controls — each weakened control really does open the boundary', () => {
    /** Organization B rows visible to Organization A's `acc_app` context, per table. */
    const leakedFrom = async (table: string, column: string): Promise<number> => {
      const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max: 1 });
      try {
        return await withTenantTransaction(
          createDatabase(pool),
          { orgId: orgA.orgId, userId: orgA.userId },
          async (tx) => {
            const { rows } = await tx.execute<{ n: string }>(
              sql.raw(`SELECT count(*)::text AS n FROM ${table} WHERE ${column} = '${orgB.orgId}'`),
            );
            return Number(rows[0]!.n);
          },
        );
      } finally {
        await pool.end();
      }
    };

    /**
     * Every acc_app SELECT-capable policy on a tenant-scoped table: baseline
     * sees nothing of Organization B; the policy's USING clause replaced by
     * `true` exposes Organization B; restoring it closes the boundary again.
     */
    const POLICIES: readonly { table: string; policy: string; column: string }[] = [
      { table: 'organizations', policy: 'organizations_select', column: 'id' },
      { table: 'workspaces', policy: 'workspaces_tenant', column: 'org_id' },
      { table: 'teams', policy: 'teams_tenant', column: 'org_id' },
      { table: 'api_keys', policy: 'api_keys_tenant', column: 'org_id' },
      { table: 'roles', policy: 'roles_select', column: 'org_id' },
      { table: 'user_roles', policy: 'user_roles_tenant', column: 'org_id' },
    ];

    it.each(POLICIES)('$policy is load-bearing for $table', async ({ table, policy, column }) => {
      expect(await leakedFrom(table, column)).toBe(0);
      const { rows } = await db.admin.execute<{ qual: string }>(
        sql`SELECT qual FROM pg_policies WHERE tablename = ${table} AND policyname = ${policy}`,
      );
      const original = rows[0]!.qual;
      await db.admin.execute(sql.raw(`ALTER POLICY ${policy} ON ${table} USING (true)`));
      try {
        expect(await leakedFrom(table, column)).toBeGreaterThan(0);
      } finally {
        await db.admin.execute(sql.raw(`ALTER POLICY ${policy} ON ${table} USING (${original})`));
      }
      expect(await leakedFrom(table, column)).toBe(0);
    });

    it('resellers_select is load-bearing: Organization A cannot see Organization B’s reseller', async () => {
      const visible = async (): Promise<number> => {
        const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max: 1 });
        try {
          return await withTenantTransaction(
            createDatabase(pool),
            { orgId: orgA.orgId, userId: orgA.userId },
            async (tx) => {
              const { rows } = await tx.execute<{ n: string }>(
                sql`SELECT count(*)::text AS n FROM resellers WHERE id = ${orgB.resellerId}`,
              );
              return Number(rows[0]!.n);
            },
          );
        } finally {
          await pool.end();
        }
      };
      expect(await visible()).toBe(0);
      const { rows } = await db.admin.execute<{ qual: string }>(
        sql`SELECT qual FROM pg_policies WHERE policyname = 'resellers_select'`,
      );
      await db.admin.execute(sql`ALTER POLICY resellers_select ON resellers USING (true)`);
      try {
        expect(await visible()).toBe(1);
      } finally {
        await db.admin.execute(
          sql.raw(`ALTER POLICY resellers_select ON resellers USING (${rows[0]!.qual})`),
        );
      }
      expect(await visible()).toBe(0);
    });

    it('role_permissions_select is load-bearing', async () => {
      await db.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.provisioning','on',true)`);
        await tx.execute(sql`
          INSERT INTO role_permissions (role_id, permission_id)
          SELECT ${orgB.roleId}, id FROM permissions WHERE key = 'workspaces.read' ON CONFLICT DO NOTHING`);
      });
      expect(await leakedFrom('role_permissions', 'org_id')).toBe(0);
      const { rows } = await db.admin.execute<{ qual: string }>(
        sql`SELECT qual FROM pg_policies WHERE policyname = 'role_permissions_select'`,
      );
      await db.admin.execute(
        sql`ALTER POLICY role_permissions_select ON role_permissions USING (true)`,
      );
      try {
        expect(await leakedFrom('role_permissions', 'org_id')).toBeGreaterThan(0);
      } finally {
        await db.admin.execute(
          sql.raw(
            `ALTER POLICY role_permissions_select ON role_permissions USING (${rows[0]!.qual})`,
          ),
        );
      }
      expect(await leakedFrom('role_permissions', 'org_id')).toBe(0);
    });

    it('BYPASSRLS on acc_app would open every table — the attribute is load-bearing', async () => {
      expect(await leakedFrom('workspaces', 'org_id')).toBe(0);
      await db.admin.execute(sql`ALTER ROLE acc_app BYPASSRLS`);
      try {
        expect(await leakedFrom('workspaces', 'org_id')).toBeGreaterThan(0);
      } finally {
        await db.admin.execute(sql`ALTER ROLE acc_app NOBYPASSRLS`);
      }
      expect(await leakedFrom('workspaces', 'org_id')).toBe(0);
    });

    it('table ownership by acc_app would exempt it from RLS — ownership is load-bearing', async () => {
      const owner = await currentOwner('teams');
      expect(await leakedFrom('teams', 'org_id')).toBe(0);
      await db.admin.execute(sql`ALTER TABLE teams OWNER TO acc_app`);
      try {
        expect(await leakedFrom('teams', 'org_id')).toBeGreaterThan(0);
      } finally {
        await restoreOwnership('teams', owner);
      }
      expect(await leakedFrom('teams', 'org_id')).toBe(0);
    });

    it('organization_domains_auth_read is load-bearing: acc_auth cannot read unverified domain challenge tokens', async () => {
      const domainId = uuidv7();
      const testToken = `acc-domain-verification=${uuidv7()}`;
      await db.admin.execute(sql`
        INSERT INTO organization_domains (id, org_id, domain, domain_type, status, verification_method, verification_value, verification_status)
        VALUES (${domainId}, ${orgA.orgId}, 'pending.testbrand.com', 'custom', 'pending_verification', 'dns_txt', ${testToken}, 'pending')
      `);

      const authPool = new Pool({ connectionString: process.env.DATABASE_AUTH_URL!, max: 1 });
      try {
        // Query as acc_auth
        const { rows } = await authPool.query<{ verification_value: string }>(
          'SELECT verification_value FROM organization_domains WHERE id = $1',
          [domainId],
        );
        // Under RLS, unverified pending domains are strictly invisible to acc_auth
        expect(rows.length).toBe(0);

        // Weakened policy exposes the verification token to acc_auth
        await db.admin.execute(
          sql`ALTER POLICY organization_domains_auth_read ON organization_domains USING (true)`,
        );
        const { rows: leaked } = await authPool.query<{ verification_value: string }>(
          'SELECT verification_value FROM organization_domains WHERE id = $1',
          [domainId],
        );
        expect(leaked.length).toBe(1);
        expect(leaked[0]!.verification_value).toBe(testToken);
      } finally {
        await db.admin.execute(
          sql`ALTER POLICY organization_domains_auth_read ON organization_domains USING (status = 'active' AND verification_status = 'verified')`,
        );
        await db.admin.execute(sql`DELETE FROM organization_domains WHERE id = ${domainId}`);
        await authPool.end();
      }
    });

    it('with no tenant context at all, acc_app sees no tenant row in any table', async () => {
      const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max: 1 });
      try {
        await withTenantTransaction(createDatabase(pool), {}, async (tx) => {
          for (const table of [
            'organizations',
            'workspaces',
            'teams',
            'api_keys',
            'ws_tickets',
            'idempotency_keys',
            'user_roles',
            'audit_logs',
            'sessions',
            'users',
          ]) {
            const { rows } = await tx.execute<{ n: string }>(
              sql.raw(`SELECT count(*)::text AS n FROM ${table}`),
            );
            expect(`${table}:${rows[0]!.n}`).toBe(`${table}:0`);
          }
        });
      } finally {
        await pool.end();
      }
    });
  });
});
