/**
 * Role reconciliation: grants LOGIN and sets the password of the four
 * application roles. This is the ONLY module that changes PostgreSQL roles.
 *
 * Roles are cluster-global: `ALTER ROLE` affects every database on the server,
 * whichever database the connection names. Schema migration therefore never
 * does this (`migrate.ts` is schema-only); it is a separate, deliberate
 * command (`npm run db:roles:reconcile`) guarded by `planRoleReconcile`.
 */
import type { Pool, PoolClient } from 'pg';

import { DB_ROLES, DEFINER_OWNER_EXPECTED_OBJECTS, DEFINER_OWNER_ROLES } from '../constants';

/** A pool or a single connection; `reconcileRoleActivation` runs on one connection, in one transaction. */
export type Queryable = Pool | PoolClient;

/** Reference/template databases that must never be the target. */
export const REFERENCE_DATABASES: readonly string[] = Object.freeze([
  'acc_r015_base',
  'acc_gateb',
  'acc_p23',
  'acc_p23_fresh',
  'acc_p24',
  'acc_p24_fresh',
]);

/** `scripts/with-db-clone.mjs` clones: `<template>_clone_<12 hex>`. */
const CLONE_DATABASE = /_clone_[0-9a-f]{12}$/;
/** Throwaway databases (`TESTING.md` §6q naming rule). */
const THROWAWAY_DATABASE = /^acc_tmp_/;

/** Which environment variable carries each role's password. No defaults exist. */
export const ROLE_PASSWORD_VARIABLES: ReadonlyArray<readonly [string, string]> = Object.freeze([
  [DB_ROLES.APP, 'DATABASE_APP_PASSWORD'],
  [DB_ROLES.AUTH, 'DATABASE_AUTH_PASSWORD'],
  [DB_ROLES.RELAY, 'DATABASE_RELAY_PASSWORD'],
  [DB_ROLES.DISPATCH, 'DATABASE_DISPATCH_PASSWORD'],
  [DB_ROLES.DELIVERY, 'DATABASE_DELIVERY_PASSWORD'],
] as const);

export interface RoleCredential {
  readonly role: string;
  readonly password: string;
}

export interface RoleReconcilePlan {
  readonly database: string;
  readonly credentials: readonly RoleCredential[];
}

