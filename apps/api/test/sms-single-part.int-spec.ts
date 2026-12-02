// Must stay the first import: it lowers the SMS segment ceiling to 1 before the application
// module (and its validated configuration) is loaded.
import './sms-single-part.env';

/**
 * CTO decision D5/E (29-Nov-2026): single-part SMS pilot, `SMS_MAX_SEGMENTS=1`.
 *
 *   SP-1..SP-5 — `POST /messages`: a rendered text that fits one segment is accepted; one that
 *     needs more is refused with 422 `SMS_MULTIPART_NOT_ALLOWED` after the template is rendered
 *     and before any row in messages, message_dispatch_queue, message_events, contacts or
 *     contact_identities exists, and without an idempotency key (a retry with the same key runs
 *     afresh).
 *   SP-8 — dispatch: a multipart SMS already in the queue (inserted directly, as a row queued
 *     before the ceiling was lowered would be) fails closed with no attempt and no provider call.
 *
 * Billing enforcement is off here; SP-6 and SP-7 run with it on in
 * `sms-single-part-billing.int-spec.ts`. Simulator providers only. Disposable clones only
 * (`scripts/with-db-clone.mjs`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  ERROR_CODES,
  PERMISSIONS,
  type ProviderSubmission,
  type SmsDltMetadata,
} from '@acc/contracts';
import { schema } from '@acc/db';
import { eq, inArray, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import request from 'supertest';
import { uuidv7 } from 'uuidv7';

import { AppConfigService } from '../src/config/app-config.service';
import { DISPATCH_POOL } from '../src/database/database.tokens';
import { CredentialService } from '../src/iam/credential.service';
import { DispatcherService } from '../src/messages/dispatch/dispatcher.service';
import { SimulatorAdapter } from '../src/provider-adapters/simulator.adapter';
import {
  PASSWORD,
  PREFIX,
  createTenant,
  destroyTenant,
  purgeAudit,
  purgeMessageEvents,
  purgeProviderHealth,
  startHarness,
  type Harness,
  type TenantFixture,
} from './auth-harness';

const url = (p: string) => `/${PREFIX}${p}`;
const hex = (n: number) => randomBytes(n).toString('hex');

const DLT: SmsDltMetadata = {
  entityId: '1201159123456789012',
  templateId: '1207161234567890123',
  headerId: 'ALENDE',
};

/** Seven GSM-7 extension characters (each 2 septets), no braces: 14 septets. */
const EXT7 = '[]~|^€\\';

const multipartMessage = (segments: number) =>
  `SMS message length requires ${segments} segments; this deployment accepts single-part SMS only`;

