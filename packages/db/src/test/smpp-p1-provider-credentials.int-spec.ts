/**
 * SMPP P1 (migration 0071; CTO authorisation 04-Dec-2026; ADR-017 amendment §2.1–§2.3): the
 * database security model of stored provider bind credentials, pinned against a real database.
 *
 * - provider_credentials stores fixed-length accpc2 envelopes only; rows only move forward.
 * - acc_app writes envelopes at platform scope with providers.credentials.manage and can never
 *   read one back (no SELECT on the envelope column, so no RETURNING either).
 * - No application principal holds a table privilege on the envelope; it is reached only through
 *   app_smpp_bind_credential(uuid), a SECURITY DEFINER function owned by the dedicated NOLOGIN
 *   role acc_smpp_credential_owner, with a fixed search_path, executable by acc_smpp_session
 *   alone (0071 granted it to acc_dispatch; 0072 moved it, threat-model finding F-3),
 *   returning the active envelope of a live (active or draining), non-deleted smpp provider and
 *   nothing in any other case.
 * - The lookup is separate from claim fencing: it takes no claim or message and reads no
 *   message table.
 *
 * Envelopes here are syntactically valid placeholders: the database checks the grammar, never
 * the cryptography (AAD isolation is proven in apps/api/test/smpp-p1-credential-store.int-spec.ts).
 */
import { randomBytes } from 'node:crypto';

import { Pool as PgPool, type Pool, type PoolClient } from 'pg';

import {
  connect,
  createTenant,
  destroyTenant,
  loadTestEnv,
  plantPlatformAdmin,
  plantPlatformSupport,
  removeIdentities,
  type Principals,
} from './harness';

const OWNER = 'acc_smpp_credential_owner';
const FN = 'public.app_smpp_bind_credential(uuid)';
const b64 = (n: number, c: string) => c.repeat(n);
const envelopeFor = (kid: string, fill = 'A') =>
  `accpc2.${kid}.${b64(16, fill)}.${b64(344, fill)}.${b64(22, fill)}`;

