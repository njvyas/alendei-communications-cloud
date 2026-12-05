/**
 * SMPP P1 (migration 0071; ADR-017 amendment §2.1–§2.2): the credential store against a real
 * database, with real sealing. The schema, grants, policies and lookup-function boundaries are
 * proven in packages/db/src/test/smpp-p1-provider-credentials.int-spec.ts; this suite proves the
 * cryptographic binding end to end:
 *
 * - `rotate` writes as `acc_app` in a platform administrator's transaction and returns only the
 *   masked status; the stored envelope never equals or contains the value.
 * - `openForBind` reads as `acc_smpp_session`, the P2 session registry's principal, through
 *   `app_smpp_bind_credential` (migration 0072, finding F-3). It is NOLOGIN until P2, so the suite
 *   assumes it with SET LOCAL ROLE from the superuser session; the function's own checks run as
 *   its owner either way. A genuine `acc_dispatch` login is refused EXECUTE.
 * - Threat-model remediation (0072): a credential-only custodian's rotation bumps and announces
 *   the configuration revision (F-1); rotation is serialised against provider deletion (F-2);
 *   every write names the acting user (F-4).
 * - AAD isolation: an envelope copied to another provider, or replayed under another version,
 *   fails authentication (`unseal_failed`), because the reference `pg:provider/<id>/v<version>`
 *   is rebuilt from the provider asked for and the row's version.
 * - KEK rotation: an envelope sealed under the previous KEK opens while the previous KEK is
 *   configured, and stops opening once it is withdrawn.
 * - Refusals carry fixed codes and messages; no value, envelope or reference reaches an error.
 *
 * Nothing here contacts a provider: no session, socket or message is involved.
 */
import { randomBytes } from 'node:crypto';

import { createDatabase, createPool, type Database } from '@acc/db';
import { Pool, type PoolClient } from 'pg';

import {
  ProviderCredentialError,
  type ProviderCredentialKekConfig,
  sealStoredProviderCredential,
} from '../src/secrets/provider-credential';
import { ProviderCredentialStore } from '../src/secrets/provider-credential-store';
import type { SecretsPort } from '../src/secrets/secrets.port';

import { plantPlatformIdentity, removeIdentities } from './auth-harness';

const OLD_REF = 'env:P1_TEST_KEK_OLD';
const NEW_REF = 'env:P1_TEST_KEK_NEW';
const OLD_KEK = randomBytes(32);
const NEW_KEK = randomBytes(32);

const kekPort: SecretsPort = {
  backend: 'env',
  resolve: async (reference: string) => {
    if (reference === OLD_REF) return `k-old:${OLD_KEK.toString('hex')}`;
    if (reference === NEW_REF) return `k-new:${NEW_KEK.toString('hex')}`;
    throw new Error('unknown test KEK reference');
  },
};

const onlyOld: ProviderCredentialKekConfig = { currentRef: OLD_REF };
const rotating: ProviderCredentialKekConfig = { currentRef: NEW_REF, previousRef: OLD_REF };
const onlyNew: ProviderCredentialKekConfig = { currentRef: NEW_REF };