export class RoleReconcileRefused extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`Refusing role reconciliation:\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
    this.name = 'RoleReconcileRefused';
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function databaseOf(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname.slice(1)) || null;
  } catch {
    return null;
  }
}

/**
 * Decides whether reconciliation may run, and with which credentials. Pure.
 *
 * Refuses unless ALL hold:
 * - `ACC_ROLE_RECONCILE_TARGET` names exactly the database in `DATABASE_ADMIN_URL`
 *   (deliberate enablement plus an explicit target);
 * - the target is not a with-db-clone clone, an `acc_tmp_*` database or a
 *   reference database;
 * - the context is not a test (`APP_ENV`/`NODE_ENV` = `test`), except an
 *   ephemeral CI service container: `CI=true` and `ACC_ROLE_RECONCILE_EPHEMERAL_CI=1`;
 *   the CI flag is itself refused anywhere else;
 * - every role's password variable is set and non-blank (no fallback exists).
 */
export function planRoleReconcile(env: Env): RoleReconcilePlan {
  const reasons: string[] = [];
  const adminUrl = env.DATABASE_ADMIN_URL;
  const database = adminUrl ? databaseOf(adminUrl) : null;
  if (!adminUrl) reasons.push('DATABASE_ADMIN_URL must be set');
  else if (!database) reasons.push('DATABASE_ADMIN_URL must name a database');

  const target = env.ACC_ROLE_RECONCILE_TARGET;
  if (!target) {
    reasons.push('ACC_ROLE_RECONCILE_TARGET must be set to the target database name');
  } else if (database && target !== database) {
    reasons.push(
      `ACC_ROLE_RECONCILE_TARGET (${target}) does not match the DATABASE_ADMIN_URL database (${database})`,
    );
  }

  if (database) {
    if (CLONE_DATABASE.test(database)) reasons.push(`${database} is a with-db-clone clone`);
    if (THROWAWAY_DATABASE.test(database)) reasons.push(`${database} is a throwaway database`);
    if (REFERENCE_DATABASES.includes(database)) reasons.push(`${database} is a reference database`);
  }

  const ephemeralCi = env.ACC_ROLE_RECONCILE_EPHEMERAL_CI === '1';
  const isCi = env.CI === 'true';
  if (ephemeralCi && !isCi) {
    reasons.push('ACC_ROLE_RECONCILE_EPHEMERAL_CI is only accepted when CI=true');
  }
  const testContext = env.APP_ENV === 'test' || env.NODE_ENV === 'test';
  if (testContext && !(ephemeralCi && isCi)) {
    reasons.push('test contexts are refused (only an ephemeral CI container may opt in)');
  }

  const credentials: RoleCredential[] = [];
  for (const [role, variable] of ROLE_PASSWORD_VARIABLES) {
    const password = env[variable];
    if (!password || password.trim() === '') reasons.push(`${variable} must be set for ${role}`);
    else credentials.push({ role, password });
  }

  if (reasons.length > 0) throw new RoleReconcileRefused(reasons);
  return { database: database!, credentials };
}

/** Rejects an identifier that is not one of our own fixed role names. */
function assertKnownRole(role: string): void {
  const known: readonly string[] = Object.values(DB_ROLES);
  if (!known.includes(role)) {
    throw new Error(`refusing to alter unknown role "${role}"`);
  }
}

/**
 * Grants LOGIN and sets each password. Every role must already exist (the
 * migrations create them NOLOGIN); a missing role is refused, never created.
 *
 * Call it through `reconcileRoleActivation`, which runs every posture check first (AC1-2).
 * `acc_smpp_session` is refused here outright: it receives LOGIN only through the P2 pre-LOGIN
 * security gate (ADR-017 amendment §2.6.3), never through this command.
 */
export async function reconcileRoles(
  pool: Queryable,
  credentials: readonly RoleCredential[],
): Promise<void> {
  for (const { role } of credentials) assertKnownRole(role);
  if (credentials.some(({ role }) => role === DB_ROLES.SMPP_SESSION)) {
    throw new Error(
      `refusing to give ${DB_ROLES.SMPP_SESSION} LOGIN: only the P2 pre-LOGIN security gate may (ADR-017 amendment §2.6.3)`,
    );
  }
  const { rows } = await pool.query<{ rolname: string }>(
    'SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])',
    [credentials.map((c) => c.role)],
  );
  const present = new Set(rows.map((r) => r.rolname));
  const missing = credentials.filter((c) => !present.has(c.role)).map((c) => c.role);
  if (missing.length > 0) {
    throw new Error(`roles missing (run npm run db:migrate first): ${missing.join(', ')}`);
  }

  for (const { role, password } of credentials) {
    // `ALTER ROLE` takes no bind parameters, so the password is escaped by
    // PostgreSQL itself via quote_literal rather than by string handling here.
    // The role name is safe by construction: it came from the allowlist above.
    const literal = (
      await pool.query<{ literal: string }>('SELECT quote_literal($1::text) AS literal', [password])
    ).rows[0]?.literal;
    if (!literal) throw new Error(`failed to quote password for role ${role}`);
    await pool.query(`ALTER ROLE ${role} LOGIN PASSWORD ${literal}`);
  }
}

/** A definer-owner role that broke its posture; the reconcile refuses rather than repairs it. */
export class DefinerOwnerPostureRefused extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`Refusing role reconciliation:\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
    this.name = 'DefinerOwnerPostureRefused';
  }
}

/**
 * Keeps every definer-owner role (`DEFINER_OWNER_ROLES`) inert, then verifies it.
 *
 * - Enforces the attributes: `NOLOGIN`, no password, no superuser, database, role, replication
 *   or BYPASSRLS attribute, `NOINHERIT`. Idempotent; it never grants anything.
 * - Refuses (throws, after the attribute statement) when any role is a member of a definer owner,
 *   or a definer owner is a member of any role, whatever the membership options (INHERIT, SET,
 *   ADMIN, or none). A member could `SET ROLE` to the owner, or inherit its privileges, and read
 *   what the owner's functions read; a membership is removed by a person, never silently here.
 * - AC1-3: refuses when a definer owner owns anything but `DEFINER_OWNER_EXPECTED_OBJECTS` in the
 *   target database (every object type, via `pg_shdepend`), owns a shared object, owns more
 *   functions than expected (and anything but functions) in another database of the cluster, or
 *   when another function shares an expected function's name (an overload, whoever owns it).
 *   Another database's objects cannot be named from here, so there they are only counted.
 * - Refuses when a definer owner does not exist (run `npm run db:migrate` first).
 */