describe('SMPP P1 (migration 0071): stored provider bind credentials', () => {
  let db: Principals;
  let admin: Pool;
  let app: Pool;
  /** A genuine acc_dispatch login (not SET ROLE from the superuser session). */
  let dispatch: Pool;
  let smsChannel: string;
  let platformAdmin: string;
  let platformSupport: string;
  const providers: string[] = [];
  const label = randomBytes(4).toString('hex');

  /** PostgreSQL names a trigger's or CHECK's constraint in `error.constraint`; surface it. */
  const withConstraint = (error: unknown): Error => {
    const e = error as { message?: string; constraint?: string };
    return new Error(`[${e.constraint ?? ''}] ${e.message ?? String(error)}`);
  };
  const q = async <R = Record<string, unknown>>(text: string, params: unknown[] = []) => {
    try {
      return (await admin.query(text, params)).rows as R[];
    } catch (error) {
      throw withConstraint(error);
    }
  };

  /** Runs `work` in one transaction on `pool`; rolled back unless `commit`. */
  async function tx<T>(
    pool: Pool,
    work: (c: PoolClient) => Promise<T>,
    options: { commit?: boolean; role?: string; userId?: string } = {},
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (options.role) await client.query(`SET LOCAL ROLE ${options.role}`);
      if (options.userId) {
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [options.userId]);
      }
      const result = await work(client);
      await client.query(options.commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw withConstraint(error);
    } finally {
      client.release();
    }
  }

  async function provider(
    status: 'active' | 'disabled' | 'draining',
    adapterKey = 'smpp',
  ): Promise<string> {
    const [row] = await q<{ id: string }>(
      `INSERT INTO providers (channel_id, name, adapter_key, status) VALUES ($1, $2, $3, $4) RETURNING id`,
      [smsChannel, `p1-${label}-${providers.length}`, adapterKey, status],
    );
    providers.push(row!.id);
    return row!.id;
  }

  async function credential(providerId: string, version: number, kid = 'k2026-12'): Promise<void> {
    await q(
      `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, $2, $3, $4)`,
      [providerId, version, kid, envelopeFor(kid)],
    );
  }

  /**
   * The lookup as the P2 session registry will call it: as acc_smpp_session (0072, F-3). That
   * principal is NOLOGIN until P2, so it is assumed with SET LOCAL ROLE from the superuser
   * session; the function runs as its owner either way, and no owner check reads session_user.
   */
  const lookup = (providerId: string | null) =>
    tx(
      admin,
      async (c) => (await c.query(`SELECT * FROM app_smpp_bind_credential($1)`, [providerId])).rows,
      { role: 'acc_smpp_session' },
    );

  beforeAll(async () => {
    loadTestEnv();
    db = connect();
    admin = db.adminPool;
    app = db.appPool;
    // The API derives the dispatch connection the same way (database.module.ts resolveDispatchUrl).
    const url = new URL(process.env.DATABASE_DISPATCH_URL ?? process.env.DATABASE_URL!);
    if (!process.env.DATABASE_DISPATCH_URL) {
      const password = process.env.DATABASE_DISPATCH_PASSWORD;
      if (!password) throw new Error('DATABASE_DISPATCH_PASSWORD must be set to run this suite');
      url.username = 'acc_dispatch';
      url.password = password;
    }
    dispatch = new PgPool({
      connectionString: url.toString(),
      max: 2,
      application_name: 'acc-test-p1-dispatch',
    });
    smsChannel = (await q<{ id: string }>(`SELECT id FROM channels WHERE code = 'sms'`))[0]!.id;
    platformAdmin = await plantPlatformAdmin(db.admin, `p1cred-admin-${label}`);
    platformSupport = await plantPlatformSupport(db.admin, `p1cred-support-${label}`);
  }, 60_000);

  afterAll(async () => {
    if (providers.length > 0) {
      await q(`DELETE FROM provider_credentials WHERE provider_id = ANY($1::uuid[])`, [providers]);
      await q(`DELETE FROM provider_smpp_profiles WHERE provider_id = ANY($1::uuid[])`, [
        providers,
      ]);
      await q(`DELETE FROM providers WHERE id = ANY($1::uuid[])`, [providers]);
    }
    await removeIdentities(db.admin, [platformAdmin, platformSupport]);
    await dispatch.end();
    await db.close();
  }, 60_000);

  // ===========================================================================
  describe('the dedicated owner role and the lookup function', () => {
    it('acc_smpp_credential_owner is NOLOGIN, passwordless, attribute-free and in no membership', async () => {
      expect(
        await q(
          `SELECT rolcanlogin, rolsuper, rolinherit, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
                  rolpassword IS NULL AS no_password,
                  (SELECT count(*)::int FROM pg_auth_members am WHERE am.member = a.oid OR am.roleid = a.oid) AS memberships
             FROM pg_authid a WHERE rolname = $1`,
          [OWNER],
        ),
      ).toEqual([
        {
          rolcanlogin: false,
          rolsuper: false,
          rolinherit: false,
          rolbypassrls: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolreplication: false,
          no_password: true,
          memberships: 0,
        },
      ]);
    });

    it('the owner holds exactly the columns the lookup reads, and owns exactly one object: the lookup', async () => {
      expect(
        await q(
          `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs
             FROM information_schema.role_table_grants WHERE grantee = $1 GROUP BY table_name`,
          [OWNER],
        ),
      ).toEqual([]);
      const columns = await q<{ t: string; p: string; cols: string }>(
        `SELECT table_name AS t, privilege_type AS p, string_agg(column_name, ',' ORDER BY column_name) AS cols
           FROM information_schema.column_privileges WHERE grantee = $1 GROUP BY 1, 2 ORDER BY 1, 2`,
        [OWNER],
      );
      expect(columns).toEqual([
        {
          t: 'provider_credentials',
          p: 'SELECT',
          cols: 'envelope,kek_id,provider_id,status,version',
        },
        { t: 'providers', p: 'SELECT', cols: 'adapter_key,deleted_at,id,status' },
      ]);
      const owned = await q<{ kind: string; name: string }>(
        `SELECT 'function' AS kind, p.oid::regprocedure::text AS name FROM pg_proc p WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = $1)
         UNION ALL
         SELECT 'relation', c.relname FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
        [OWNER],
      );
      expect(owned).toEqual([{ kind: 'function', name: 'app_smpp_bind_credential(uuid)' }]);
    });

    it('the owner reads only live smpp providers and active credential rows (policies)', async () => {
      const policies = await q<{
        tablename: string;
        policyname: string;
        cmd: string;
        qual: string;
      }>(
        `SELECT tablename, policyname, cmd, qual FROM pg_policies WHERE $1 = ANY(roles) ORDER BY tablename`,
        [OWNER],
      );
      // DBSEC-1: the credential policy is a complete barrier on its own, not only the join.
      const credentialQual = policies[0]!.qual.replace(/\s+/g, ' ');
      for (const part of [
        "status = 'active'::text",
        'EXISTS',
        'p.id = provider_credentials.provider_id',
        "p.adapter_key = 'smpp'::text",
        "p.status = ANY (ARRAY['active'::provider_status, 'draining'::provider_status])",
        'p.deleted_at IS NULL',
      ]) {
        expect(credentialQual).toContain(part);
      }
      expect(policies.map(({ qual: _qual, ...rest }) => rest)).toEqual([
        {
          tablename: 'provider_credentials',
          policyname: 'provider_credentials_smpp_credential_owner_select',
          cmd: 'SELECT',
        },
        {
          tablename: 'providers',
          policyname: 'providers_smpp_credential_owner_select',
          cmd: 'SELECT',
        },
      ]);
      expect(policies[1]!.qual).toBe(
        "((adapter_key = 'smpp'::text) AND (status = ANY (ARRAY['active'::provider_status, 'draining'::provider_status])) AND (deleted_at IS NULL))",
      );
    });

    it('as the owner, without the join, credential rows of non-live providers stay invisible (DBSEC-1)', async () => {
      const live = await provider('draining');
      const disabled = await provider('active');
      const sim = await provider('active', 'simulator');
      await credential(live, 1);
      await credential(disabled, 1);
      await q(`UPDATE providers SET status = 'disabled' WHERE id = $1`, [disabled]);
      // A credential cannot be attached to a simulator; place one there as the table owner would
      // see it if a provider's adapter changed after the credential was written.
      await q(
        `ALTER TABLE provider_credentials DISABLE TRIGGER trg_provider_credentials_live_smpp`,
      );
      try {
        await credential(sim, 1);
      } finally {
        await q(
          `ALTER TABLE provider_credentials ENABLE TRIGGER trg_provider_credentials_live_smpp`,
        );
      }
      const seen = await tx(
        admin,
        async (c) =>
          (
            await c.query(
              `SELECT provider_id FROM provider_credentials WHERE provider_id = ANY($1::uuid[])`,
              [[live, disabled, sim]],
            )
          ).rows,
        { role: OWNER },
      );
      expect(seen).toEqual([{ provider_id: live }]);
    });

    it('is SECURITY DEFINER, STABLE, STRICT, with search_path fixed to pg_catalog then pg_temp', async () => {
      expect(
        await q(
          `SELECT prosecdef, provolatile, proisstrict, proretset, proconfig, pg_get_userbyid(proowner) AS owner,
                  pg_get_function_result(oid) AS result
             FROM pg_proc WHERE oid = $1::regprocedure`,
          [FN],
        ),
      ).toEqual([
        {
          prosecdef: true,
          provolatile: 's',
          proisstrict: true,
          proretset: true,
          proconfig: ['search_path=pg_catalog, pg_temp'],
          owner: OWNER,
          result: 'TABLE(version integer, kek_id text, envelope text)',
        },
      ]);
    });

    it('every object in its body is schema-qualified, and it names no claim, message or attempt', async () => {
      const [{ src }] = await q<{ src: string }>(
        `SELECT prosrc AS src FROM pg_proc WHERE oid = $1::regprocedure`,
        [FN],
      );
      expect(src).toMatch(/FROM public\.provider_credentials c/);
      expect(src).toMatch(/JOIN public\.providers p/);
      expect(src).toMatch(/'active'::public\.provider_status/);
      expect(src).not.toMatch(/\bFROM\s+(?!public\.)\w+|\bJOIN\s+(?!public\.)\w+/i);
      expect(src).not.toMatch(/claim|message|attempt|dispatch/i);
    });

    it('EXECUTE: acc_smpp_session only — not PUBLIC, acc_dispatch, acc_app or any other principal (0072, F-3)', async () => {
      const rows = await q<{ grantee: string; can: boolean }>(
        `SELECT g AS grantee, has_function_privilege(g, $1::regprocedure, 'EXECUTE') AS can
           FROM unnest(ARRAY['public', 'acc_app', 'acc_auth', 'acc_relay', 'acc_dispatch', 'acc_delivery', 'acc_journey', 'acc_campaign', 'acc_smpp_session']) g
          ORDER BY g`,
        [FN],
      );
      expect(rows.map((r) => `${r.grantee}:${r.can}`)).toEqual([
        'acc_app:false',
        'acc_auth:false',
        'acc_campaign:false',
        'acc_delivery:false',
        'acc_dispatch:false',
        'acc_journey:false',
        'acc_relay:false',
        'acc_smpp_session:true',
        'public:false',
      ]);
      const acl = await q<{ grantee: string }>(
        `SELECT CASE WHEN a.grantee = 0 THEN 'public' ELSE pg_get_userbyid(a.grantee) END AS grantee
           FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure ORDER BY 1`,
        [FN],
      );
      expect(acl.map((r) => r.grantee)).toEqual([OWNER, 'acc_smpp_session']);
      // A genuine acc_dispatch login is refused outright.
      await expect(
        dispatch.query(`SELECT * FROM app_smpp_bind_credential($1)`, [null]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  // ===========================================================================
  describe('least privilege on the tables', () => {
    it('acc_dispatch holds no privilege on either table and no policy names it there', async () => {
      for (const table of ['provider_credentials', 'provider_smpp_profiles']) {
        for (const privilege of [
          'SELECT',
          'INSERT',
          'UPDATE',
          'DELETE',
          'TRUNCATE',
          'REFERENCES',
        ]) {
          const [{ can }] = await q<{ can: boolean }>(
            `SELECT has_table_privilege('acc_dispatch', $1, $2) OR has_any_column_privilege('acc_dispatch', $1, CASE WHEN $2 IN ('SELECT','INSERT','UPDATE','REFERENCES') THEN $2 ELSE 'SELECT' END) AS can`,
            [table, privilege],
          );
          expect(`${table}/${privilege}:${can}`).toBe(`${table}/${privilege}:false`);
        }
      }
      expect(
        await q(
          `SELECT policyname FROM pg_policies WHERE tablename IN ('provider_credentials', 'provider_smpp_profiles') AND 'acc_dispatch' = ANY(roles)`,
        ),
      ).toEqual([]);
    });

    it('no principal other than acc_app and the owner holds anything on provider_credentials', async () => {
      const holders = await q<{ grantee: string }>(
        `SELECT DISTINCT grantee FROM information_schema.column_privileges WHERE table_name = 'provider_credentials'
         UNION SELECT DISTINCT grantee FROM information_schema.role_table_grants WHERE table_name = 'provider_credentials'
         ORDER BY 1`,
      );
      // The table owner (the migration runner) is implicit and not an application principal.
      const owner = (
        await q<{ o: string }>(
          `SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE relname = 'provider_credentials'`,
        )
      )[0]!.o;
      expect(holders.map((h) => h.grantee).filter((g) => g !== owner)).toEqual(['acc_app', OWNER]);
    });

    it('acc_app may write an envelope but never read one', async () => {
      const can = async (column: string, privilege: string) =>
        (
          await q<{ c: boolean }>(
            `SELECT has_column_privilege('acc_app', 'provider_credentials', $1, $2) AS c`,
            [column, privilege],
          )
        )[0]!.c;
      expect(await can('envelope', 'SELECT')).toBe(false);
      expect(await can('envelope', 'INSERT')).toBe(true);
      expect(await can('envelope', 'UPDATE')).toBe(false);
      expect(await can('kek_id', 'UPDATE')).toBe(false);
      expect(await can('version', 'UPDATE')).toBe(false);
      expect(await can('status', 'UPDATE')).toBe(true);
      const [{ d }] = await q<{ d: boolean }>(
        `SELECT has_table_privilege('acc_app', 'provider_credentials', 'DELETE') AS d`,
      );
      expect(d).toBe(false);
    });
  });

  // ===========================================================================
  describe('app_smpp_bind_credential, called as acc_smpp_session (0072, F-3)', () => {
    it('returns exactly the active envelope of an active or draining smpp provider', async () => {
      const active = await provider('active');
      await credential(active, 1);
      await q(
        `UPDATE provider_credentials SET status = 'retired', retired_at = now() WHERE provider_id = $1`,
        [active],
      );
      await credential(active, 2, 'k2027-01');
      expect(await lookup(active)).toEqual([
        { version: 2, kek_id: 'k2027-01', envelope: envelopeFor('k2027-01') },
      ]);

      const draining = await provider('active');
      await credential(draining, 1);
      await q(`UPDATE providers SET status = 'draining' WHERE id = $1`, [draining]);
      expect(await lookup(draining)).toHaveLength(1);
    });

    it.each([
      [
        'a disabled provider',
        async (id: string) => q(`UPDATE providers SET status = 'disabled' WHERE id = $1`, [id]),
      ],
      [
        'a soft-deleted provider',
        async (id: string) =>
          q(`UPDATE providers SET status = 'disabled', deleted_at = now() WHERE id = $1`, [id]),
      ],
      [
        'a provider moved to another adapter',
        async (id: string) =>
          q(`UPDATE providers SET adapter_key = 'simulator' WHERE id = $1`, [id]),
      ],
      [
        'a revoked credential',
        async (id: string) =>
          q(
            `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1`,
            [id],
          ),
      ],
      [
        'a retired credential with no successor',
        async (id: string) =>
          q(
            `UPDATE provider_credentials SET status = 'retired', retired_at = now() WHERE provider_id = $1`,
            [id],
          ),
      ],
    ])('returns no row for %s', async (_case, change) => {
      const id = await provider('active');
      await credential(id, 1);
      expect(await lookup(id)).toHaveLength(1);
      await change(id);
      expect(await lookup(id)).toEqual([]);
    });

    it('returns no row for an unknown id, NULL, or a provider with no credential', async () => {
      expect(await lookup('0193f2a0-7c1e-7000-8000-00000000dead')).toEqual([]);
      expect(await lookup(null)).toEqual([]);
      expect(await lookup(await provider('active'))).toEqual([]);
    });

    it('is not shadowed by the caller: temporary tables named like its tables change nothing', async () => {
      const live = await provider('active');
      await credential(live, 1);
      const disabled = await provider('disabled');
      await credential(disabled, 1);
      const rows = await tx(
        admin,
        async (c) => {
          await c.query(
            `CREATE TEMP TABLE providers (id uuid, adapter_key text, status text, deleted_at timestamptz)`,
          );
          await c.query(
            `CREATE TEMP TABLE provider_credentials (provider_id uuid, version int, kek_id text, envelope text, status text)`,
          );
          await c.query(`INSERT INTO pg_temp.providers VALUES ($1, 'smpp', 'active', NULL)`, [
            disabled,
          ]);
          await c.query(
            `INSERT INTO pg_temp.provider_credentials VALUES ($1, 9, 'evil', 'attacker', 'active')`,
            [disabled],
          );
          await c.query(`SET LOCAL search_path = pg_temp, public`);
          return {
            disabled: (
              await c.query(`SELECT * FROM public.app_smpp_bind_credential($1)`, [disabled])
            ).rows,
            live: (
              await c.query(`SELECT version, kek_id FROM public.app_smpp_bind_credential($1)`, [
                live,
              ])
            ).rows,
          };
        },
        { role: 'acc_smpp_session' },
      );
      expect(rows).toEqual({ disabled: [], live: [{ version: 1, kek_id: 'k2026-12' }] });
    });

    it('acc_dispatch cannot read the table directly or become the owner; the lookup changes nothing', async () => {
      await expect(
        tx(admin, (c) => c.query(`SELECT envelope FROM provider_credentials LIMIT 1`), {
          role: 'acc_dispatch',
        }),
      ).rejects.toThrow(/permission denied/);
      // Membership, not SET ROLE: the test session is a superuser, which may assume any role.
      expect(
        await q(
          `SELECT pg_has_role('acc_dispatch', $1, 'MEMBER') AS member,
                  pg_has_role('acc_dispatch', $1, 'USAGE') AS usage`,
          [OWNER],
        ),
      ).toEqual([{ member: false, usage: false }]);
      const before = await q(
        `SELECT count(*)::int AS n, max(revision)::text AS r FROM provider_configuration_revision`,
      );
      const id = await provider('active');
      await credential(id, 1);
      const mid = await q(`SELECT max(revision)::text AS r FROM provider_configuration_revision`);
      await lookup(id);
      expect(
        await q(`SELECT max(revision)::text AS r FROM provider_configuration_revision`),
      ).toEqual(mid);
      expect(before).toHaveLength(1);
    });

    it('acc_app cannot execute the lookup', async () => {
      await expect(
        tx(
          app,
          (c) => c.query(`SELECT * FROM app_smpp_bind_credential($1)`, [providers[0] ?? null]),
          { userId: platformAdmin },
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });

  // ===========================================================================
  describe('provider_credentials accepts sealed envelopes only and moves forward only', () => {
    let id: string;
    beforeAll(async () => {
      id = await provider('disabled');
    });
    const insert = (env: string, kid = 'k2026-12', version = 1) =>
      q(
        `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, $2, $3, $4)`,
        [id, version, kid, env],
      );

    it.each([
      ['a plaintext value', 'hunter12'],
      ['an accpc1 envelope', envelopeFor('k2026-12').replace('accpc2', 'accpc1')],
      ['a short ciphertext', `accpc2.k2026-12.${b64(16, 'A')}.${b64(343, 'A')}.${b64(22, 'A')}`],
      ['padding characters', `accpc2.k2026-12.${b64(16, 'A')}.${b64(343, 'A')}=.${b64(22, 'A')}`],
      ['an envelope sealed under another kid', envelopeFor('other-kid')],
    ])('refuses %s', async (_case, envelope) => {
      await expect(insert(envelope)).rejects.toThrow(/provider_credentials_envelope_(format|kid)/);
    });

    it('allows one active version, created active, each version above every earlier one', async () => {
      await insert(envelopeFor('k2026-12'));
      await expect(insert(envelopeFor('k2026-12'), 'k2026-12', 2)).rejects.toThrow(
        /provider_credentials_one_active_key/,
      );
      await q(
        `UPDATE provider_credentials SET status = 'retired', retired_at = now() WHERE provider_id = $1`,
        [id],
      );
      await expect(insert(envelopeFor('k2026-12'), 'k2026-12', 1)).rejects.toThrow(
        /provider_credentials_(provider_version_key|version_advances)/,
      );
      await expect(
        q(
          `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope, status, retired_at) VALUES ($1, 5, 'k2026-12', $2, 'retired', now())`,
          [id, envelopeFor('k2026-12')],
        ),
      ).rejects.toThrow(/provider_credentials_created_active/);
      await insert(envelopeFor('k2026-12'), 'k2026-12', 3);
    });

    it.each([
      ['the envelope', `envelope = '${envelopeFor('k2026-12', 'B')}'`],
      ['the kek id', `kek_id = 'k2099-01', envelope = '${envelopeFor('k2099-01')}'`],
      ['the version', 'version = 99'],
      ['the provider', `provider_id = '${'0'.repeat(8)}-0000-7000-8000-000000000000'`],
    ])('never rewrites %s of a stored row', async (_case, assignment) => {
      // Self-contained: its own provider and stored row, independent of the test above.
      const own = await provider('disabled');
      await credential(own, 1);
      const updated = q(
        `UPDATE provider_credentials SET ${assignment} WHERE provider_id = $1 AND version = 1 RETURNING id`,
        [own],
      );
      await expect(updated).rejects.toThrow(/provider_credentials_immutable|foreign key/);
    });

    it('status moves active → retired → revoked only; revoked is terminal', async () => {
      await expect(
        q(
          `UPDATE provider_credentials SET status = 'active', retired_at = NULL WHERE provider_id = $1 AND version = 1`,
          [id],
        ),
      ).rejects.toThrow(/provider_credentials_status_forward|provider_credentials_one_active_key/);
      await q(
        `UPDATE provider_credentials SET status = 'revoked' WHERE provider_id = $1 AND version = 1`,
        [id],
      );
      await expect(
        q(
          `UPDATE provider_credentials SET status = 'retired' WHERE provider_id = $1 AND version = 1`,
          [id],
        ),
      ).rejects.toThrow(/provider_credentials_status_forward/);
    });

    it('a credential attaches only to a live smpp provider', async () => {
      const sim = await provider('disabled', 'simulator');
      await expect(
        q(
          `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, 1, 'k2026-12', $2)`,
          [sim, envelopeFor('k2026-12')],
        ),
      ).rejects.toThrow(/provider_smpp_child_live_smpp/);
      const gone = await provider('disabled');
      await q(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [gone]);
      await expect(
        q(
          `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, 1, 'k2026-12', $2)`,
          [gone, envelopeFor('k2026-12')],
        ),
      ).rejects.toThrow(/provider_smpp_child_live_smpp/);
    });

    it('a credential change bumps the provider configuration revision (workers reconcile)', async () => {
      const target = await provider('disabled');
      const before = BigInt(
        (
          await q<{ r: string }>(`SELECT revision::text AS r FROM provider_configuration_revision`)
        )[0]!.r,
      );
      await credential(target, 1);
      const after = BigInt(
        (
          await q<{ r: string }>(`SELECT revision::text AS r FROM provider_configuration_revision`)
        )[0]!.r,
      );
      expect(after > before).toBe(true);
    });
  });

  // ===========================================================================
  describe('acc_app row-level security on provider_credentials', () => {
    // Each write names its own session user as the creator (0072, F-4), so what refuses it here
    // is RLS or the live-smpp guard, the layers under test; F-4 itself is pinned in
    // smpp-p1-threat-model.int-spec.ts.
    const write = (userId: string | undefined, providerId: string, returning = 'version') =>
      tx(
        app,
        (c) =>
          c.query(
            `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope, created_by_user_id) VALUES ($1, 1, 'k2026-12', $2, $3) RETURNING ${returning}`,
            [providerId, envelopeFor('k2026-12'), userId ?? null],
          ),
        { userId },
      );

    it('a platform administrator (providers.credentials.manage) may write; RETURNING the envelope is refused', async () => {
      const id = await provider('disabled');
      expect((await write(platformAdmin, id)).rows).toEqual([{ version: 1 }]);
      await expect(write(platformAdmin, id, 'envelope')).rejects.toThrow(/permission denied/);
    });

    it('platform support (no providers.credentials.manage) and a session with no user may not write', async () => {
      const id = await provider('disabled');
      await expect(write(platformSupport, id)).rejects.toThrow(
        /row-level security|live smpp provider/,
      );
      // With no user there is no self to name: the attribution check (0072, F-4) refuses first.
      await expect(write(undefined, id)).rejects.toThrow(
        /row-level security|live smpp provider|provider_credentials_created_by_self/,
      );
    });

    it('masked status is readable at platform scope and invisible without it', async () => {
      const id = await provider('disabled');
      await credential(id, 1);
      const read = (userId?: string) =>
        tx(
          app,
          async (c) =>
            (
              await c.query(
                `SELECT version, kek_id, status FROM provider_credentials WHERE provider_id = $1`,
                [id],
              )
            ).rows,
          {
            userId,
          },
        );
      expect(await read(platformSupport)).toEqual([
        { version: 1, kek_id: 'k2026-12', status: 'active' },
      ]);
      expect(await read(undefined)).toEqual([]);
      await expect(
        tx(
          app,
          (c) => c.query(`SELECT envelope FROM provider_credentials WHERE provider_id = $1`, [id]),
          { userId: platformAdmin },
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });

  // ===========================================================================
  describe('providers.deleted_at: soft deletion', () => {
    it('only a disabled provider may be deleted; deletion is final and frees the name', async () => {
      const live = await provider('active');
      await expect(
        q(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [live]),
      ).rejects.toThrow(/providers_deleted_is_disabled/);
      const id = await provider('disabled');
      const [{ name }] = await q<{ name: string }>(`SELECT name FROM providers WHERE id = $1`, [
        id,
      ]);
      await expect(
        q(`INSERT INTO providers (channel_id, name, adapter_key) VALUES ($1, $2, 'smpp')`, [
          smsChannel,
          name,
        ]),
      ).rejects.toThrow(/providers_channel_name_key/);
      await q(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]);
      await expect(q(`UPDATE providers SET deleted_at = NULL WHERE id = $1`, [id])).rejects.toThrow(
        /providers_deleted_write_once/,
      );
      await expect(q(`UPDATE providers SET status = 'active' WHERE id = $1`, [id])).rejects.toThrow(
        /providers_deleted_is_disabled/,
      );
      const [reuse] = await q<{ id: string }>(
        `INSERT INTO providers (channel_id, name, adapter_key) VALUES ($1, $2, 'smpp') RETURNING id`,
        [smsChannel, name],
      );
      providers.push(reuse!.id);
    });

    /** Statuses of a provider's credential rows, read as the owner. */
    const statuses = (id: string) =>
      q<{ version: number; status: string; retired: boolean }>(
        `SELECT version, status, retired_at IS NOT NULL AS retired
           FROM provider_credentials WHERE provider_id = $1 ORDER BY version`,
        [id],
      );
    /** A provider with v1 retired and v2 active. */
    async function rotated(status: 'active' | 'disabled'): Promise<string> {
      const id = await provider(status);
      await credential(id, 1);
      await q(
        `UPDATE provider_credentials SET status = 'retired', retired_at = now() WHERE provider_id = $1 AND version = 1`,
        [id],
      );
      await credential(id, 2);
      return id;
    }
    const deleteAs = (userId: string, id: string, commit: boolean) =>
      tx(
        app,
        async (c) => {
          await c.query(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]);
          return (
            await c.query(
              `SELECT version, status FROM provider_credentials WHERE provider_id = $1 ORDER BY version`,
              [id],
            )
          ).rows;
        },
        { userId, commit },
      );

    it('deleting a provider revokes its active credential in the same statement; a rollback keeps it (DBSEC-7)', async () => {
      const id = await rotated('disabled');
      // Inside the deleting transaction the active version is already revoked.
      expect(await deleteAs(platformAdmin, id, false)).toEqual([
        { version: 1, status: 'retired' },
        { version: 2, status: 'revoked' },
      ]);
      // Rolled back: deletion and revocation are one unit.
      expect(await statuses(id)).toEqual([
        { version: 1, status: 'retired', retired: true },
        { version: 2, status: 'active', retired: false },
      ]);
      await deleteAs(platformAdmin, id, true);
      expect(await statuses(id)).toEqual([
        { version: 1, status: 'retired', retired: true },
        { version: 2, status: 'revoked', retired: true },
      ]);
    });

    /**
     * Runs `work` as a planted platform user whose only role holds exactly `permissions`, through
     * a genuine acc_app login (a SET ROLE from the owner session would keep the owner's bypass in
     * app_has_platform_permission). The user and the role are removed again afterwards.
     */
    async function withPlatformRole(
      permissions: readonly string[],
      work: (userId: string) => Promise<void>,
    ): Promise<void> {
      const tag = randomBytes(4).toString('hex');
      let roleId: string | undefined;
      let userId: string | undefined;
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.provisioning','on',true)`);
        roleId = (
          await c.query<{ id: string }>(
            `INSERT INTO roles (org_id, key, name, is_system_role, allowed_scope_types)
             VALUES (NULL, $1, 'P1 test role', false, '{platform}') RETURNING id`,
            [`p1_role_${label}_${tag}`],
          )
        ).rows[0]!.id;
        const granted = await c.query(
          `INSERT INTO role_permissions (role_id, permission_id)
           SELECT $1, id FROM permissions WHERE key = ANY($2::text[])`,
          [roleId, permissions],
        );
        expect(granted.rowCount).toBe(permissions.length);
        await c.query(`SELECT set_config('app.is_platform_admin','on',true)`);
        userId = (
          await c.query<{ id: string }>(
            `INSERT INTO users (email, status, password_hash) VALUES ($1, 'active', 'not-a-login-credential') RETURNING id`,
            [`p1-role-${label}-${tag}@example.test`],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO user_roles (user_id, role_id, scope_type, scope_id) VALUES ($1, $2, 'platform', NULL)`,
          [userId, roleId],
        );
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw withConstraint(error);
      } finally {
        c.release();
      }
      try {
        await work(userId);
      } finally {
        await removeIdentities(db.admin, [userId]);
        const d = await admin.connect();
        try {
          await d.query('BEGIN');
          await d.query(`SELECT set_config('app.provisioning','on',true)`);
          await d.query(`DELETE FROM role_permissions WHERE role_id = $1`, [roleId]);
          await d.query(`DELETE FROM roles WHERE id = $1`, [roleId]);
          await d.query('COMMIT');
        } finally {
          d.release();
        }
      }
    }
    const permissionsOf = (userId: string) =>
      tx(
        app,
        async (x) =>
          (
            await x.query(
              `SELECT app_has_platform_permission('providers.manage') AS manage,
                      app_has_platform_permission('providers.test_send') AS test_send,
                      app_has_platform_permission('providers.credentials.manage') AS creds`,
            )
          ).rows,
        { userId },
      );

    it('revocation does not depend on the deleter holding providers.credentials.manage (DBSEC-7)', async () => {
      const id = await rotated('disabled');
      await withPlatformRole(['providers.manage'], async (managerOnly) => {
        expect(await permissionsOf(managerOnly)).toEqual([
          { manage: true, test_send: false, creds: false },
        ]);
        // Without the permission, a direct revocation is filtered away by RLS ...
        expect(
          await tx(
            app,
            async (x) =>
              (
                await x.query(
                  `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1 AND status = 'active'`,
                  [id],
                )
              ).rowCount,
            { userId: managerOnly },
          ),
        ).toBe(0);
        // ... but deleting the provider still revokes it, through the trigger, in one commit.
        await deleteAs(managerOnly, id, true);
        expect(await statuses(id)).toEqual([
          { version: 1, status: 'retired', retired: true },
          { version: 2, status: 'revoked', retired: true },
        ]);
      });
    });

    it('deletion needs providers.manage: a providers.test_send holder is refused, platform support matches nothing; nothing is revoked', async () => {
      const id = await rotated('disabled');
      const unchanged = async () => {
        expect(
          (
            await q<{ deleted: boolean }>(
              `SELECT deleted_at IS NOT NULL AS deleted FROM providers WHERE id = $1`,
              [id],
            )
          )[0],
        ).toEqual({ deleted: false });
        expect((await statuses(id)).map((r) => r.status)).toEqual(['retired', 'active']);
      };
      // test_send passes the observation UPDATE policy (0022), which the 0022/0036 state guard
      // does not extend to deleted_at; the 0071 write-once trigger refuses it.
      await withPlatformRole(['providers.test_send'], async (testSender) => {
        expect(await permissionsOf(testSender)).toEqual([
          { manage: false, test_send: true, creds: false },
        ]);
        await expect(deleteAs(testSender, id, true)).rejects.toThrow(
          /deleting a provider requires providers.manage/,
        );
      });
      await unchanged();
      // Platform support passes no UPDATE policy on providers: RLS filters the row away.
      const supportRows = await tx(
        app,
        async (x) =>
          (await x.query(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id])).rowCount,
        { userId: platformSupport, commit: true },
      );
      expect(supportRows).toBe(0);
      await unchanged();
    });

    it('leaving smpp revokes the active credential; disabling or renaming alone does not (DBSEC-7)', async () => {
      const id = await rotated('active');
      await q(`UPDATE providers SET status = 'disabled' WHERE id = $1`, [id]);
      await q(`UPDATE providers SET name = name || '-r' WHERE id = $1`, [id]);
      expect((await statuses(id)).map((r) => r.status)).toEqual(['retired', 'active']);
      await q(`UPDATE providers SET adapter_key = 'simulator' WHERE id = $1`, [id]);
      expect(await statuses(id)).toEqual([
        { version: 1, status: 'retired', retired: true },
        { version: 2, status: 'revoked', retired: true },
      ]);
      // Moving back does not revive anything: a revoked row is terminal.
      await q(`UPDATE providers SET adapter_key = 'smpp' WHERE id = $1`, [id]);
      expect((await statuses(id)).map((r) => r.status)).toEqual(['retired', 'revoked']);
    });

    it('the revocation trigger is SECURITY DEFINER, search_path fixed, trigger-only, and not PUBLIC-executable (DBSEC-7)', async () => {
      expect(
        await q(
          `SELECT p.prosecdef, p.proconfig, has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
                  has_function_privilege('acc_app', p.oid, 'EXECUTE') AS app,
                  has_function_privilege('acc_dispatch', p.oid, 'EXECUTE') AS dispatch
             FROM pg_proc p WHERE p.oid = 'public.fn_providers_revoke_credentials()'::regprocedure`,
        ),
      ).toEqual([
        {
          prosecdef: true,
          proconfig: ['search_path=pg_catalog, pg_temp'],
          pub: false,
          app: false,
          dispatch: false,
        },
      ]);
      const [trigger] = await q<{ def: string }>(
        `SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t
          WHERE t.tgrelid = 'providers'::regclass AND t.tgname = 'trg_providers_revoke_credentials'`,
      );
      expect(trigger!.def).toMatch(
        /AFTER UPDATE OF deleted_at, adapter_key ON public\.providers FOR EACH ROW WHEN/,
      );
    });
  });

  // ===========================================================================
  describe('provider_smpp_profiles: non-secret, platform-scoped', () => {
    it.each([
      ['a bind password field', { host: 'smsc.test.invalid', password: 'x' }],
      ['a credential reference field', { host: 'smsc.test.invalid', credentialRef: 'env:X' }],
      ['a secret field', { secret: 'x' }],
      ['an array', [1]],
      ['an oversized profile', { pad: 'x'.repeat(17_000) }],
    ])('refuses %s', async (_case, profile) => {
      const id = await provider('disabled');
      await expect(
        q(`INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, $2::jsonb)`, [
          id,
          JSON.stringify(profile),
        ]),
      ).rejects.toThrow(/provider_smpp_profiles_(no_secret_field|object|bounded)/);
    });

    it('attaches only to a live smpp provider; revision advances by exactly one', async () => {
      const sim = await provider('disabled', 'simulator');
      await expect(
        q(`INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{}'::jsonb)`, [
          sim,
        ]),
      ).rejects.toThrow(/provider_smpp_child_live_smpp/);
      const id = await provider('disabled');
      await q(
        `INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{"host":"smsc.test.invalid"}'::jsonb)`,
        [id],
      );
      await expect(
        q(`UPDATE provider_smpp_profiles SET profile = '{}'::jsonb WHERE provider_id = $1`, [id]),
      ).rejects.toThrow(/provider_smpp_profiles_revision_advances/);
      await q(
        `UPDATE provider_smpp_profiles SET profile = '{}'::jsonb, revision = revision + 1 WHERE provider_id = $1`,
        [id],
      );
    });

    it('acc_app writes need providers.manage; platform support may read but not write', async () => {
      const id = await provider('disabled');
      const insert = (userId: string) =>
        tx(
          app,
          (c) =>
            c.query(
              `INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{}'::jsonb)`,
              [id],
            ),
          { userId },
        );
      await expect(insert(platformSupport)).rejects.toThrow(/row-level security/);
      await insert(platformAdmin);
    });
  });

  // ===========================================================================
  describe('review round 1 (DBSEC-4, DBSEC-5, DBSEC-8): further negatives', () => {
    it('retired_at is set once: not rewritten on retired -> revoked, nor on a status-preserving update', async () => {
      const id = await provider('disabled');
      await credential(id, 1);
      await q(
        `UPDATE provider_credentials SET status = 'retired', retired_at = '2026-01-01T00:00:00Z' WHERE provider_id = $1`,
        [id],
      );
      await expect(
        q(
          `UPDATE provider_credentials SET status = 'revoked', retired_at = '2026-02-01T00:00:00Z' WHERE provider_id = $1`,
          [id],
        ),
      ).rejects.toThrow(/provider_credentials_retired_at_once/);
      await expect(
        q(`UPDATE provider_credentials SET retired_at = now() WHERE provider_id = $1`, [id]),
      ).rejects.toThrow(/provider_credentials_retired_at_once/);
      await q(`UPDATE provider_credentials SET status = 'revoked' WHERE provider_id = $1`, [id]);
      expect(
        await q(
          `SELECT status, retired_at::text AS r FROM provider_credentials WHERE provider_id = $1`,
          [id],
        ),
      ).toEqual([{ status: 'revoked', r: '2026-01-01 00:00:00+00' }]);
    });

    it('status and retired_at agree: an active row has none, a retired row must have one', async () => {
      const id = await provider('disabled');
      await credential(id, 1);
      await expect(
        q(`UPDATE provider_credentials SET retired_at = now() WHERE provider_id = $1`, [id]),
      ).rejects.toThrow(/provider_credentials_(retired_at|retired_at_once)/);
      await expect(
        q(`UPDATE provider_credentials SET status = 'retired' WHERE provider_id = $1`, [id]),
      ).rejects.toThrow(/provider_credentials_retired_at/);
    });

    it('a profile starts at revision 1', async () => {
      const id = await provider('disabled');
      await expect(
        q(
          `INSERT INTO provider_smpp_profiles (provider_id, profile, revision) VALUES ($1, '{}'::jsonb, 5)`,
          [id],
        ),
      ).rejects.toThrow(/provider_smpp_profiles_revision_advances/);
    });

    it('no principal other than acc_app holds anything on provider_smpp_profiles; PUBLIC holds nothing on either table', async () => {
      const owner = (
        await q<{ o: string }>(
          `SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE relname = 'provider_smpp_profiles'`,
        )
      )[0]!.o;
      const holders = await q<{ grantee: string }>(
        `SELECT DISTINCT grantee FROM information_schema.column_privileges WHERE table_name = 'provider_smpp_profiles'
         UNION SELECT DISTINCT grantee FROM information_schema.role_table_grants WHERE table_name = 'provider_smpp_profiles'
         ORDER BY 1`,
      );
      expect(holders.map((h) => h.grantee).filter((g) => g !== owner)).toEqual(['acc_app']);
      const acl = await q<{ relname: string; public_acl: boolean }>(
        `SELECT relname, coalesce(relacl::text, '') ~ '(^|[{,])=' AS public_acl FROM pg_class
          WHERE relname IN ('provider_credentials', 'provider_smpp_profiles') ORDER BY relname`,
      );
      expect(acl).toEqual([
        { relname: 'provider_credentials', public_acl: false },
        { relname: 'provider_smpp_profiles', public_acl: false },
      ]);
    });

    it('acc_app credential writes are gated on providers.credentials.manage exactly (policy text)', async () => {
      expect(
        await q(
          `SELECT policyname, cmd, roles::text AS roles, qual, with_check FROM pg_policies
            WHERE tablename = 'provider_credentials' AND 'acc_app' = ANY(roles) ORDER BY policyname`,
        ),
      ).toEqual([
        {
          policyname: 'provider_credentials_platform_insert',
          cmd: 'INSERT',
          roles: '{acc_app}',
          qual: null,
          with_check: "app_has_platform_permission('providers.credentials.manage'::text)",
        },
        {
          policyname: 'provider_credentials_platform_read',
          cmd: 'SELECT',
          roles: '{acc_app}',
          qual: 'app_has_platform_scope()',
          with_check: null,
        },
        {
          policyname: 'provider_credentials_platform_update',
          cmd: 'UPDATE',
          roles: '{acc_app}',
          qual: "app_has_platform_permission('providers.credentials.manage'::text)",
          with_check: "app_has_platform_permission('providers.credentials.manage'::text)",
        },
      ]);
    });

    it('a tenant administrator can neither read nor write credentials or profiles', async () => {
      const tenant = await createTenant(db.admin, `p1cred-tenant-${label}`);
      try {
        const id = await provider('disabled');
        await credential(id, 1);
        await q(
          `INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{}'::jsonb)`,
          [id],
        );
        const asTenantUser = <T>(work: (c: PoolClient) => Promise<T>) =>
          tx(app, work, { userId: tenant.userId });
        expect(
          await asTenantUser(
            async (c) =>
              (
                await c.query(`SELECT version FROM provider_credentials WHERE provider_id = $1`, [
                  id,
                ])
              ).rows,
          ),
        ).toEqual([]);
        expect(
          await asTenantUser(
            async (c) =>
              (
                await c.query(
                  `SELECT revision FROM provider_smpp_profiles WHERE provider_id = $1`,
                  [id],
                )
              ).rows,
          ),
        ).toEqual([]);
        const other = await provider('disabled');
        // Either refusal is the invariant. The invoker live-smpp guard (a BEFORE trigger) runs
        // before the RLS WITH CHECK and already cannot see the provider under the tenant's RLS.
        // Self-attributed (0072, F-4), so the refusal comes from RLS or the live-smpp guard.
        await expect(
          asTenantUser((c) =>
            c.query(
              `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope, created_by_user_id) VALUES ($1, 1, 'k2026-12', $2, $3)`,
              [other, envelopeFor('k2026-12'), tenant.userId],
            ),
          ),
        ).rejects.toThrow(/row-level security|live smpp provider/);
        await expect(
          asTenantUser((c) =>
            c.query(
              `INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{}'::jsonb)`,
              [other],
            ),
          ),
        ).rejects.toThrow(/row-level security|live smpp provider/);
        const revoked = await asTenantUser(
          async (c) =>
            (
              await c.query(
                `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1 RETURNING version`,
                [id],
              )
            ).rowCount,
        );
        expect(revoked).toBe(0);
      } finally {
        await destroyTenant(db.admin, tenant);
      }
    });
  });
});
