import './release-messaging.env';

/**
 * Release 1 (CTO decision G-1, 28-Nov-2026): with `RELEASE_MESSAGING_DISABLED=true`, every route
 * that can send a message, activate a provider for sending or start outbound automation answers
 * 409 `MESSAGING_NOT_AVAILABLE` to an authenticated caller — before validation, idempotency or any
 * write — while an unauthenticated caller still gets 401 and unguarded routes keep working.
 * Disposable clones only.
 */
import { ERROR_CODES, PERMISSIONS, PLATFORM_ROLE_KEYS } from '@acc/contracts';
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
  /**
   * Gemini F-06: a snapshot of every table a sending or execution path could change, plus the
   * organisation's automation control state; compared before/after (baseline, not absolute).
   */
  const counts = async () =>
    (
      await h.admin.execute<Record<string, string>>(
        sql`SELECT (SELECT count(*) FROM messages)::text AS messages,
                   (SELECT count(*) FROM message_dispatch_queue)::text AS dispatch_queue,
                   (SELECT count(*) FROM providers)::text AS providers,
                   (SELECT count(*) FROM providers WHERE status = 'active')::text AS active_providers,
                   (SELECT count(*) FROM organization_provider_assignments)::text AS assignments,
                   (SELECT count(*) FROM organization_provider_assignments WHERE status = 'active')::text AS active_assignments,
                   (SELECT count(*) FROM campaigns)::text AS campaigns,
                   (SELECT count(*) FROM campaigns WHERE status IN ('scheduled', 'running'))::text AS live_campaigns,
                   (SELECT count(*) FROM campaign_recipients)::text AS campaign_recipients,
                   (SELECT count(*) FROM journey_triggers)::text AS journey_triggers,
                   (SELECT count(*) FROM journey_triggers WHERE status = 'active')::text AS active_triggers,
                   (SELECT count(*) FROM journey_executions)::text AS executions,
                   (SELECT count(*) FROM idempotency_keys)::text AS idempotency,
                   (SELECT coalesce(string_agg(org_id::text || ':' || sending_paused::text, ',' ORDER BY org_id), '')
                      FROM automation_controls) AS automation_controls`,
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
    ['POST /automation-controls/resume', 'post', () => '/automation-controls/resume', 'tenant'],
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
  // --- review F-01, F-01b, F-02: service paths that reach the same outbound state -------------

  describe('service paths into outbound state are refused too', () => {
    let token: string;
    let template: string;
    const roleId = uuidv7();
    const base = () => `/workspaces/${A.workspaceId}`;
    const call = (method: 'post' | 'patch' | 'put', path: string, body: object) =>
      http()
        [method](url(path))
        .set('authorization', `Bearer ${token}`)
        .set('idempotency-key', `r1g1-${uuidv7()}`)
        .send(body);
    const future = () => new Date(Date.now() + 86_400_000).toISOString();
    const campaignBody = (extra: object = {}) => ({
      name: `r1g1-${uuidv7().slice(-6)}`,
      channel: 'whatsapp',
      templateId: template,
      recipientSource: { type: 'all_contacts' },
      ...extra,
    });

    beforeAll(async () => {
      await h.admin.insert(schema.roles).values({
        id: roleId,
        orgId: A.orgId,
        key: `r1g1_${uuidv7().replace(/-/g, '').slice(-8)}`,
        name: 'r1g1 author',
        description: 'Release 1 G-1 review fixes',
        isSystemRole: false,
        allowedScopeTypes: ['organization'],
      });
      for (const key of [
        PERMISSIONS.CAMPAIGNS_READ,
        PERMISSIONS.CAMPAIGNS_MANAGE,
        PERMISSIONS.JOURNEYS_READ,
        PERMISSIONS.JOURNEYS_MANAGE,
        PERMISSIONS.MESSAGES_SEND,
        PERMISSIONS.CONTACTS_READ,
        PERMISSIONS.TEMPLATES_READ,
      ]) {
        const [perm] = await h.admin
          .select({ id: schema.permissions.id })
          .from(schema.permissions)
          .where(eq(schema.permissions.key, key));
        await h.admin.insert(schema.rolePermissions).values({ roleId, permissionId: perm!.id });
      }
      await h.admin.insert(schema.userRoles).values({
        orgId: A.orgId,
        userId: A.userId,
        roleId,
        scopeType: 'organization',
        scopeId: A.orgId,
      });
      const [wa] = await h.admin
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.code, 'whatsapp'));
      template = (
        await h.admin
          .insert(schema.templates)
          .values({
            orgId: A.orgId,
            channelId: wa!.id,
            name: `r1g1-${uuidv7()}`,
            body: 'Hello',
            variables: [],
            approvalStatus: 'approved',
          })
          .returning({ id: schema.templates.id })
      )[0]!.id;
      token = await login(A.email);
    });

    afterAll(async () => {
      await h.admin.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`DELETE FROM automation_controls WHERE org_id = ${A.orgId}`);
        for (const table of [
          'campaign_recipients',
          'campaigns',
          'journey_triggers',
          'journey_versions',
          'journeys',
          'templates',
          'contacts',
        ])
          await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${A.orgId}`);
        await tx.execute(sql`DELETE FROM user_roles WHERE role_id = ${roleId}`);
        await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${roleId}`);
        await tx.execute(sql`DELETE FROM roles WHERE id = ${roleId}`);
      });
    });

    const campaignCount = async () =>
      Number(
        (
          await h.admin.execute<{ n: string }>(
            sql`SELECT count(*)::text AS n FROM campaigns WHERE org_id = ${A.orgId}`,
          )
        ).rows[0]!.n,
      );

    it('F-01b: creating a campaign in scheduled mode is refused 409; no campaign is created', async () => {
      const snapshot = await counts();
      const before = await campaignCount();
      const res = await call(
        'post',
        `${base()}/campaigns`,
        campaignBody({ scheduleMode: 'scheduled', scheduledAt: future() }),
      );
      expect([res.status, res.body?.error?.code]).toEqual([
        409,
        ERROR_CODES.MESSAGING_NOT_AVAILABLE,
      ]);
      expect(await campaignCount()).toBe(before);
      expect(await counts()).toEqual(snapshot);
    });

    it('F-01: a draft campaign updated into scheduled mode is refused 409 and stays a draft; an ordinary update still works', async () => {
      const created = await call('post', `${base()}/campaigns`, campaignBody());
      expect([created.status, created.body?.data?.status]).toEqual([201, 'draft']);
      const campaignId = created.body.data.id as string;
      const snapshot = await counts();
      const res = await call('patch', `${base()}/campaigns/${campaignId}`, {
        scheduleMode: 'scheduled',
        scheduledAt: future(),
      });
      expect([res.status, res.body?.error?.code]).toEqual([
        409,
        ERROR_CODES.MESSAGING_NOT_AVAILABLE,
      ]);
      const row = (
        await h.admin.execute<{ status: string; scheduled_at: Date | null }>(
          sql`SELECT status::text AS status, scheduled_at FROM campaigns WHERE id = ${campaignId}`,
        )
      ).rows[0]!;
      expect(row).toEqual({ status: 'draft', scheduled_at: null });
      expect(await counts()).toEqual(snapshot);
      const renamed = await call('patch', `${base()}/campaigns/${campaignId}`, {
        name: 'r1g1 renamed',
      });
      expect(renamed.status).toBe(200);
    });

    it('F-02: publishing a new version of an active journey (promotion) is refused 409; the active version is unchanged', async () => {
      const graph = {
        schemaVersion: 1,
        entry: 'start',
        nodes: {
          start: { type: 'entry', trigger: { kind: 'api' }, next: 'done' },
          done: { type: 'exit' },
        },
      };
      const created = await call('post', `${base()}/journeys`, { name: 'r1g1 journey' });
      expect(created.status).toBe(201);
      const id = created.body.data.id as string;
      const v1 = created.body.data.draftVersion as { id: string; graphSha256: string };
      const saved1 = await call('put', `${base()}/journeys/${id}/versions/${v1.id}/graph`, {
        graph,
        expectedGraphSha256: v1.graphSha256,
      });
      expect(saved1.status).toBe(200);
      const pub1 = await call('post', `${base()}/journeys/${id}/versions/${v1.id}/publish`, {
        expectedGraphSha256: saved1.body.data.graphSha256,
      });
      expect(pub1.status).toBe(200); // a draft journey's first publish promotes nothing
      // A journey that was active before Release 1 (activation itself is refused by the guard).
      await h.admin.execute(
        sql`UPDATE journeys SET status = 'active', active_version_id = ${v1.id}, activated_at = now() WHERE id = ${id}`,
      );
      const snapshot = await counts();
      const created2 = await call('post', `${base()}/journeys/${id}/versions`, {});
      expect(created2.status).toBe(201);
      const v2 = created2.body.data as { id: string; graphSha256: string };
      const saved2 = await call('put', `${base()}/journeys/${id}/versions/${v2.id}/graph`, {
        graph,
        expectedGraphSha256: v2.graphSha256,
      });
      expect(saved2.status).toBe(200);
      const pub2 = await call('post', `${base()}/journeys/${id}/versions/${v2.id}/publish`, {
        expectedGraphSha256: saved2.body.data.graphSha256,
      });
      expect([pub2.status, pub2.body?.error?.code]).toEqual([
        409,
        ERROR_CODES.MESSAGING_NOT_AVAILABLE,
      ]);
      const row = (
        await h.admin.execute<{ active: string; v2status: string }>(
          sql`SELECT j.active_version_id AS active, v.status::text AS v2status
                FROM journeys j JOIN journey_versions v ON v.id = ${v2.id} WHERE j.id = ${id}`,
        )
      ).rows[0]!;
      expect(row).toEqual({ active: v1.id, v2status: 'draft' });
      const after = await counts();
      // Creating the draft version claims an idempotency key; nothing else may change.
      expect({ ...after, idempotency: snapshot!.idempotency }).toEqual(snapshot);
    });

    it('F-03: an organisation pause still works; resume (valid body) is refused 409 and the organisation stays paused', async () => {
      const paused = await call('post', '/automation-controls/pause', { reason: 'r1g1 test' });
      expect(paused.status).toBe(200);
      const snapshot = await counts();
      const res = await call('post', '/automation-controls/resume', { reason: 'r1g1 test' });
      expect([res.status, res.body?.error?.code]).toEqual([
        409,
        ERROR_CODES.MESSAGING_NOT_AVAILABLE,
      ]);
      expect(await counts()).toEqual(snapshot);
      const control = (
        await h.admin.execute<{ paused: boolean }>(
          sql`SELECT sending_paused AS paused FROM automation_controls WHERE org_id = ${A.orgId}`,
        )
      ).rows[0]!;
      expect(control.paused).toBe(true);
    });
  });
});