describe('SMPP P1: ProviderCredentialStore against the database (AAD binding, KEK rotation)', () => {
  let adminPool: Pool;
  let admin: Database;
  let appPool: Pool;
  let dispatchPool: Pool;
  let smsChannel: string;
  let platformAdmin: string;
  const providers: string[] = [];
  const label = randomBytes(4).toString('hex');

  async function inTx<T>(
    pool: Pool,
    work: (c: PoolClient) => Promise<T>,
    userId?: string,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (userId) {
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
      }
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function provider(status: 'active' | 'disabled' = 'active'): Promise<string> {
    const { rows } = await adminPool.query<{ id: string }>(
      `INSERT INTO providers (channel_id, name, adapter_key, status) VALUES ($1, $2, 'smpp', $3) RETURNING id`,
      [smsChannel, `p1-store-${label}-${providers.length}`, status],
    );
    providers.push(rows[0]!.id);
    return rows[0]!.id;
  }

  const rotate = (
    store: ProviderCredentialStore,
    id: string,
    value: string,
    user = platformAdmin,
  ) => inTx(appPool, (c) => store.rotate(c, id, value, user), user);
  /** The bind lookup as the session registry's principal (NOLOGIN until P2: SET LOCAL ROLE). */
  const open = (store: ProviderCredentialStore, id: string) =>
    inTx(adminPool, async (c) => {
      await c.query('SET LOCAL ROLE acc_smpp_session');
      return store.openForBind(c, id);
    });
  const stored = async (id: string) =>
    (
      await adminPool.query<{ version: number; kek_id: string; envelope: string; status: string }>(
        `SELECT version, kek_id, envelope, status FROM provider_credentials WHERE provider_id = $1 ORDER BY version`,
        [id],
      )
    ).rows;
  /** A value of the SMPP bind shape (8 printable characters), fresh per test. */
  const freshValue = () => randomBytes(4).toString('hex');

  beforeAll(async () => {
    const adminUrl = process.env.DATABASE_ADMIN_URL;
    const appUrl = process.env.DATABASE_URL;
    if (!adminUrl || !appUrl) throw new Error('DATABASE_ADMIN_URL and DATABASE_URL must be set');
    adminPool = createPool({
      connectionString: adminUrl,
      max: 2,
      applicationName: 'acc-test-p1-store-admin',
    });
    admin = createDatabase(adminPool);
    appPool = new Pool({
      connectionString: appUrl,
      max: 2,
      application_name: 'acc-test-p1-store-app',
    });
    // Derived as database.module.ts resolveDispatchUrl does: a real acc_dispatch login.
    const dispatchUrl = new URL(process.env.DATABASE_DISPATCH_URL ?? appUrl);
    if (!process.env.DATABASE_DISPATCH_URL) {
      const password = process.env.DATABASE_DISPATCH_PASSWORD;
      if (!password) throw new Error('DATABASE_DISPATCH_PASSWORD must be set to run this suite');
      dispatchUrl.username = 'acc_dispatch';
      dispatchUrl.password = password;
    }
    dispatchPool = new Pool({
      connectionString: dispatchUrl.toString(),
      max: 2,
      application_name: 'acc-test-p1-store-dispatch',
    });
    smsChannel = (
      await adminPool.query<{ id: string }>(`SELECT id FROM channels WHERE code = 'sms'`)
    ).rows[0]!.id;
    platformAdmin = await plantPlatformIdentity(admin, `p1store-${label}`);
  }, 60_000);

  afterAll(async () => {
    if (providers.length > 0) {
      await adminPool.query(
        `DELETE FROM provider_credentials WHERE provider_id = ANY($1::uuid[])`,
        [providers],
      );
      await adminPool.query(`DELETE FROM providers WHERE id = ANY($1::uuid[])`, [providers]);
    }
    await removeIdentities(admin, [platformAdmin]);
    await Promise.all([dispatchPool.end(), appPool.end(), adminPool.end()]);
  }, 60_000);

  it('rotate stores a sealed envelope only and returns the masked status; the worker opens it', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    const value = freshValue();

    const status = await rotate(store, id, value);
    expect(status).toMatchObject({ providerId: id, configured: true, version: 1, kekId: 'k-new' });
    expect(status.updatedAt).toBeInstanceOf(Date);
    expect(Object.keys(status).sort()).toEqual(
      ['configured', 'kekId', 'providerId', 'updatedAt', 'version'].sort(),
    );
    expect(JSON.stringify(status)).not.toMatch(/accpc2|envelope/);
    expect(JSON.stringify(status)).not.toContain(value);

    const [row] = await stored(id);
    expect(row!.envelope.startsWith('accpc2.k-new.')).toBe(true);
    expect(row!.envelope).not.toContain(value);
    expect(row!.envelope).not.toContain(Buffer.from(value).toString('base64url'));

    const credential = await open(store, id);
    expect(credential?.reveal()).toBe(value);
    expect(JSON.stringify({ credential })).not.toContain(value);
  });

  it('a second rotate retires the first version; only the newest opens', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    await rotate(store, id, freshValue());
    const second = freshValue();
    const status = await rotate(store, id, second);
    expect(status.version).toBe(2);
    expect((await stored(id)).map((r) => [r.version, r.status])).toEqual([
      [1, 'retired'],
      [2, 'active'],
    ]);
    expect((await open(store, id))?.reveal()).toBe(second);
    expect(await inTx(appPool, (c) => store.status(c, id), platformAdmin)).toMatchObject({
      configured: true,
      version: 2,
    });
  });

  it('AAD isolation: an envelope copied to another provider fails authentication', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const source = await provider();
    const target = await provider();
    await rotate(store, source, freshValue());
    const [row] = await stored(source);
    await adminPool.query(
      `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, 1, $2, $3)`,
      [target, row!.kek_id, row!.envelope],
    );
    const failure = await open(store, target).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ProviderCredentialError);
    expect(failure).toMatchObject({ code: 'unseal_failed' });
    expect(String((failure as Error).message)).not.toMatch(/accpc2|pg:provider/);
  });

  it('AAD isolation: an envelope replayed under another version fails authentication', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    await rotate(store, id, freshValue());
    const [first] = await stored(id);
    await adminPool.query(
      `UPDATE provider_credentials SET status = 'retired', retired_at = now() WHERE provider_id = $1`,
      [id],
    );
    await adminPool.query(
      `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, 2, $2, $3)`,
      [id, first!.kek_id, first!.envelope],
    );
    await expect(open(store, id)).rejects.toMatchObject({ code: 'unseal_failed' });
  });

  it('KEK rotation: the previous KEK opens old envelopes until withdrawn; new ones use the current KEK', async () => {
    const id = await provider();
    const value = freshValue();
    await rotate(new ProviderCredentialStore(kekPort, onlyOld), id, value);
    expect((await stored(id))[0]!.kek_id).toBe('k-old');

    expect((await open(new ProviderCredentialStore(kekPort, rotating), id))?.reveal()).toBe(value);
    await expect(open(new ProviderCredentialStore(kekPort, onlyNew), id)).rejects.toMatchObject({
      code: 'unseal_failed',
    });

    // Re-wrapping is a new version under the current KEK (rows are immutable apart from status).
    const rewrapped = await rotate(new ProviderCredentialStore(kekPort, rotating), id, value);
    expect(rewrapped).toMatchObject({ version: 2, kekId: 'k-new' });
    expect((await open(new ProviderCredentialStore(kekPort, onlyNew), id))?.reveal()).toBe(value);
  });

  it('refuses an invalid bind value before anything is written; the error never carries it', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    for (const bad of ['', '123456789', 'tab\there', 'naïve']) {
      const failure = await rotate(store, id, bad).catch((e: unknown) => e);
      expect(failure).toMatchObject({ code: 'value_invalid' });
      if (bad) expect(String((failure as Error).message)).not.toContain(bad);
    }
    expect(await stored(id)).toEqual([]);
  });

  it('a write without providers.credentials.manage is write_refused and stores nothing', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    const value = freshValue();
    // No user in the transaction context: RLS (and the attribution check) refuse the write.
    const failure = await inTx(appPool, (c) => store.rotate(c, id, value, platformAdmin)).catch(
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(ProviderCredentialError);
    expect(failure).toMatchObject({ code: 'write_refused' });
    expect(JSON.stringify(failure)).not.toContain(value);
    expect(String((failure as Error).message)).not.toContain(value);
    expect(await stored(id)).toEqual([]);
  });

  it('revoked, disabled or never-configured providers give the worker nothing', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const revoked = await provider();
    await rotate(store, revoked, freshValue());
    expect(await inTx(appPool, (c) => store.revoke(c, revoked), platformAdmin)).toBe(1);
    expect(await open(store, revoked)).toBeNull();
    expect(await inTx(appPool, (c) => store.status(c, revoked), platformAdmin)).toMatchObject({
      configured: false,
      version: null,
    });

    const disabled = await provider();
    await rotate(store, disabled, freshValue());
    await adminPool.query(`UPDATE providers SET status = 'disabled' WHERE id = $1`, [disabled]);
    expect(await open(store, disabled)).toBeNull();

    expect(await open(store, await provider())).toBeNull();
  });

  it('acc_app cannot read an envelope back, even inside a credential-managing transaction', async () => {
    const id = await provider();
    await rotate(new ProviderCredentialStore(kekPort, onlyNew), id, freshValue());
    await expect(
      inTx(
        appPool,
        (c) => c.query(`SELECT envelope FROM provider_credentials WHERE provider_id = $1`, [id]),
        platformAdmin,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
  // --- review round 1 (DBSEC-2, DBSEC-6, DBSEC-8) ---------------------------------------------

  it('two concurrent rotations: one wins, the other is version_conflict; one active row, nothing leaked', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    await rotate(store, id, freshValue());
    const [c1, c2] = [await appPool.connect(), await appPool.connect()];
    try {
      for (const c of [c1, c2]) {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.current_user_id', $1, true)", [platformAdmin]);
      }
      const [v1, v2] = [freshValue(), freshValue()];
      await store.rotate(c1, id, v1, platformAdmin);
      // c2 reads the same next version, then waits on c1's retired row until c1 commits.
      const second = store.rotate(c2, id, v2, platformAdmin).catch((e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await c1.query('COMMIT');
      const failure = await second;
      expect(failure).toBeInstanceOf(ProviderCredentialError);
      expect(failure).toMatchObject({ code: 'version_conflict' });
      expect(String((failure as Error).message)).not.toContain(v2);
      // The savepoint was rolled back: c2's transaction is still usable and commits nothing.
      await c2.query('COMMIT');
      expect((await stored(id)).map((r) => [r.version, r.status])).toEqual([
        [1, 'retired'],
        [2, 'active'],
      ]);
      expect((await open(store, id))?.reveal()).toBe(v1);
    } finally {
      for (const c of [c1, c2]) {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
  });

  it('a failed insert leaves the earlier active version in place (retire and insert are one unit)', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    const first = freshValue();
    await rotate(store, id, first);
    // The actor names no user: the retire runs, then the insert fails on the created_by foreign
    // key. (Soft deletion no longer serves here: since DBSEC-7 it revokes the active version.)
    const ghostActor = '00000000-0000-7000-8000-000000000000';
    const value = freshValue();
    const failure = await inTx(
      appPool,
      async (c) => {
        const result = await store.rotate(c, id, value, ghostActor).catch((e: unknown) => e);
        // The caller's transaction is still usable after the refusal.
        await c.query('SELECT 1');
        return result;
      },
      platformAdmin,
    );
    expect(failure).toMatchObject({ code: 'write_refused' });
    expect(JSON.stringify(failure)).not.toContain(value);
    expect((await stored(id)).map((r) => [r.version, r.status])).toEqual([[1, 'active']]);
  });

  it('a rotate on a simulator provider is write_refused, without leaking the value or the envelope', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const { rows } = await adminPool.query<{ id: string }>(
      `INSERT INTO providers (channel_id, name, adapter_key, status) VALUES ($1, $2, 'simulator', 'disabled') RETURNING id`,
      [smsChannel, `p1-store-${label}-sim-${providers.length}`],
    );
    providers.push(rows[0]!.id);
    const value = freshValue();
    const failure = await rotate(store, rows[0]!.id, value).catch((e: unknown) => e);
    expect(failure).toMatchObject({ code: 'write_refused' });
    const text = `${String(failure)} ${JSON.stringify(failure)} ${(failure as Error).stack ?? ''}`;
    expect(text).not.toContain(value);
    expect(text).not.toMatch(/accpc2/);
  });

  it('rotate outside a transaction block is write_refused and stores nothing', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    await expect(store.rotate(appPool, id, freshValue(), platformAdmin)).rejects.toMatchObject({
      code: 'write_refused',
    });
    expect(await stored(id)).toEqual([]);
  });

  it('the worker opens a draining provider, but not one soft-deleted after its credential was written', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const draining = await provider();
    const value = freshValue();
    await rotate(store, draining, value);
    await adminPool.query(`UPDATE providers SET status = 'draining' WHERE id = $1`, [draining]);
    expect((await open(store, draining))?.reveal()).toBe(value);

    const deleted = await provider();
    await rotate(store, deleted, freshValue());
    await adminPool.query(
      `UPDATE providers SET status = 'disabled', deleted_at = now() WHERE id = $1`,
      [deleted],
    );
    expect(await open(store, deleted)).toBeNull();
  });

  it('soft deletion revokes the active version atomically; the masked status reports none (DBSEC-7)', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    const id = await provider();
    await rotate(store, id, freshValue());
    await rotate(store, id, freshValue());
    // Deleted through acc_app by the platform administrator, as the P3 route will.
    await inTx(
      appPool,
      async (c) => {
        await c.query(`UPDATE providers SET status = 'disabled' WHERE id = $1`, [id]);
        await c.query(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]);
      },
      platformAdmin,
    );
    expect((await stored(id)).map((r) => [r.version, r.status])).toEqual([
      [1, 'retired'],
      [2, 'revoked'],
    ]);
    const status = await inTx(appPool, (c) => store.status(c, id), platformAdmin);
    expect(status).toMatchObject({ providerId: id, configured: false });
    expect(await open(store, id)).toBeNull();
  });

  it('a tampered authentication tag or ciphertext fails authentication', async () => {
    const store = new ProviderCredentialStore(kekPort, onlyNew);
    for (const part of [3, 4]) {
      const id = await provider();
      // A correctly sealed envelope for exactly (id, v1), then one character changed.
      const sealed = await sealStoredProviderCredential(kekPort, onlyNew, id, 1, freshValue());
      const segments = sealed.envelope.split('.');
      const s = segments[part]!;
      segments[part] = `${s[0] === 'A' ? 'B' : 'A'}${s.slice(1)}`;
      await adminPool.query(
        `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope) VALUES ($1, 1, $2, $3)`,
        [id, sealed.kekId, segments.join('.')],
      );
      await expect(open(store, id)).rejects.toMatchObject({ code: 'unseal_failed' });
    }
  });

  // --- threat-model remediation (migration 0072: F-1, F-2, F-3, F-4) ----------------------------
  describe('threat-model remediation (0072)', () => {
    let custodian: string;
    let manager: string;
    const roleIds: string[] = [];

    /** A platform user whose only role holds exactly `permission` (a genuine acc_app login). */
    async function plantRoleUser(permission: string, tag: string): Promise<string> {
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.provisioning','on',true)`);
        const roleId = (
          await c.query<{ id: string }>(
            `INSERT INTO roles (org_id, key, name, is_system_role, allowed_scope_types)
             VALUES (NULL, $1, 'P1 store threat-model role', false, '{platform}') RETURNING id`,
            [`p1store_${tag}_${label}`],
          )
        ).rows[0]!.id;
        roleIds.push(roleId);
        await c.query(
          `INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE key = $2`,
          [roleId, permission],
        );
        await c.query(`SELECT set_config('app.is_platform_admin','on',true)`);
        const userId = (
          await c.query<{ id: string }>(
            `INSERT INTO users (email, status, password_hash) VALUES ($1, 'active', 'not-a-login-credential') RETURNING id`,
            [`p1store-${tag}-${label}@example.test`],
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
        throw error;
      } finally {
        c.release();
      }
    }

    beforeAll(async () => {
      custodian = await plantRoleUser('providers.credentials.manage', 'custodian');
      manager = await plantRoleUser('providers.manage', 'manager');
    }, 60_000);

    afterAll(async () => {
      // Rows attributed to these users (F-4) reference them; the outer afterAll runs later.
      await adminPool.query(
        `DELETE FROM provider_credentials WHERE created_by_user_id = ANY($1::uuid[])`,
        [[custodian, manager]],
      );
      await removeIdentities(admin, [custodian, manager]);
      const d = await adminPool.connect();
      try {
        await d.query('BEGIN');
        await d.query(`SELECT set_config('app.provisioning','on',true)`);
        await d.query(`DELETE FROM role_permissions WHERE role_id = ANY($1::uuid[])`, [roleIds]);
        await d.query(`DELETE FROM roles WHERE id = ANY($1::uuid[])`, [roleIds]);
        await d.query('COMMIT');
      } finally {
        d.release();
      }
    }, 60_000);

    const revision = async () =>
      Number(
        (
          await adminPool.query<{ r: string }>(
            `SELECT revision AS r FROM provider_configuration_revision`,
          )
        ).rows[0]!.r,
      );
    const activeCount = async (id: string) =>
      Number(
        (
          await adminPool.query<{ n: string }>(
            `SELECT count(*) AS n FROM provider_credentials WHERE provider_id = $1 AND status = 'active'`,
            [id],
          )
        ).rows[0]!.n,
      );
    /** Waits until `pid` shows a lock wait (true) or `promise` settles (false). */
    async function blockedOn(pid: number, promise: Promise<unknown>): Promise<boolean> {
      let settled = false;
      void promise.then(
        () => (settled = true),
        () => (settled = true),
      );
      for (let i = 0; i < 300 && !settled; i++) {
        const { rows } = await adminPool.query<{ w: string | null }>(
          `SELECT wait_event_type AS w FROM pg_stat_activity WHERE pid = $1`,
          [pid],
        );
        if (rows[0]?.w === 'Lock') return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    }
    async function openSession(userId: string) {
      const c = await appPool.connect();
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
      const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      return { c, pid };
    }

    it('F-3: acc_dispatch cannot run the bind lookup through the store (permission denied)', async () => {
      const store = new ProviderCredentialStore(kekPort, onlyNew);
      const id = await provider();
      await rotate(store, id, freshValue());
      await expect(inTx(dispatchPool, (c) => store.openForBind(c, id))).rejects.toMatchObject({
        code: '42501',
      });
    });

    it('F-1: a custodian holding only providers.credentials.manage rotates and revokes; each bumps the revision and notifies', async () => {
      const store = new ProviderCredentialStore(kekPort, onlyNew);
      const id = await provider();
      const listener = await adminPool.connect();
      const payloads: number[] = [];
      listener.on('notification', (n) => payloads.push(Number(n.payload)));
      await listener.query('LISTEN acc_provider_configuration');
      try {
        await new Promise((resolve) => setTimeout(resolve, 100)); // the fixture's own notification
        const step = async (work: () => Promise<unknown>, expectedDelta: number) => {
          const before = await revision();
          await work();
          const after = await revision();
          for (let i = 0; i < 100 && !payloads.includes(after); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(after - before).toBe(expectedDelta);
          expect(payloads.filter((p) => p > before)).toEqual(
            Array.from({ length: expectedDelta }, (_, i) => before + i + 1),
          );
        };
        // First rotation: nothing to retire (no row changed, no bump), one insert.
        await step(() => rotate(store, id, freshValue(), custodian), 1);
        // Second rotation: a retire and an insert.
        await step(() => rotate(store, id, freshValue(), custodian), 2);
        await step(() => inTx(appPool, (c) => store.revoke(c, id), custodian), 1);
        expect(await activeCount(id)).toBe(0);
      } finally {
        await listener.query('UNLISTEN *').catch(() => undefined);
        listener.release();
      }
    });

    it('F-2: rotation first — a concurrent soft deletion waits, then revokes the rotated credential', async () => {
      const store = new ProviderCredentialStore(kekPort, onlyNew);
      const id = await provider('disabled');
      await rotate(store, id, freshValue(), custodian);
      const writer = await openSession(custodian);
      const deleter = await openSession(manager);
      try {
        await store.rotate(writer.c, id, freshValue(), custodian);
        const deletion = deleter.c.query(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [
          id,
        ]);
        expect(await blockedOn(deleter.pid, deletion)).toBe(true);
        await writer.c.query('COMMIT');
        await deletion;
        await deleter.c.query('COMMIT');
      } finally {
        for (const s of [writer, deleter]) {
          await s.c.query('ROLLBACK').catch(() => undefined);
          s.c.release();
        }
      }
      expect(await activeCount(id)).toBe(0);
      expect((await stored(id)).map((r) => [r.version, r.status])).toEqual([
        [1, 'retired'],
        [2, 'revoked'],
      ]);
    });

    it('F-2: deletion first — a concurrent rotation waits, then is write_refused; the earlier version stays revoked', async () => {
      const store = new ProviderCredentialStore(kekPort, onlyNew);
      const id = await provider('disabled');
      await rotate(store, id, freshValue(), custodian);
      const writer = await openSession(custodian);
      const deleter = await openSession(manager);
      const value = freshValue();
      try {
        await deleter.c.query(`UPDATE providers SET deleted_at = now() WHERE id = $1`, [id]);
        const rotation = store.rotate(writer.c, id, value, custodian).catch((e: unknown) => e);
        expect(await blockedOn(writer.pid, rotation)).toBe(true);
        await deleter.c.query('COMMIT');
        const failure = await rotation;
        expect(failure).toBeInstanceOf(ProviderCredentialError);
        expect(failure).toMatchObject({ code: 'write_refused' });
        expect(JSON.stringify(failure)).not.toContain(value);
        await writer.c.query('COMMIT'); // the savepoint was rolled back: nothing to commit
      } finally {
        for (const s of [writer, deleter]) {
          await s.c.query('ROLLBACK').catch(() => undefined);
          s.c.release();
        }
      }
      expect(await activeCount(id)).toBe(0);
      expect((await stored(id)).map((r) => [r.version, r.status])).toEqual([[1, 'revoked']]);
    });

    it('F-4: an actor other than the session user is refused by the database; a missing one by the store, before SQL', async () => {
      const store = new ProviderCredentialStore(kekPort, onlyNew);
      const id = await provider();
      const value = freshValue();
      const mismatch = await inTx(
        appPool,
        (c) => store.rotate(c, id, value, platformAdmin),
        custodian,
      ).catch((e: unknown) => e);
      expect(mismatch).toMatchObject({ code: 'write_refused' });
      expect(JSON.stringify(mismatch)).not.toContain(value);
      const missing = await inTx(
        appPool,
        (c) => store.rotate(c, id, value, null as unknown as string),
        custodian,
      ).catch((e: unknown) => e);
      expect(missing).toMatchObject({ code: 'actor_required' });
      expect(await stored(id)).toEqual([]);
      // The custodian naming itself succeeds and is recorded as the creator.
      await rotate(store, id, value, custodian);
      expect(
        (
          await adminPool.query(
            `SELECT created_by_user_id FROM provider_credentials WHERE provider_id = $1`,
            [id],
          )
        ).rows,
      ).toEqual([{ created_by_user_id: custodian }]);
    });
  });
});
