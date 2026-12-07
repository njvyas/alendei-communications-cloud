import type { Pool, PoolClient } from 'pg';

import {
  DefinerOwnerPostureRefused,
  REFERENCE_DATABASES,
  RoleReconcileRefused,
  planRoleReconcile,
  reconcileDefinerOwnerRoles,
  reconcileRoleActivation,
  reconcileRoles,
} from './role-reconcile';

const PASSWORDS = {
  DATABASE_APP_PASSWORD: 'app-secret',
  DATABASE_AUTH_PASSWORD: 'auth-secret',
  DATABASE_RELAY_PASSWORD: 'relay-secret',
  DATABASE_DISPATCH_PASSWORD: 'dispatch-secret',
  DATABASE_DELIVERY_PASSWORD: 'delivery-secret',
};

const base = (database = 'acc') => ({
  APP_ENV: 'development',
  DATABASE_ADMIN_URL: `postgres://owner:pw@localhost:5432/${database}`,
  ACC_ROLE_RECONCILE_TARGET: database,
  ...PASSWORDS,
});

const refusal = (env: Record<string, string | undefined>): string => {
  try {
    planRoleReconcile(env);
    return '';
  } catch (error) {
    expect(error).toBeInstanceOf(RoleReconcileRefused);
    return (error as RoleReconcileRefused).reasons.join('\n');
  }
};

describe('planRoleReconcile — deliberate, targeted, never in tests, clones or references', () => {
  it('allows an explicitly confirmed development target with every password', () => {
    const plan = planRoleReconcile(base());
    expect(plan.database).toBe('acc');
    expect(plan.credentials.map((c) => c.role)).toEqual([
      'acc_app',
      'acc_auth',
      'acc_relay',
      'acc_dispatch',
      'acc_delivery',
    ]);
  });

  it('refuses without the explicit target confirmation', () => {
    expect(refusal({ ...base(), ACC_ROLE_RECONCILE_TARGET: undefined })).toContain(
      'ACC_ROLE_RECONCILE_TARGET must be set',
    );
  });

  it('refuses when the confirmation names a different database', () => {
    expect(refusal({ ...base(), ACC_ROLE_RECONCILE_TARGET: 'acc_other' })).toContain(
      'does not match',
    );
  });

  it('refuses without DATABASE_ADMIN_URL', () => {
    expect(refusal({ ...base(), DATABASE_ADMIN_URL: undefined })).toContain(
      'DATABASE_ADMIN_URL must be set',
    );
  });

  it.each([
    ['a with-db-clone clone', 'acc_clone_436072f90852', 'with-db-clone clone'],
    [
      'a clone of the reference template',
      'acc_r015_base_clone_0123456789ab',
      'with-db-clone clone',
    ],
    ['a throwaway database', 'acc_tmp_rebuild', 'throwaway database'],
  ])('refuses %s', (_label, database, message) => {
    expect(refusal(base(database))).toContain(message);
  });

  it.each(REFERENCE_DATABASES.map((d) => [d]))('refuses the reference database %s', (database) => {
    expect(refusal(base(database))).toContain('reference database');
  });

  it.each([
    ['APP_ENV=test', { APP_ENV: 'test' }],
    ['NODE_ENV=test', { NODE_ENV: 'test' }],
    ['APP_ENV=test with CI=true but no opt-in', { APP_ENV: 'test', CI: 'true' }],
    [
      'APP_ENV=test with the opt-in but not on CI',
      { APP_ENV: 'test', ACC_ROLE_RECONCILE_EPHEMERAL_CI: '1' },
    ],
  ])('refuses a test context: %s', (_label, extra) => {
    expect(refusal({ ...base(), ...extra })).toContain('test contexts are refused');
  });

  it('refuses the CI opt-in outside CI, even in development', () => {
    expect(refusal({ ...base(), ACC_ROLE_RECONCILE_EPHEMERAL_CI: '1' })).toContain(
      'only accepted when CI=true',
    );
  });

  it('allows only the ephemeral CI container: CI=true, the opt-in and the confirmation', () => {
    const plan = planRoleReconcile({
      ...base(),
      APP_ENV: 'test',
      NODE_ENV: 'test',
      CI: 'true',
      ACC_ROLE_RECONCILE_EPHEMERAL_CI: '1',
    });
    expect(plan.credentials).toHaveLength(5);
  });

  it.each(Object.keys(PASSWORDS))(
    'refuses when %s is missing — there is no fallback password',
    (variable) => {
      expect(refusal({ ...base(), [variable]: undefined })).toContain(`${variable} must be set`);
    },
  );

  it.each(Object.keys(PASSWORDS))('refuses when %s is blank', (variable) => {
    expect(refusal({ ...base(), [variable]: '   ' })).toContain(`${variable} must be set`);
  });

  it('refuses when the Phase 5.0 delivery role has no password (it was created NOLOGIN by 0044)', () => {
    const reasons = refusal({ ...base(), DATABASE_DELIVERY_PASSWORD: undefined });
    expect(reasons).toContain('DATABASE_DELIVERY_PASSWORD must be set for acc_delivery');
  });

  it('never invents the old dispatch default', () => {
    const reasons = refusal({ ...base(), DATABASE_DISPATCH_PASSWORD: undefined });
    expect(reasons).toContain('DATABASE_DISPATCH_PASSWORD must be set for acc_dispatch');
  });
});

