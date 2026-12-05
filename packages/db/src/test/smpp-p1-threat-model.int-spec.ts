/**
 * SMPP P1 threat-model remediation (migration 0072; findings F-1, F-2, F-3, F-4, F-6), pinned
 * against a real database. Every concurrency case runs two genuine `acc_app` logins in two
 * transactions and observes the blocked side through pg_stat_activity, so each interleaving is
 * forced, not hoped for.
 *
 * - F-1: a credential-only custodian (providers.credentials.manage, NOT providers.manage) bumps
 *   the provider configuration revision and announces it, on insert, rotation and revocation;
 *   a write RLS filtered away bumps nothing.
 * - F-2: credential and profile writes are serialised against provider soft deletion and moves
 *   off the smpp adapter, in both orders; no active credential remains on a deleted or non-smpp
 *   provider either way. Outside READ COMMITTED both sides are refused.
 * - F-3: acc_dispatch can no longer execute the bind lookup; acc_smpp_session (NOLOGIN) can.
 * - N-2: the session principal gets the same posture whether 0072 creates it or finds it; a
 *   pre-existing role a non-superuser runner cannot correct is refused.
 * - F-4: created_by_user_id must be the session's own user for every non-bypass writer.
 * - F-6: no PUBLIC EXECUTE on the two 0071 trigger functions; the definer owner has no password.
 *
 * Envelopes are syntactically valid placeholders: the database checks grammar, never cryptography.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Pool as PgPool, type Pool, type PoolClient } from 'pg';

import { PROVIDER_CHILD_LOCK_CLASS } from '../constants';

import {
  connect,
  loadTestEnv,
  plantPlatformAdmin,
  plantPlatformSupport,
  removeIdentities,
  type Principals,
} from './harness';

const envelopeFor = (kid: string, fill = 'A') =>
  `accpc2.${kid}.${fill.repeat(16)}.${fill.repeat(344)}.${fill.repeat(22)}`;
const KID = 'k2026-12';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('SMPP P1 threat-model remediation (migration 0072)', () => {
  let db: Principals;
  let admin: Pool;
  let app: Pool;
  let dispatch: Pool;
  let smsChannel: string;
  let platformAdmin: string;
  let platformSupport: string;
  let custodian: string;
  let manager: string;
  const roleIds: string[] = [];
  const providers: string[] = [];
  const label = randomBytes(4).toString('hex');

  const withConstraint = (error: unknown): Error => {
    const e = error as { message?: string; constraint?: string; code?: string };
    return Object.assign(new Error(`[${e.constraint ?? ''}] ${e.message ?? String(error)}`), {
      code: e.code,
      constraint: e.constraint,
    });
  };
  const q = async <R = Record<string, unknown>>(text: string, params: unknown[] = []) => {
    try {
      return (await admin.query(text, params)).rows as R[];
    } catch (error) {
      throw withConstraint(error);
    }
  };

  /** One transaction on `pool`, as `userId`; rolled back unless `commit`. */
  async function tx<T>(
    pool: Pool,
    work: (c: PoolClient) => Promise<T>,
    options: { commit?: boolean; userId?: string; role?: string; isolation?: string } = {},
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(
        `BEGIN${options.isolation ? ` ISOLATION LEVEL ${options.isolation}` : ''}`,
      );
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

  /** An open transaction as `userId` on its own acc_app connection, for interleavings. */
  async function session(userId: string) {
    const client = await app.connect();
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
    const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    let open = true;
    return {
      pid,
      run: (text: string, params: unknown[] = []) =>
        client.query(text, params).catch((error: unknown) => {
          throw withConstraint(error);
        }),
      commit: async () => {
        open = false;
        await client.query('COMMIT');
      },
      end: async () => {
        if (open) await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      },
    };
  }

  /**
   * Starts `statement` and reports whether it is waiting on a lock (the backend shows a Lock
   * wait) or has already settled. Polls up to 3 s; either way the promise is returned.
   */
  async function start<T>(pid: number, statement: Promise<T>) {
    let settled = false;
    const result = statement.then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settled = true;
        return { ok: false as const, error: error as Error & { constraint?: string } };
      },
    );
    for (let i = 0; i < 300 && !settled; i++) {
      const [row] = await q<{ wait: string | null; event: string | null }>(
        `SELECT wait_event_type AS wait, wait_event AS event FROM pg_stat_activity WHERE pid = $1`,
        [pid],
      );
      if (row?.wait === 'Lock') return { blocked: true, lock: row.event, result };
      await sleep(10);
    }
    return { blocked: false, lock: null, result };
  }

  async function provider(
    status: 'active' | 'disabled' = 'disabled',
    adapterKey = 'smpp',
  ): Promise<string> {
    const [row] = await q<{ id: string }>(
      `INSERT INTO providers (channel_id, name, adapter_key, status) VALUES ($1, $2, $3, $4) RETURNING id`,
      [smsChannel, `p1tm-${label}-${providers.length}`, adapterKey, status],
    );
    providers.push(row!.id);
    return row!.id;
  }
  const insertCredential = (version: number, userId: string | null) =>
    `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope, created_by_user_id)
     VALUES ($1, ${version}, '${KID}', '${envelopeFor(KID)}', ${userId === null ? 'NULL' : `'${userId}'`})`;
  const active = (id: string) =>
    q<{ version: number }>(
      `SELECT version FROM provider_credentials WHERE provider_id = $1 AND status = 'active' ORDER BY version`,
      [id],
    );
  const providerState = async (id: string) =>
    (
      await q<{ deleted: boolean; adapter_key: string }>(
        `SELECT deleted_at IS NOT NULL AS deleted, adapter_key FROM providers WHERE id = $1`,
        [id],
      )
    )[0]!;
  const revision = async () =>
    Number(
      (await q<{ r: string }>(`SELECT revision AS r FROM provider_configuration_revision`))[0]!.r,
    );

  /** A platform user whose only role holds exactly `permissions` (a genuine acc_app login). */
  async function plantRoleUser(permissions: readonly string[], tag: string): Promise<string> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.provisioning','on',true)`);
      const roleId = (
        await c.query<{ id: string }>(
          `INSERT INTO roles (org_id, key, name, is_system_role, allowed_scope_types)
           VALUES (NULL, $1, 'P1 threat-model test role', false, '{platform}') RETURNING id`,
          [`p1tm_${tag}_${label}`],
        )
      ).rows[0]!.id;
      roleIds.push(roleId);
      const granted = await c.query(
        `INSERT INTO role_permissions (role_id, permission_id)
         SELECT $1, id FROM permissions WHERE key = ANY($2::text[])`,
        [roleId, permissions],
      );
      expect(granted.rowCount).toBe(permissions.length);
      await c.query(`SELECT set_config('app.is_platform_admin','on',true)`);
      const userId = (
        await c.query<{ id: string }>(
          `INSERT INTO users (email, status, password_hash) VALUES ($1, 'active', 'not-a-login-credential') RETURNING id`,
          [`p1tm-${tag}-${label}@example.test`],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO user_roles (user_id, role_id, scope_type, scope_id) VALUES ($1, $2, 'platform', NULL)`,
        [userId, roleId],
      );
      await c.query('COMMIT');
      return userId;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw withConstraint(error);
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    loadTestEnv();
    db = connect();
    admin = db.adminPool;
    app = db.appPool;
    const url = new URL(process.env.DATABASE_DISPATCH_URL ?? process.env.DATABASE_URL!);
    if (!process.env.DATABASE_DISPATCH_URL) {
      const password = process.env.DATABASE_DISPATCH_PASSWORD;
      if (!password) throw new Error('DATABASE_DISPATCH_PASSWORD must be set to run this suite');
      url.username = 'acc_dispatch';
      url.password = password;
    }
    dispatch = new PgPool({ connectionString: url.toString(), max: 1 });
    smsChannel = (await q<{ id: string }>(`SELECT id FROM channels WHERE code = 'sms'`))[0]!.id;
    platformAdmin = await plantPlatformAdmin(db.admin, `p1tm-admin-${label}`);
    platformSupport = await plantPlatformSupport(db.admin, `p1tm-support-${label}`);
    custodian = await plantRoleUser(['providers.credentials.manage'], 'custodian');
    manager = await plantRoleUser(['providers.manage'], 'manager');
  }, 60_000);

  afterAll(async () => {
    if (providers.length > 0) {
      await q(`DELETE FROM provider_credentials WHERE provider_id = ANY($1::uuid[])`, [providers]);
      await q(`DELETE FROM provider_smpp_profiles WHERE provider_id = ANY($1::uuid[])`, [
        providers,
      ]);
      await q(`DELETE FROM providers WHERE id = ANY($1::uuid[])`, [providers]);
    }
    await removeIdentities(db.admin, [platformAdmin, platformSupport, custodian, manager]);
    const d = await admin.connect();
    try {
      await d.query('BEGIN');
      await d.query(`SELECT set_config('app.provisioning','on',true)`);
      await d.query(`DELETE FROM role_permissions WHERE role_id = ANY($1::uuid[])`, [roleIds]);
      await d.query(`DELETE FROM roles WHERE id = ANY($1::uuid[])`, [roleIds]);
      await d.query('COMMIT');
    } finally {
      d.release();
    }
    await dispatch.end();
    await db.close();
  }, 60_000);

  it('the planted custodian holds providers.credentials.manage only; the manager providers.manage only', async () => {
    const perms = (userId: string) =>
      tx(
        app,
        async (c) =>
          (
            await c.query(
              `SELECT app_has_platform_permission('providers.manage') AS manage,
                      app_has_platform_permission('providers.credentials.manage') AS creds`,
            )
          ).rows[0],
        { userId },
      );
    expect(await perms(custodian)).toEqual({ manage: false, creds: true });
    expect(await perms(manager)).toEqual({ manage: true, creds: false });
  });

  // ===========================================================================
  describe('F-1: configuration revision and notification for credential-only custodians', () => {
    let listener: PoolClient;
    const payloads: string[] = [];
    beforeAll(async () => {
      listener = await admin.connect();
      listener.on('notification', (n) => {
        if (n.channel === 'acc_provider_configuration') payloads.push(n.payload ?? '');
      });
      await listener.query('LISTEN acc_provider_configuration');
    });
    afterAll(async () => {
      await listener.query('UNLISTEN *').catch(() => undefined);
      listener.release();
    });
    /** Runs `work` committed as the custodian; returns the revision delta and the notifications. */
    async function observe(work: (c: PoolClient) => Promise<unknown>, userId = custodian) {
      const before = await revision();
      payloads.length = 0;
      await tx(app, work, { userId, commit: true });
      const after = await revision();
      for (let i = 0; i < 100 && after > before && !payloads.includes(String(after)); i++) {
        await sleep(10);
      }
      await sleep(50); // nothing further may arrive
      // A fixture's earlier notification can be delivered late; only revisions after `before` count.
      return { delta: after - before, after, payloads: payloads.filter((p) => Number(p) > before) };
    }

    it('insert, rotation and revocation each bump the revision and notify, as acc_app with providers.credentials.manage only', async () => {
      const id = await provider();
      const insert = await observe((c) => c.query(insertCredential(1, custodian), [id]));
      expect(insert.delta).toBe(1);
      expect(insert.payloads).toEqual([String(insert.after)]);

      // A rotation: retire (one statement) then insert (another): two bumps, two notifications.
      const rotation = await observe(async (c) => {
        const retired = await c.query(
          `UPDATE provider_credentials SET status = 'retired', retired_at = now() WHERE provider_id = $1 AND status = 'active'`,
          [id],
        );
        expect(retired.rowCount).toBe(1);
        await c.query(insertCredential(2, custodian), [id]);
      });
      expect(rotation.delta).toBe(2);
      expect(rotation.payloads).toEqual([String(rotation.after - 1), String(rotation.after)]);

      const revocation = await observe(async (c) => {
        const revoked = await c.query(
          `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1 AND status = 'active'`,
          [id],
        );
        expect(revoked.rowCount).toBe(1);
      });
      expect(revocation.delta).toBe(1);
      expect(revocation.payloads).toEqual([String(revocation.after)]);
      expect(await active(id)).toEqual([]);
    });

    it('the custodian cannot write the revision row itself; a rolled-back write announces nothing', async () => {
      // The fixture's own insert bumps and announces (0024 providers trigger): let it land first.
      const id = await provider();
      await sleep(100);
      const before = await revision();
      payloads.length = 0;
      const updated = await tx(
        app,
        async (c) =>
          (
            await c.query(
              `UPDATE provider_configuration_revision SET revision = revision + 1000 WHERE scope = 'platform'`,
            )
          ).rowCount,
        { userId: custodian, commit: true },
      );
      expect(updated).toBe(0);
      await tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {
        userId: custodian,
        commit: false,
      });
      await sleep(100);
      expect(payloads).toEqual([]);
      expect(await revision()).toBe(before);
    });

    it('a statement that changed no row bumps nothing: a no-match update, and a filtered write by a non-custodian', async () => {
      const id = await provider();
      await tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {
        userId: custodian,
        commit: true,
      });
      const noMatch = await observe((c) =>
        c.query(
          `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1 AND status = 'retired'`,
          [id],
        ),
      );
      expect(noMatch).toMatchObject({ delta: 0, payloads: [] });
      for (const outsider of [platformSupport, manager]) {
        const filtered = await observe(
          (c) =>
            c.query(
              `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1 AND status = 'active'`,
              [id],
            ),
          outsider,
        );
        expect(filtered).toMatchObject({ delta: 0, payloads: [] });
      }
      expect(await active(id)).toEqual([{ version: 1 }]);
    });

    it('the bump is a SECURITY DEFINER trigger function with a fixed search_path, executable by no one, on two transition-table triggers', async () => {
      expect(
        await q(
          `SELECT p.prosecdef, p.proconfig,
                  has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
                  has_function_privilege('acc_app', p.oid, 'EXECUTE') AS app
             FROM pg_proc p WHERE p.oid = 'public.fn_provider_credentials_configuration_changed()'::regprocedure`,
        ),
      ).toEqual([
        { prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'], pub: false, app: false },
      ]);
      const triggers = await q<{ name: string; def: string }>(
        `SELECT t.tgname AS name, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t
          WHERE t.tgrelid = 'provider_credentials'::regclass AND NOT t.tgisinternal
            AND t.tgfoid = 'public.fn_provider_credentials_configuration_changed()'::regprocedure
          ORDER BY 1`,
      );
      expect(triggers.map((t) => t.name)).toEqual([
        'trg_provider_credentials_configuration_inserted',
        'trg_provider_credentials_configuration_updated',
      ]);
      for (const t of triggers) {
        expect(t.def).toMatch(/REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT/);
      }
      // The 0071 invoker trigger is gone from provider_credentials (it stays on other tables).
      expect(
        await q(
          `SELECT t.tgname FROM pg_trigger t WHERE t.tgrelid = 'provider_credentials'::regclass
              AND t.tgfoid = 'public.fn_provider_configuration_changed()'::regprocedure`,
        ),
      ).toEqual([]);
    });
  });

  // ===========================================================================
  describe('F-2: provider/credential serialisation (both orders, deterministic)', () => {
    /** The provider-side change under test: soft deletion, or a move off the smpp adapter. */
    const CHANGES = [
      ['soft deletion', `UPDATE providers SET deleted_at = now() WHERE id = $1`],
      [
        'a move off the smpp adapter',
        `UPDATE providers SET adapter_key = 'simulator' WHERE id = $1`,
      ],
    ] as const;

    describe.each(CHANGES)('credential insert vs %s', (_name, change) => {
      it('credential first: the provider change waits, then revokes the committed credential', async () => {
        const id = await provider();
        const c = await session(custodian);
        const m = await session(manager);
        try {
          await c.run(insertCredential(1, custodian), [id]);
          const pending = await start(m.pid, m.run(change, [id]));
          expect({ blocked: pending.blocked, lock: pending.lock }).toEqual({
            blocked: true,
            lock: 'advisory',
          });
          await c.commit();
          const outcome = await pending.result;
          expect(outcome.ok).toBe(true);
          await m.commit();
        } finally {
          await c.end();
          await m.end();
        }
        expect(await active(id)).toEqual([]);
        expect(
          (
            await q<{ status: string }>(
              `SELECT status FROM provider_credentials WHERE provider_id = $1`,
              [id],
            )
          ).map((r) => r.status),
        ).toEqual(['revoked']);
      });

      it('provider change first: the credential insert waits, then is refused', async () => {
        const id = await provider();
        const c = await session(custodian);
        const m = await session(manager);
        try {
          await m.run(change, [id]);
          const pending = await start(c.pid, c.run(insertCredential(1, custodian), [id]));
          expect({ blocked: pending.blocked, lock: pending.lock }).toEqual({
            blocked: true,
            lock: 'advisory',
          });
          await m.commit();
          const outcome = await pending.result;
          expect(outcome.ok).toBe(false);
          expect(!outcome.ok && outcome.error.constraint).toBe('provider_smpp_child_live_smpp');
        } finally {
          await c.end();
          await m.end();
        }
        expect(await active(id)).toEqual([]);
        const state = await providerState(id);
        expect(state.deleted || state.adapter_key !== 'smpp').toBe(true);
      });
    });

    it('profile insert vs soft deletion, deletion first: the profile insert waits, then is refused', async () => {
      const id = await provider();
      const deleter = await session(manager);
      const writer = await session(platformAdmin);
      try {
        await deleter.run(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]);
        const pending = await start(
          writer.pid,
          writer.run(
            `INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{"host":"smsc.test.invalid"}')`,
            [id],
          ),
        );
        expect(pending.blocked).toBe(true);
        await deleter.commit();
        const outcome = await pending.result;
        expect(!outcome.ok && outcome.error.constraint).toBe('provider_smpp_child_live_smpp');
      } finally {
        await deleter.end();
        await writer.end();
      }
      expect(await q(`SELECT 1 FROM provider_smpp_profiles WHERE provider_id = $1`, [id])).toEqual(
        [],
      );
    });

    it('profile update vs a move off smpp, profile first: the provider change waits for it', async () => {
      const id = await provider();
      await tx(
        app,
        (c) =>
          c.query(
            `INSERT INTO provider_smpp_profiles (provider_id, profile) VALUES ($1, '{"host":"smsc.test.invalid"}')`,
            [id],
          ),
        { userId: platformAdmin, commit: true },
      );
      const writer = await session(platformAdmin);
      const mover = await session(manager);
      try {
        await writer.run(
          `UPDATE provider_smpp_profiles SET profile = '{"host":"smsc2.test.invalid"}', revision = revision + 1 WHERE provider_id = $1`,
          [id],
        );
        const pending = await start(
          mover.pid,
          mover.run(`UPDATE providers SET adapter_key = 'simulator' WHERE id = $1`, [id]),
        );
        expect(pending.blocked).toBe(true);
        await writer.commit();
        expect((await pending.result).ok).toBe(true);
        await mover.commit();
      } finally {
        await writer.end();
        await mover.end();
      }
      // After the move, a further profile write is refused by the live-smpp guard.
      await expect(
        tx(
          app,
          (c) =>
            c.query(
              `UPDATE provider_smpp_profiles SET revision = revision + 1 WHERE provider_id = $1`,
              [id],
            ),
          { userId: platformAdmin },
        ),
      ).rejects.toThrow(/provider_smpp_child_live_smpp/);
    });

    it('a status update (retire/revoke) never waits for the provider lock, so a concurrent revocation cannot deadlock the deletion', async () => {
      const id = await provider();
      await tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {
        userId: custodian,
        commit: true,
      });
      const m = await session(manager);
      const c = await session(custodian);
      try {
        await m.run(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]);
        // m holds the provider lock EXCLUSIVE and the active row's lock (its revocation).
        const pending = await start(
          c.pid,
          c.run(
            `UPDATE provider_credentials SET status = 'revoked', retired_at = now() WHERE provider_id = $1 AND status = 'active'`,
            [id],
          ),
        );
        // c waits on the row (a transaction lock), not on the advisory key.
        expect(pending.lock).toBe('transactionid');
        await m.commit();
        const outcome = await pending.result;
        expect(outcome.ok && outcome.value.rowCount).toBe(0); // already revoked by the deletion
        await c.commit();
      } finally {
        await m.end();
        await c.end();
      }
      expect(await active(id)).toEqual([]);
    });

    it('both sides are refused outside READ COMMITTED', async () => {
      const id = await provider();
      for (const isolation of ['REPEATABLE READ', 'SERIALIZABLE']) {
        await expect(
          tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {
            userId: custodian,
            isolation,
          }),
        ).rejects.toThrow(/require READ COMMITTED/);
        await expect(
          tx(app, (c) => c.query(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]), {
            userId: manager,
            isolation,
          }),
        ).rejects.toThrow(/require READ COMMITTED/);
      }
      // Changes that cannot strand a credential are not affected: renaming under REPEATABLE READ.
      await tx(
        app,
        (c) => c.query(`UPDATE providers SET name = name || '-r' WHERE id = $1`, [id]),
        {
          userId: manager,
          isolation: 'REPEATABLE READ',
        },
      );
    });

    it('the lock class in the migration equals PROVIDER_CHILD_LOCK_CLASS, and the triggers fire in the pinned order', async () => {
      const bodies = await q<{ src: string }>(
        `SELECT prosrc AS src FROM pg_proc
          WHERE oid IN ('public.fn_providers_child_serialize()'::regprocedure,
                        'public.fn_provider_child_serialize()'::regprocedure)`,
      );
      expect(bodies).toHaveLength(2);
      for (const { src } of bodies) {
        expect(src).toContain(`(${PROVIDER_CHILD_LOCK_CLASS}, pg_catalog.hashtext(`);
      }
      const names = async (table: string) =>
        (
          await q<{ name: string }>(
            `SELECT tgname AS name FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal
                AND (tgtype & 2) = 2 ORDER BY tgname`,
            [table],
          )
        ).map((r) => r.name);
      // BEFORE triggers fire in name order: the shared lock comes first.
      expect((await names('provider_credentials'))[0]).toBe('trg_provider_credentials_0_serialize');
      expect((await names('provider_smpp_profiles'))[0]).toBe(
        'trg_provider_smpp_profiles_0_serialize',
      );
      expect(await names('providers')).toContain('trg_providers_child_serialize');
    });
  });

  // ===========================================================================
  describe('F-3: the bind lookup belongs to acc_smpp_session, not acc_dispatch', () => {
    it('acc_dispatch is refused EXECUTE; acc_smpp_session alone holds it', async () => {
      await expect(
        dispatch.query(`SELECT * FROM app_smpp_bind_credential($1)`, [providers[0] ?? null]),
      ).rejects.toMatchObject({ code: '42501' });
      const grantees = await q<{ grantee: string }>(
        `SELECT DISTINCT grantee::regrole::text AS grantee
           FROM pg_proc p, aclexplode(p.proacl) a
          WHERE p.oid = 'public.app_smpp_bind_credential(uuid)'::regprocedure
            AND a.privilege_type = 'EXECUTE' ORDER BY 1`,
      );
      expect(grantees.map((g) => g.grantee)).toEqual([
        'acc_smpp_credential_owner',
        'acc_smpp_session',
      ]);
    });

    it('acc_smpp_session is NOLOGIN, passwordless, attribute-free, member of nothing, and holds no table privilege', async () => {
      expect(
        await q(
          `SELECT rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication,
                  rolbypassrls, rolpassword IS NULL AS no_password
             FROM pg_authid WHERE rolname = 'acc_smpp_session'`,
        ),
      ).toEqual([
        {
          rolcanlogin: false,
          rolsuper: false,
          rolinherit: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolreplication: false,
          rolbypassrls: false,
          no_password: true,
        },
      ]);
      expect(
        await q(
          `SELECT 1 FROM pg_auth_members am
            WHERE am.member = 'acc_smpp_session'::regrole OR am.roleid = 'acc_smpp_session'::regrole`,
        ),
      ).toEqual([]);
      expect(
        await q(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S')
              AND (has_table_privilege('acc_smpp_session', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                   OR has_any_column_privilege('acc_smpp_session', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))`,
        ),
      ).toEqual([]);
      expect(
        await q(`SELECT policyname FROM pg_policies WHERE 'acc_smpp_session' = ANY(roles)`),
      ).toEqual([]);
    });

    it('as acc_smpp_session the lookup returns the live provider envelope, and nothing for a deleted one', async () => {
      const live = await provider('active');
      await q(insertCredential(1, null), [live]);
      const rows = await tx(
        admin,
        async (c) =>
          (await c.query(`SELECT version, kek_id FROM app_smpp_bind_credential($1)`, [live])).rows,
        { role: 'acc_smpp_session' },
      );
      expect(rows).toEqual([{ version: 1, kek_id: KID }]);
      await q(`UPDATE providers SET status = 'disabled' WHERE id = $1`, [live]);
      await q(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [live]);
      expect(
        await tx(
          admin,
          async (c) => (await c.query(`SELECT * FROM app_smpp_bind_credential($1)`, [live])).rows,
          { role: 'acc_smpp_session' },
        ),
      ).toEqual([]);
    });
  });

  // ===========================================================================
  // N-2: the migration's own section 5 text, run against a throwaway role name inside a rolled-back
  // transaction. Roles are cluster-wide and the real acc_smpp_session holds grants in every clone,
  // so it is neither dropped nor altered here; CREATE/ALTER ROLE and GRANT are transactional.
  describe('N-2: acc_smpp_session posture whether new or pre-existing', () => {
    const MIGRATION_TEXT = readFileSync(
      resolve(__dirname, '../../migrations/0072_smpp_p1_threat_model_remediation.sql'),
      'utf8',
    );
    const SECTION = MIGRATION_TEXT.slice(
      MIGRATION_TEXT.indexOf('-- --- 5. F-3: the session-registry principal'),
    );

    /** Section 5 for `role`, then `check` — all rolled back. `prepare` plants the prior state. */
    async function applySection<T>(
      prepare: (c: PoolClient, role: string) => Promise<void>,
      check: (c: PoolClient, role: string) => Promise<T>,
    ): Promise<T> {
      const role = `acc_n2_${randomBytes(4).toString('hex')}`;
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        await prepare(client, role);
        for (const statement of SECTION.replaceAll('acc_smpp_session', role).split(
          '--> statement-breakpoint',
        )) {
          if (statement.replace(/--.*$/gm, '').trim()) await client.query(statement);
        }
        return await check(client, role);
      } catch (error) {
        throw withConstraint(error);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
    const posture = async (c: PoolClient, role: string) =>
      (
        await c.query(
          `SELECT rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication,
                  rolbypassrls, rolpassword IS NULL AS no_password,
                  has_function_privilege(oid, 'public.app_smpp_bind_credential(uuid)', 'EXECUTE') AS can_bind
             FROM pg_authid WHERE rolname = $1`,
          [role],
        )
      ).rows;
    const SAFE = {
      rolcanlogin: false,
      rolsuper: false,
      rolinherit: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolbypassrls: false,
      no_password: true,
      can_bind: true,
    };

    it('the section text is the migration file: the unconditional ALTER ROLE follows the IF NOT EXISTS block', () => {
      const create = SECTION.indexOf('CREATE ROLE acc_smpp_session');
      const restate = SECTION.indexOf(
        'ALTER ROLE acc_smpp_session NOLOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD NULL;',
      );
      expect(create).toBeGreaterThan(0);
      expect(restate).toBeGreaterThan(SECTION.indexOf('END IF;', create));
      expect(SECTION).toContain('GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid)');
    });

    it('a newly created role gets the safe posture and the bind lookup', async () => {
      expect(
        await applySection(
          async () => undefined,
          async (c, role) => posture(c, role),
        ),
      ).toEqual([SAFE]);
    });

    it('a pre-existing role with LOGIN, a password, CREATEDB, CREATEROLE and INHERIT is corrected', async () => {
      // The unsafe starting state is proven by the control test below.
      expect(
        await applySection(
          async (c, role) => {
            await c.query(
              `CREATE ROLE ${role} LOGIN CREATEDB CREATEROLE INHERIT PASSWORD '${randomBytes(16).toString('hex')}'`,
            );
          },
          async (c, role) => posture(c, role),
        ),
      ).toEqual([SAFE]);
    });

    it('the planted unsafe state is real before the section runs (control)', async () => {
      const role = `acc_n2_${randomBytes(4).toString('hex')}`;
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `CREATE ROLE ${role} LOGIN CREATEDB CREATEROLE INHERIT PASSWORD '${randomBytes(16).toString('hex')}'`,
        );
        expect(await posture(client, role)).toEqual([
          {
            ...SAFE,
            rolcanlogin: true,
            rolinherit: true,
            rolcreaterole: true,
            rolcreatedb: true,
            no_password: false,
            can_bind: false,
          },
        ]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it.each(['SUPERUSER', 'REPLICATION', 'BYPASSRLS'])(
      'a pre-existing role holding %s is refused, not altered (a non-superuser runner could not reset it)',
      async (attribute) => {
        await expect(
          applySection(
            async (c, role) => {
              await c.query(`CREATE ROLE ${role} NOLOGIN ${attribute}`);
            },
            async () => 'granted',
          ),
        ).rejects.toMatchObject({
          code: '42501',
          message: expect.stringContaining('holds SUPERUSER, REPLICATION or BYPASSRLS'),
        });
      },
    );

    it('a pre-existing role that is a member of another role is refused', async () => {
      await expect(
        applySection(
          async (c, role) => {
            await c.query(`CREATE ROLE ${role} NOLOGIN`);
            await c.query(`GRANT acc_app TO ${role}`);
          },
          async () => 'granted',
        ),
      ).rejects.toMatchObject({
        code: '42501',
        message: expect.stringContaining('is a member of another role'),
      });
    });

    it.each([
      ['INHERIT TRUE, SET FALSE', 'inherits'],
      ['INHERIT FALSE, SET TRUE', 'can SET ROLE'],
      ['ADMIN TRUE, INHERIT FALSE, SET FALSE', 'administers'],
    ])('a pre-existing role that acc_dispatch holds WITH %s is refused (%s)', async (options) => {
      await expect(
        applySection(
          async (c, role) => {
            await c.query(`CREATE ROLE ${role} NOLOGIN`);
            await c.query(`GRANT ${role} TO acc_dispatch WITH ${options}`);
          },
          async () => 'granted',
        ),
      ).rejects.toMatchObject({
        code: '42501',
        message: expect.stringContaining('another role inherits, can SET ROLE to or administers'),
      });
    });
  });

  // ===========================================================================
  describe('F-4: creator attribution', () => {
    it('a custodian must name itself: NULL and another user are refused; itself is accepted', async () => {
      const id = await provider();
      for (const actor of [null, platformAdmin]) {
        await expect(
          tx(app, (c) => c.query(insertCredential(1, actor), [id]), { userId: custodian }),
        ).rejects.toThrow(/provider_credentials_created_by_self/);
      }
      // No user in context at all: refused even when the row names a real user.
      await expect(
        tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {}),
      ).rejects.toThrow(/provider_credentials_created_by_self|row-level security/);
      await tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {
        userId: custodian,
        commit: true,
      });
      expect(
        await q(`SELECT created_by_user_id FROM provider_credentials WHERE provider_id = $1`, [id]),
      ).toEqual([{ created_by_user_id: custodian }]);
    });

    it('the attribution cannot be changed afterwards, by anyone', async () => {
      const id = await provider();
      await tx(app, (c) => c.query(insertCredential(1, custodian), [id]), {
        userId: custodian,
        commit: true,
      });
      await expect(
        q(`UPDATE provider_credentials SET created_by_user_id = $2 WHERE provider_id = $1`, [
          id,
          platformAdmin,
        ]),
      ).rejects.toThrow(/provider_credentials_immutable/);
    });

    it('the bypass session (operator/fixture path) may leave the creator NULL — the one exception', async () => {
      const [bypass] = await q<{ bypass: boolean }>(`SELECT app_session_bypasses_rls() AS bypass`);
      expect(bypass).toEqual({ bypass: true });
      const id = await provider();
      await q(insertCredential(1, null), [id]);
      expect(await active(id)).toEqual([{ version: 1 }]);
    });
  });

  // ===========================================================================
  describe('F-6: DDL hardening', () => {
    it('no 0071/0072 trigger function is executable by PUBLIC, acc_app, acc_dispatch or acc_smpp_session', async () => {
      const rows = await q<{ fn: string; grantees: string }>(
        `SELECT p.proname AS fn,
                concat_ws(',',
                  CASE WHEN has_function_privilege('public', p.oid, 'EXECUTE') THEN 'public' END,
                  CASE WHEN has_function_privilege('acc_app', p.oid, 'EXECUTE') THEN 'acc_app' END,
                  CASE WHEN has_function_privilege('acc_dispatch', p.oid, 'EXECUTE') THEN 'acc_dispatch' END,
                  CASE WHEN has_function_privilege('acc_smpp_session', p.oid, 'EXECUTE') THEN 'acc_smpp_session' END
                ) AS grantees
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
          ORDER BY 1`,
        [
          [
            'fn_providers_deleted_at_write_once',
            'fn_provider_smpp_profiles_guard',
            'fn_provider_smpp_child_guard',
            'fn_provider_credentials_guard',
            'fn_providers_revoke_credentials',
            'fn_providers_child_serialize',
            'fn_provider_child_serialize',
            'fn_provider_credentials_configuration_changed',
          ],
        ],
      );
      expect(rows).toHaveLength(8);
      for (const row of rows) expect(`${row.fn}:${row.grantees}`).toBe(`${row.fn}:`);
    });

    it('the definer owner role has no password and no login', async () => {
      expect(
        await q(
          `SELECT rolcanlogin, rolpassword IS NULL AS no_password FROM pg_authid
            WHERE rolname = 'acc_smpp_credential_owner'`,
        ),
      ).toEqual([{ rolcanlogin: false, no_password: true }]);
    });
  });
});
