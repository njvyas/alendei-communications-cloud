/**
 * `npm run db:roles:reconcile` — the explicit, separately invoked command that
 * grants LOGIN and sets the passwords of acc_app, acc_auth, acc_relay and
 * acc_dispatch, and keeps the definer-owner roles (SMPP P1, 0071) NOLOGIN with no
 * password and no membership. Cluster-global: it affects every database on the server.
 *
 * Guards (see `planRoleReconcile`): explicit target confirmation
 * (`ACC_ROLE_RECONCILE_TARGET` = the database named by `DATABASE_ADMIN_URL`),
 * no clone/throwaway/reference database, no test context except an ephemeral
 * CI container, and every password variable present — there is no fallback.
 *
 * Order (AC1-2, review of ac1cf97): one connection, one transaction. Every definer-owner check
 * (attributes, memberships, ownership) runs first; the LOGIN grants are the final step. A refusal
 * issues no LOGIN statement and rolls back everything, so no role (acc_dispatch included) is left
 * with a new LOGIN. acc_smpp_session never receives LOGIN here (P2 pre-LOGIN gate only).
 */
import { Pool } from 'pg';

import { loadCliEnv } from './_env';
import { planRoleReconcile, reconcileRoleActivation } from './role-reconcile';

async function main(): Promise<void> {
  loadCliEnv();
  const plan = planRoleReconcile(process.env);

  const pool = new Pool({
    connectionString: process.env.DATABASE_ADMIN_URL,
    max: 1,
    application_name: 'acc-roles-reconcile',
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      await reconcileRoleActivation(client, plan.credentials);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    console.log(
      'Definer-owner roles verified inert (NOLOGIN, no password, no membership, expected ownership only).',
    );
    console.log(
      `Roles reconciled (cluster-wide, via ${plan.database}): ${plan.credentials.map((c) => c.role).join(', ')}`,
    );
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