describe('D5/E single-part SMS pilot (SMS_MAX_SEGMENTS=1): submission and dispatch', () => {
  let h: Harness;
  let credentials: CredentialService;
  let dispatcher: DispatcherService;
  let dispatchPool: Pool;
  let smsChannelId: string;
  let tenant: TenantFixture;
  let token: string;
  let providerId: string;
  const roles: string[] = [];
  const tpl: Record<string, string> = {};
  let seq = 0;

  let simulated: jest.SpyInstance;
  const calls = () => simulated.mock.calls.map((args: unknown[]) => args[2] as ProviderSubmission);

  beforeAll(async () => {
    h = await startHarness();
    expect(h.app.get(AppConfigService).sms.maxSegments).toBe(1);
    credentials = h.app.get(CredentialService);
    dispatcher = h.app.get(DispatcherService);
    dispatchPool = h.app.get(DISPATCH_POOL);
    smsChannelId = (
      await h.admin
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.code, 'sms'))
    )[0]!.id;

    tenant = await createTenant(h.admin, 'sp-single', credentials);
    const perms = await h.admin
      .select({ id: schema.permissions.id })
      .from(schema.permissions)
      .where(
        inArray(schema.permissions.key, [PERMISSIONS.MESSAGES_SEND, PERMISSIONS.MESSAGES_READ]),
      );
    const roleId = uuidv7();
    roles.push(roleId);
    await h.admin.insert(schema.roles).values({
      id: roleId,
      orgId: tenant.orgId,
      key: `sp_${hex(4)}`,
      name: 'SP sender',
      description: 'Sends and reads messages',
      isSystemRole: false,
      allowedScopeTypes: ['organization'],
    });
    for (const p of perms) {
      await h.admin
        .insert(schema.rolePermissions)
        .values({ roleId, permissionId: p.id, orgId: tenant.orgId });
    }
    await h.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.is_platform_admin','on',true)`);
      await tx.insert(schema.userRoles).values({
        userId: tenant.userId,
        roleId,
        scopeType: 'organization',
        scopeId: tenant.orgId,
      });
    });

    const slug = `sp-sms-${hex(4)}`;
    const [p] = await h.admin
      .insert(schema.providers)
      .values({
        channelId: smsChannelId,
        name: `SP ${slug}`,
        slug,
        adapterKey: 'simulator',
        status: 'active',
        healthState: 'healthy',
        circuitState: 'closed',
      })
      .returning();
    providerId = p!.id;
    await h.admin.insert(schema.organizationProviderAssignments).values({
      orgId: tenant.orgId,
      channelId: smsChannelId,
      providerId,
      priority: 1,
      status: 'active',
    });

    // Fixed content + {{1}}; the variable decides which side of the boundary the render lands.
    tpl.gsm154 = await template(`${'A'.repeat(154)}{{1}}`); // 6-char var → 160, 7 → 161
    tpl.ucs64 = await template(`${'я'.repeat(64)}{{1}}`); // 6-char var → 70 UCS-2, 7 → 71
    tpl.ext77 = await template(`${EXT7.repeat(11)}{{1}}`); // 77 chars = 154 septets; +6 → 160
    tpl.sp5 = await template(`${'B'.repeat(150)} {{1}}`); // 151 fixed: single part on its own

    await h.clearRateLimits();
    const login = await request(h.app.getHttpServer())
      .post(url('/auth/login'))
      .send({ email: tenant.email, password: PASSWORD })
      .expect(200);
    token = login.body.data.accessToken as string;
  }, 120_000);

  beforeEach(() => {
    simulated = jest.spyOn(
      SimulatorAdapter.prototype as unknown as { simulate: () => unknown },
      'simulate',
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await h.admin
      .delete(schema.messageDispatchQueue)
      .where(eq(schema.messageDispatchQueue.orgId, tenant.orgId));
  });

  afterAll(async () => {
    try {
      if (dispatchPool) await dispatchPool.end();
      const org = [tenant.orgId];
      await purgeProviderHealth(h.admin, eq(schema.providerHealth.providerId, providerId)).catch(
        () => {},
      );
      await h.admin
        .delete(schema.messageDispatchQueue)
        .where(inArray(schema.messageDispatchQueue.orgId, org))
        .catch(() => {});
      await purgeMessageEvents(h.admin, inArray(schema.messageEvents.orgId, org)).catch(() => {});
      await h.admin
        .delete(schema.messageAttempts)
        .where(inArray(schema.messageAttempts.orgId, org))
        .catch(() => {});
      await h.admin
        .delete(schema.messages)
        .where(inArray(schema.messages.orgId, org))
        .catch(() => {});
      for (const table of [
        'idempotency_keys',
        'templates',
        'contact_identities',
        'contacts',
        'organization_provider_assignments',
      ]) {
        await h.admin
          .execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${tenant.orgId}`)
          .catch(() => {});
      }
      await h.admin
        .delete(schema.userRoles)
        .where(inArray(schema.userRoles.roleId, roles))
        .catch(() => {});
      await h.admin
        .delete(schema.rolePermissions)
        .where(inArray(schema.rolePermissions.roleId, roles))
        .catch(() => {});
      await h.admin
        .delete(schema.roles)
        .where(inArray(schema.roles.id, roles))
        .catch(() => {});
      await destroyTenant(h.admin, tenant).catch(() => {});
      await purgeAudit(h.admin, sql`resource_id = ${providerId}`).catch(() => {});
      await h.admin
        .delete(schema.providers)
        .where(eq(schema.providers.id, providerId))
        .catch(() => {});
    } finally {
      await h.close();
    }
  });

  // --- helpers ------------------------------------------------------------------------------------

  async function template(body: string): Promise<string> {
    const [t] = await h.admin
      .insert(schema.templates)
      .values({
        id: uuidv7(),
        orgId: tenant.orgId,
        channelId: smsChannelId,
        name: `sp_${hex(3)}`,
        body,
        variables: { names: ['1'], dlt: DLT },
        approvalStatus: 'approved',
      })
      .returning();
    return t!.id;
  }

  function recipient(): string {
    seq += 1;
    return `+1202559${String(1000 + seq).padStart(4, '0')}`;
  }

  function post(templateId: string, variable: string, key?: string, extra = {}) {
    const req = request(h.app.getHttpServer())
      .post(url('/messages'))
      .set('Authorization', `Bearer ${token}`)
      .set('X-Acc-Organization', tenant.orgId);
    if (key) req.set('Idempotency-Key', key);
    return req.send({
      channelCode: 'sms',
      recipient: recipient(),
      templateId,
      payload: { variables: { '1': variable }, ...extra },
    });
  }

  async function counts() {
    const n = async (table: string) => {
      const { rows } = await h.admin.execute<{ n: string }>(
        sql`SELECT count(*)::text AS n FROM ${sql.identifier(table)} WHERE org_id = ${tenant.orgId}`,
      );
      return Number(rows[0]!.n);
    };
    return {
      messages: await n('messages'),
      queue: await n('message_dispatch_queue'),
      events: await n('message_events'),
      contacts: await n('contacts'),
      identities: await n('contact_identities'),
      idempotency: await n('idempotency_keys'),
    };
  }

  async function keyRows(key: string) {
    const { rows } = await h.admin.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM idempotency_keys
           WHERE org_id = ${tenant.orgId} AND idempotency_key = ${key}`,
    );
    return Number(rows[0]!.n);
  }

  async function stored(messageId: string) {
    const [m] = await h.admin
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, messageId));
    return m!;
  }

  /** Accepted: 202, one message, queue row and event; the stored text is the render. */
  async function expectAccepted(res: request.Response, text: string) {
    expect([res.status, res.body.error?.code]).toEqual([202, undefined]);
    const m = await stored(res.body.data.id as string);
    expect(m.status).toBe('queued');
    expect((m.payload as { text: string }).text).toBe(text);
    return m;
  }

  /**
   * Refused with 422 SMS_MULTIPART_NOT_ALLOWED; nothing written anywhere the path writes, and the
   * idempotency key is free: the same key then succeeds with a single-part request.
   */
  async function expectMultipartRefused(
    send: (key: string) => Promise<request.Response>,
    segments: number,
    retryWithSamekey: (key: string) => Promise<request.Response>,
  ) {
    const key = `sp-${randomUUID()}`;
    const before = await counts();
    const res = await send(key);
    expect({
      status: res.status,
      code: res.body.error?.code,
      message: res.body.error?.message,
    }).toEqual({
      status: 422,
      code: ERROR_CODES.SMS_MULTIPART_NOT_ALLOWED,
      message: multipartMessage(segments),
    });
    expect(await counts()).toEqual(before);
    expect(await keyRows(key)).toBe(0);
    // No key was kept: a different (valid) request under the same key is not a mismatch (422
    // IDEMPOTENCY_KEY_PAYLOAD_MISMATCH) but a fresh execution.
    const retry = await retryWithSamekey(key);
    expect([retry.status, retry.body.error?.code]).toEqual([202, undefined]);
    expect(await keyRows(key)).toBe(1);
  }

  // --- SP-1..SP-5: submission -----------------------------------------------------------------

  it('SP-1: GSM-7 160 characters is accepted as one segment', async () => {
    const before = await counts();
    const m = await expectAccepted(await post(tpl.gsm154!, '123456'), `${'A'.repeat(154)}123456`);
    expect((m.payload as { text: string }).text).toHaveLength(160);
    expect(m.payload).not.toHaveProperty('maxSegments');
    expect(await counts()).toMatchObject({
      messages: before.messages + 1,
      queue: before.queue + 1,
      events: before.events + 1,
    });
  });

  it('SP-2: GSM-7 161 characters → 422 SMS_MULTIPART_NOT_ALLOWED; no message, queue, event or idempotency key', async () => {
    await expectMultipartRefused(
      (key) => post(tpl.gsm154!, '1234567', key),
      2,
      (key) => post(tpl.gsm154!, '123456', key),
    );
  });

  it('SP-2: a client maxSegments cannot raise the configured ceiling of 1 (nor change the code)', async () => {
    for (const maxSegments of [10, 2, 1]) {
      await expectMultipartRefused(
        (key) => post(tpl.gsm154!, '1234567', key, { maxSegments }),
        2,
        (key) => post(tpl.gsm154!, '123456', key, { maxSegments }),
      );
    }
  });

  it('SP-3: UCS-2 70 characters is accepted; 71 is refused before any write', async () => {
    const m = await expectAccepted(await post(tpl.ucs64!, '123456'), `${'я'.repeat(64)}123456`);
    expect((m.payload as { text: string }).text).toHaveLength(70);
    await expectMultipartRefused(
      (key) => post(tpl.ucs64!, '1234567', key),
      2,
      (key) => post(tpl.ucs64!, '123456', key),
    );
  });

  it('SP-4: GSM-7 extension characters count 2 septets each at the boundary (83 chars = 160 septets accepted; 84 = 161 refused)', async () => {
    const text = `${EXT7.repeat(11)}123456`;
    expect(Array.from(text)).toHaveLength(83);
    await expectAccepted(await post(tpl.ext77!, '123456'), text);
    // 84 characters is far below 160, but needs 161 septets: multipart.
    await expectMultipartRefused(
      (key) => post(tpl.ext77!, '1234567', key),
      2,
      (key) => post(tpl.ext77!, '123456', key),
    );
  });

  it('SP-5: a template that fits one segment crosses the boundary only after substitution → refused after render, before writes', async () => {
    // The template's fixed content (151 characters with its space) is single-part on its own;
    // a 9-character value renders 160 (accepted), a 10-character value 161 (refused).
    await expectAccepted(await post(tpl.sp5!, '123456789'), `${'B'.repeat(150)} 123456789`);
    await expectMultipartRefused(
      (key) => post(tpl.sp5!, '1234567890', key),
      2,
      (key) => post(tpl.sp5!, '123456789', key),
    );
    // Much longer renders still report their true segment count.
    await expectMultipartRefused(
      (key) => post(tpl.sp5!, 'x'.repeat(30), key),
      2,
      (key) => post(tpl.sp5!, '123456789', key),
    );
  });

  // --- SP-8: dispatch-time defence ------------------------------------------------------------

  async function plantQueued(text: string): Promise<string> {
    const contactId = uuidv7();
    await h.admin.insert(schema.contacts).values({
      id: contactId,
      orgId: tenant.orgId,
      workspaceId: tenant.workspaceId,
      displayName: 'SP-8 queued row',
    });
    const messageId = uuidv7();
    await h.admin.insert(schema.messages).values({
      id: messageId,
      orgId: tenant.orgId,
      workspaceId: tenant.workspaceId,
      contactId,
      channelId: smsChannelId,
      recipientAddress: recipient(),
      status: 'queued',
      payload: { text, dlt: DLT },
      correlationId: uuidv7(),
    });
    await h.admin.insert(schema.messageDispatchQueue).values({
      messageId,
      orgId: tenant.orgId,
      priority: 1,
      dispatchEpoch: 0,
      claimedUntil: null,
      claimToken: null,
    });
    return messageId;
  }

  async function dispatchOnce(messageId: string) {
    const [claim] = await dispatcher.claimBatch(1);
    expect(claim?.messageId).toBe(messageId);
    return dispatcher.processClaim(claim!);
  }

  const attempts = async (messageId: string) =>
    h.admin
      .select()
      .from(schema.messageAttempts)
      .where(eq(schema.messageAttempts.messageId, messageId));

  it('SP-8: a queued multipart SMS (inserted directly) fails closed at dispatch — no attempt, no provider call', async () => {
    const messageId = await plantQueued('a'.repeat(161));
    const outcome = await dispatchOnce(messageId);
    const reason =
      'SMS_MULTIPART_NOT_ALLOWED: stored SMS text needs 2 segments; this deployment dispatches single-part SMS only';
    expect(outcome).toMatchObject({ outcome: 'failed', error: reason });
    const m = await stored(messageId);
    expect([m.status, m.failureReason]).toEqual(['failed', reason]);
    expect(await attempts(messageId)).toHaveLength(0);
    expect(calls()).toHaveLength(0);
    // Permanent: nothing left to claim.
    expect(await dispatcher.claimBatch(1)).toEqual([]);
    const [p] = await h.admin
      .select()
      .from(schema.providers)
      .where(eq(schema.providers.id, providerId));
    expect([p!.circuitState, p!.healthState]).toEqual(['closed', 'healthy']);
  });

  it('SP-8: a queued UCS-2 71-character SMS fails closed too; a stored maxSegments cannot raise the ceiling', async () => {
    const messageId = await plantQueued('я'.repeat(71));
    await h.admin
      .update(schema.messages)
      .set({ payload: { text: 'я'.repeat(71), dlt: DLT, maxSegments: 10 } })
      .where(eq(schema.messages.id, messageId));
    const outcome = await dispatchOnce(messageId);
    expect(outcome.outcome).toBe('failed');
    expect(outcome.error).toMatch(/^SMS_MULTIPART_NOT_ALLOWED: /);
    expect(await attempts(messageId)).toHaveLength(0);
    expect(calls()).toHaveLength(0);
  });

  it('SP-8 control: a queued single-part SMS (160 GSM-7) reaches the provider once', async () => {
    const messageId = await plantQueued('a'.repeat(160));
    const outcome = await dispatchOnce(messageId);
    expect(outcome.outcome).toBe('accepted');
    expect(calls()).toHaveLength(1);
    expect(calls()[0]!.sms).toMatchObject({ segments: 1, encoding: 'GSM-7' });
  });
});