describe('reconcileRoles — alters only existing, allowlisted roles', () => {
  const fakePool = (existing: string[]) => {
    const statements: string[] = [];
    const pool = {
      query: jest.fn(async (text: string, params?: unknown[]) => {
        statements.push(text);
        if (text.startsWith('SELECT rolname FROM pg_roles')) {
          return { rows: existing.map((rolname) => ({ rolname })) };
        }
        if (text.startsWith('SELECT quote_literal'))
          return { rows: [{ literal: `'${String(params?.[0])}'` }] };
        return { rows: [] };
      }),
    };
    return { pool: pool as unknown as Pool, statements };
  };
  const credentials = planRoleReconcile(base()).credentials;

  it('issues exactly one ALTER ROLE … LOGIN PASSWORD per role and never creates a role', async () => {
    const { pool, statements } = fakePool([
      'acc_app',
      'acc_auth',
      'acc_relay',
      'acc_dispatch',
      'acc_delivery',
    ]);
    await reconcileRoles(pool, credentials);
    const alters = statements.filter((s) => s.startsWith('ALTER ROLE'));
    expect(alters.map((s) => s.split(' ')[2])).toEqual([
      'acc_app',
      'acc_auth',
      'acc_relay',
      'acc_dispatch',
      'acc_delivery',
    ]);
    expect(alters.every((s) => / LOGIN PASSWORD '/.test(s))).toBe(true);
    expect(statements.some((s) => /CREATE\s+ROLE/i.test(s))).toBe(false);
  });

  it('refuses, altering nothing, when a role does not exist', async () => {
    const { pool, statements } = fakePool(['acc_app', 'acc_auth', 'acc_relay']);
    await expect(reconcileRoles(pool, credentials)).rejects.toThrow('roles missing');
    expect(statements.some((s) => s.startsWith('ALTER ROLE'))).toBe(false);
  });

  it('refuses a role outside the fixed allowlist before any statement', async () => {
    const { pool, statements } = fakePool(['postgres']);
    await expect(reconcileRoles(pool, [{ role: 'postgres', password: 'x' }])).rejects.toThrow(
      'unknown role',
    );
    expect(statements).toEqual([]);
  });
});

const OWNER = 'acc_smpp_credential_owner';
const BIND = 'function public.app_smpp_bind_credential(pg_catalog.uuid)';
type Owned = {
  owner: string;
  scope: 'here' | 'shared' | 'other';
  dbid: string;
  classid: string;
  object: string | null;
};
const ownedHere = (object: string, classid = 'pg_proc'): Owned => ({
  owner: OWNER,
  scope: 'here',
  dbid: '16385',
  classid,
  object,
});
const EXPECTED_OWNED: Owned[] = [ownedHere(BIND)];

/** Answers the role, membership, ownership and overload queries; records every statement. */
const fakeOwnerPool = (options: {
  existing: string[];
  memberships?: { member: string; role: string }[];
  owned?: Owned[];
  overloads?: string[];
}) => {
  const statements: string[] = [];
  const pool = {
    query: jest.fn(async (text: string, params?: unknown[]) => {
      statements.push(text);
      if (text.startsWith('SELECT rolname FROM pg_roles'))
        return { rows: options.existing.map((rolname) => ({ rolname })) };
      if (text.includes('pg_auth_members')) return { rows: options.memberships ?? [] };
      if (text.includes('pg_shdepend')) return { rows: options.owned ?? EXPECTED_OWNED };
      if (text.includes('AS signature'))
        return { rows: (options.overloads ?? []).map((signature) => ({ signature })) };
      if (text.startsWith('SELECT quote_literal'))
        return { rows: [{ literal: `'${String(params?.[0])}'` }] };
      return { rows: [] };
    }),
  };
  return { pool: pool as unknown as Pool, statements };
};

describe('reconcileDefinerOwnerRoles — SMPP P1 (0071): definer owners stay inert', () => {
  const fakePool = fakeOwnerPool;

  it('enforces NOLOGIN, no password and no attribute on the owner, and grants nothing', async () => {
    const { pool, statements } = fakePool({ existing: ['acc_smpp_credential_owner'] });
    await reconcileDefinerOwnerRoles(pool);
    const alters = statements.filter((s) => s.startsWith('ALTER ROLE'));
    expect(alters).toEqual([
      'ALTER ROLE acc_smpp_credential_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL',
    ]);
    expect(statements.some((s) => /\bGRANT\b|\bCREATE\s+ROLE\b|\bLOGIN PASSWORD '/i.test(s))).toBe(
      false,
    );
  });

  it('refuses when any role is a member of the owner, naming the membership', async () => {
    const { pool } = fakePool({
      existing: ['acc_smpp_credential_owner'],
      memberships: [{ member: 'acc_dispatch', role: 'acc_smpp_credential_owner' }],
    });
    const error = await reconcileDefinerOwnerRoles(pool).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DefinerOwnerPostureRefused);
    expect((error as DefinerOwnerPostureRefused).reasons).toEqual([
      'acc_dispatch is a member of acc_smpp_credential_owner: a definer owner takes part in no membership',
    ]);
  });

  it('refuses, altering nothing, when the owner role does not exist', async () => {
    const { pool, statements } = fakePool({ existing: [] });
    await expect(reconcileDefinerOwnerRoles(pool)).rejects.toThrow('definer-owner roles missing');
    expect(statements.some((s) => s.startsWith('ALTER ROLE'))).toBe(false);
  });

  it.each(['INHERIT', 'SET', 'ADMIN', 'no-option'])(
    'AC1-1: refuses any membership row on the owner (%s; options are not consulted — real-catalogue cases are in smpp-p1-threat-model.int-spec)',
    async () => {
      const { pool } = fakePool({
        existing: [OWNER],
        memberships: [{ member: 'acc_dispatch', role: OWNER }],
      });
      await expect(reconcileDefinerOwnerRoles(pool)).rejects.toBeInstanceOf(
        DefinerOwnerPostureRefused,
      );
    },
  );

  it('AC1-3: accepts exactly the expected ownership (the bind lookup)', async () => {
    const { pool } = fakePool({ existing: [OWNER] });
    await expect(reconcileDefinerOwnerRoles(pool)).resolves.toBeUndefined();
  });

  it.each<[string, Partial<Parameters<typeof fakeOwnerPool>[0]>, string]>([
    [
      'another owned object here',
      { owned: [...EXPECTED_OWNED, ownedHere('table public.t', 'pg_class')] },
      `${OWNER} owns table public.t: a definer owner owns exactly ${BIND}`,
    ],
    [
      'an owned overload here',
      {
        owned: [...EXPECTED_OWNED, ownedHere('function public.app_smpp_bind_credential(text)')],
      },
      `${OWNER} owns function public.app_smpp_bind_credential(text): a definer owner owns exactly ${BIND}`,
    ],
    ['the bind lookup not owned', { owned: [] }, `${OWNER} does not own ${BIND}`],
    [
      'a shared object',
      {
        owned: [
          ...EXPECTED_OWNED,
          { owner: OWNER, scope: 'shared', dbid: '0', classid: 'pg_database', object: null },
        ],
      },
      `${OWNER} owns a shared object (pg_database): a definer owner owns none`,
    ],
    [
      'two functions in another database',
      {
        owned: [
          ...EXPECTED_OWNED,
          { owner: OWNER, scope: 'other', dbid: '5', classid: 'pg_proc', object: null },
          { owner: OWNER, scope: 'other', dbid: '5', classid: 'pg_proc', object: null },
        ],
      },
      `${OWNER} owns 2 object(s) (pg_proc) in another database (oid 5): at most 1 function(s) expected`,
    ],
    [
      'a non-function in another database',
      {
        owned: [
          ...EXPECTED_OWNED,
          { owner: OWNER, scope: 'other', dbid: '5', classid: 'pg_class', object: null },
        ],
      },
      `${OWNER} owns 1 object(s) (pg_class) in another database (oid 5): at most 1 function(s) expected`,
    ],
    [
      'an overload owned by anyone',
      { overloads: ['app_smpp_bind_credential(text)'] },
      `another function shares the name of ${OWNER}'s public.app_smpp_bind_credential(pg_catalog.uuid): app_smpp_bind_credential(text) (an overload is refused, whoever owns it)`,
    ],
  ])('AC1-3: refuses %s, naming it', async (_, options, reason) => {
    const { pool } = fakePool({ existing: [OWNER], ...options });
    const error = await reconcileDefinerOwnerRoles(pool).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DefinerOwnerPostureRefused);
    expect((error as DefinerOwnerPostureRefused).reasons).toEqual([reason]);
  });

  it('AC1-3: one function in another database (its own copy) is accepted', async () => {
    const { pool } = fakePool({
      existing: [OWNER],
      owned: [
        ...EXPECTED_OWNED,
        { owner: OWNER, scope: 'other', dbid: '5', classid: 'pg_proc', object: null },
      ],
    });
    await expect(reconcileDefinerOwnerRoles(pool)).resolves.toBeUndefined();
  });

  it('reconcileRoles can never give a definer owner LOGIN or a password', async () => {
    const { pool, statements } = fakePool({ existing: ['acc_smpp_credential_owner'] });
    await expect(
      reconcileRoles(pool, [{ role: 'acc_smpp_credential_owner', password: 'x' }]),
    ).rejects.toThrow('unknown role');
    expect(statements).toEqual([]);
  });
});

describe('reconcileRoleActivation — AC1-2: every check before any LOGIN', () => {
  const credentials = planRoleReconcile(base()).credentials;
  const ALL = ['acc_app', 'acc_auth', 'acc_relay', 'acc_dispatch', 'acc_delivery', OWNER];
  const isLogin = (s: string) => / LOGIN PASSWORD /.test(s);

  it('issues the LOGIN grants last, after the membership and ownership checks', async () => {
    const { pool, statements } = fakeOwnerPool({ existing: ALL });
    await reconcileRoleActivation(pool as unknown as PoolClient, credentials);
    const firstLogin = statements.findIndex(isLogin);
    const lastCheck = Math.max(
      ...statements.map((s, i) =>
        s.includes('pg_auth_members') || s.includes('pg_shdepend') || s.includes('AS signature')
          ? i
          : -1,
      ),
    );
    expect(firstLogin).toBeGreaterThan(lastCheck);
    expect(statements.filter(isLogin)).toHaveLength(5);
  });

  it.each<[string, Partial<Parameters<typeof fakeOwnerPool>[0]>]>([
    ['a member of the owner', { memberships: [{ member: 'acc_dispatch', role: OWNER }] }],
    [
      'an unexpected owned object',
      { owned: [...EXPECTED_OWNED, ownedHere('schema s', 'pg_namespace')] },
    ],
    ['an overload', { overloads: ['app_smpp_bind_credential(text)'] }],
    ['a missing owner role', { existing: ALL.filter((r) => r !== OWNER) }],
  ])('a refused preflight (%s) issues no LOGIN statement at all', async (_, options) => {
    const { pool, statements } = fakeOwnerPool({ existing: ALL, ...options });
    await expect(
      reconcileRoleActivation(pool as unknown as PoolClient, credentials),
    ).rejects.toThrow();
    expect(statements.filter(isLogin)).toEqual([]);
  });

  it('acc_smpp_session is refused before any statement (LOGIN only via the P2 gate)', async () => {
    const { pool, statements } = fakeOwnerPool({ existing: [...ALL, 'acc_smpp_session'] });
    await expect(
      reconcileRoles(pool, [{ role: 'acc_smpp_session', password: 'x' }]),
    ).rejects.toThrow('only the P2 pre-LOGIN security gate may');
    expect(statements).toEqual([]);
  });
});
