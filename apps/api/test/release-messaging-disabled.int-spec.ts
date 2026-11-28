import './release-messaging.env';

/**
 * Release 1 (CTO decision G-1, 28-Nov-2026): with `RELEASE_MESSAGING_DISABLED=true`, every route
 * that can send a message, activate a provider for sending or start outbound automation answers
 * 409 `MESSAGING_NOT_AVAILABLE` to an authenticated caller — before validation, idempotency or any
 * write — while an unauthenticated caller still gets 401 and unguarded routes keep working.
 * Disposable clones only.
 */
import { ERROR_CODES, PLATFORM_ROLE_KEYS } from '@acc/contracts';
import { schema } from '@acc/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import request from 'supertest';
import { uuidv7 } from 'uuidv7';

import {
  PASSWORD,
  PREFIX,
  createTenant,
  destroyTenant,
  removeIdentities,
  startHarness,
  type Harness,
  type TenantFixture,
} from './auth-harness';
import { AppConfigService } from '../src/config/app-config.service';
import { CredentialService } from '../src/iam/credential.service';

const url = (p: string) => `/${PREFIX}${p}`;

describe('Release 1 G-1: RELEASE_MESSAGING_DISABLED refuses sending and outbound execution', () => {
  let h: Harness;
  let A: TenantFixture;
  let tenantToken: string;
  let platformToken: string;
  let platformUser: string;
  const id = () => uuidv7();

  const http = () => request(h.app.getHttpServer());
  const login = async (email: string) => {
    await h.clearRateLimits();
    const res = await http().post(url('/auth/login')).send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.accessToken as string;
  };
  const counts = async () =>
    (
      await h.admin.execute<Record<string, string>>(
        sql`SELECT (SELECT count(*) FROM messages)::text AS messages,
                   (SELECT count(*) FROM providers)::text AS providers,
                   (SELECT count(*) FROM organization_provider_assignments)::text AS assignments,
                   (SELECT count(*) FROM journey_executions)::text AS executions,
                   (SELECT count(*) FROM idempotency_keys)::text AS idempotency`,
      )
    ).rows[0];

  beforeAll(async () => {
    h = await startHarness();
    const credentials = h.app.get(CredentialService);
    A = await createTenant(h.admin, 'r1g1', credentials);
    tenantToken = await login(A.email);
    const email = `r1g1-platform-${uuidv7().slice(-12)}@example.test`;
    platformUser = await h.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.is_platform_admin','on',true)`);
      const [role] = await tx
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(
          and(
            eq(schema.roles.key, PLATFORM_ROLE_KEYS.ALENDEI_SUPER_ADMIN),
            isNull(schema.roles.orgId),
          ),
        );
      const [user] = await tx
        .insert(schema.users)
        .values({
          email,
          status: 'active',
          passwordHash: await credentials.hash(PASSWORD),
          passwordUpdatedAt: new Date(),
        })
        .returning({ id: schema.users.id });
      await tx
        .insert(schema.userRoles)
        .values({ userId: user!.id, roleId: role!.id, scopeType: 'platform' });
      return user!.id;
    });
    platformToken = await login(email);
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    try {
      await removeIdentities(h.admin, [platformUser].filter(Boolean));
      if (A) await destroyTenant(h.admin, A);
    } finally {
      await h.close();
    }
  });

  it('boots with the flag on and the dispatch loop off', () => {
    const config = h.app.get(AppConfigService);
    expect(config.release.messagingDisabled).toBe(true);
    expect(config.dispatch.workerEnabled).toBe(false);
  });

  type Route = [
    label: string,
    method: 'post' | 'patch',
    path: () => string,
    who: 'tenant' | 'platform',
  ];
  const routes: Route[] = [
    ['POST /messages', 'post', () => '/messages', 'tenant'],
    ['POST /providers', 'post', () => '/providers', 'platform'],
    ['POST /providers/:id/enable', 'post', () => `/providers/${id()}/enable`, 'platform'],
    ['POST /providers/:id/test-send', 'post', () => `/providers/${id()}/test-send`, 'platform'],
    [
      'POST provider-assignments',
      'post',
      () => `/organizations/${A.orgId}/provider-assignments`,
      'platform',
    ],
    [
      'PATCH provider-assignments/:id',
      'patch',
      () => `/organizations/${A.orgId}/provider-assignments/${id()}`,
      'platform',
    ],
    [
      'POST provider-assignments/:id/enable',
      'post',
      () => `/organizations/${A.orgId}/provider-assignments/${id()}/enable`,
      'platform',
    ],
    [
      'POST campaigns/:id/dispatch',
      'post',
      () => `/workspaces/${A.workspaceId}/campaigns/${id()}/dispatch`,
      'tenant',
    ],
    [
      'POST campaigns/:id/schedule',
      'post',
      () => `/workspaces/${A.workspaceId}/campaigns/${id()}/schedule`,
      'tenant',
    ],
    [
      'POST campaigns/:id/resume',
      'post',
      () => `/workspaces/${A.workspaceId}/campaigns/${id()}/resume`,
      'tenant',
    ],
    [
      'POST journeys/:id/activate',
      'post',
      () => `/workspaces/${A.workspaceId}/journeys/${id()}/activate`,
      'tenant',
    ],
    [
      'POST journeys/:id/resume',
      'post',
      () => `/workspaces/${A.workspaceId}/journeys/${id()}/resume`,
      'tenant',
    ],
    [
      'POST journeys/:id/enrollments',
      'post',
      () => `/workspaces/${A.workspaceId}/journeys/${id()}/enrollments`,
      'tenant',
    ],
  ];

  it.each(routes)(
    '%s: authenticated → 409 MESSAGING_NOT_AVAILABLE before validation; nothing written',
    async (_label, method, path, who) => {
      const before = await counts();
      const res = await http()
        [method](url(path()))
        .set('authorization', `Bearer ${who === 'tenant' ? tenantToken : platformToken}`)
        .set('idempotency-key', `r1g1-${uuidv7()}`)
        .send({ not: 'a valid body' });
      expect([res.status, res.body?.error?.code, res.body?.error?.retryable]).toEqual([
        409,
        ERROR_CODES.MESSAGING_NOT_AVAILABLE,
        false,
      ]);
      expect(await counts()).toEqual(before);
    },
  );

  it.each(routes)(
    '%s: unauthenticated → 401 (authentication first)',
    async (_label, method, path) => {
      const res = await http()[method](url(path())).send({});
      expect(res.status).toBe(401);
    },
  );

  it('unguarded routes are never refused by the release guard (GET /auth/me 200, GET /providers 200; GET /messages answers its own permission check)', async () => {
    expect(
      (await http().get(url('/auth/me')).set('authorization', `Bearer ${tenantToken}`)).status,
    ).toBe(200);
    expect(
      (await http().get(url('/providers')).set('authorization', `Bearer ${platformToken}`)).status,
    ).toBe(200);
    const list = await http().get(url('/messages')).set('authorization', `Bearer ${tenantToken}`);
    expect(list.status).not.toBe(409);
    expect(list.body?.error?.code).not.toBe(ERROR_CODES.MESSAGING_NOT_AVAILABLE);
  });
});