export async function reconcileDefinerOwnerRoles(pool: Queryable): Promise<void> {
  const owners: readonly string[] = Object.values(DEFINER_OWNER_ROLES);
  const { rows } = await pool.query<{ rolname: string }>(
    'SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])',
    [owners],
  );
  const present = new Set(rows.map((r) => r.rolname));
  const missing = owners.filter((role) => !present.has(role));
  if (missing.length > 0) {
    throw new Error(
      `definer-owner roles missing (run npm run db:migrate first): ${missing.join(', ')}`,
    );
  }
  for (const role of owners) {
    // The role name is safe by construction: it comes from the fixed constant above.
    await pool.query(
      `ALTER ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL`,
    );
  }
  const memberships = await pool.query<{ member: string; role: string }>(
    `SELECT m.rolname AS member, r.rolname AS role
       FROM pg_auth_members am
       JOIN pg_roles m ON m.oid = am.member
       JOIN pg_roles r ON r.oid = am.roleid
      WHERE m.rolname = ANY($1::text[]) OR r.rolname = ANY($1::text[])
      ORDER BY 1, 2`,
    [owners],
  );
  const reasons = memberships.rows.map(
    (m) => `${m.member} is a member of ${m.role}: a definer owner takes part in no membership`,
  );
  reasons.push(...(await definerOwnerOwnershipReasons(pool, owners)));
  if (reasons.length > 0) throw new DefinerOwnerPostureRefused(reasons);
}

/** AC1-3: what each definer owner owns, against `DEFINER_OWNER_EXPECTED_OBJECTS`. */
async function definerOwnerOwnershipReasons(
  pool: Queryable,
  owners: readonly string[],
): Promise<string[]> {
  const owned = await pool.query<{
    owner: string;
    scope: 'here' | 'shared' | 'other';
    dbid: string;
    classid: string;
    object: string | null;
  }>(
    `SELECT r.rolname AS owner,
            CASE WHEN d.dbid = 0 THEN 'shared'
                 WHEN d.dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) THEN 'here'
                 ELSE 'other' END AS scope,
            d.dbid::text AS dbid,
            d.classid::regclass::text AS classid,
            CASE WHEN d.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
                 THEN (SELECT o.type || ' ' || o.identity FROM pg_identify_object(d.classid, d.objid, d.objsubid) o)
            END AS object
       FROM pg_shdepend d
       JOIN pg_roles r ON r.oid = d.refobjid
      WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'o' AND r.rolname = ANY($1::text[])
      ORDER BY 1, 2, 3, 5`,
    [owners],
  );
  const reasons: string[] = [];
  for (const owner of owners) {
    const expected = DEFINER_OWNER_EXPECTED_OBJECTS[owner] ?? [];
    const rows = owned.rows.filter((row) => row.owner === owner);
    const here = rows.filter((row) => row.scope === 'here').map((row) => row.object ?? '?');
    for (const object of here.filter((o) => !expected.includes(o))) {
      reasons.push(`${owner} owns ${object}: a definer owner owns exactly ${expected.join(', ')}`);
    }
    for (const object of expected.filter((o) => !here.includes(o))) {
      reasons.push(`${owner} does not own ${object}`);
    }
    for (const row of rows.filter((r) => r.scope === 'shared')) {
      reasons.push(`${owner} owns a shared object (${row.classid}): a definer owner owns none`);
    }
    const perDatabase = new Map<string, string[]>();
    for (const row of rows.filter((r) => r.scope === 'other')) {
      perDatabase.set(row.dbid, [...(perDatabase.get(row.dbid) ?? []), row.classid]);
    }
    for (const [dbid, classes] of perDatabase) {
      if (classes.some((c) => c !== 'pg_proc') || classes.length > expected.length) {
        reasons.push(
          `${owner} owns ${classes.length} object(s) (${[...new Set(classes)].join(', ')}) in another database (oid ${dbid}): at most ${expected.length} function(s) expected`,
        );
      }
    }
    // Overloads: any other function bearing an expected function's name, whoever owns it.
    for (const object of expected.filter((o) => o.startsWith('function '))) {
      const signature = object.slice('function '.length);
      const overloads = await pool.query<{ signature: string }>(
        `SELECT p.oid::regprocedure::text AS signature
           FROM pg_proc p
          WHERE p.proname = split_part(split_part($1::text, '(', 1), '.', 2)
            AND p.oid IS DISTINCT FROM to_regprocedure($1::text)
          ORDER BY 1`,
        [signature],
      );
      for (const { signature: other } of overloads.rows) {
        reasons.push(
          `another function shares the name of ${owner}'s ${signature}: ${other} (an overload is refused, whoever owns it)`,
        );
      }
    }
  }
  return reasons;
}

/**
 * AC1-2: the complete activation, in order, on ONE connection inside the caller's transaction:
 * every definer-owner posture check (attributes, memberships, ownership) first, and only then
 * the LOGIN grants, as the final step. A refusal therefore leaves no role with a new LOGIN —
 * the LOGIN statements are never issued — and the caller's ROLLBACK undoes the attribute
 * statement too.
 */
export async function reconcileRoleActivation(
  client: PoolClient,
  credentials: readonly RoleCredential[],
): Promise<void> {
  await reconcileDefinerOwnerRoles(client);
  await reconcileRoles(client, credentials);
}
