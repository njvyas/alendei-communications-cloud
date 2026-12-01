// Must stay the first imports: they enable billing enforcement and campaign dispatch (tests
// only) and lower the SMS segment ceiling to 1 before the application module (and its validated
// configuration) is loaded.
import './campaign-dispatch.env';
import './sms-single-part.env';

/**
 * CTO decision D5/E (29-Nov-2026): single-part SMS pilot, with billing enforcement ON.
 *
 *   SP-6 — `POST /messages`: a multipart SMS is refused (422 `SMS_MULTIPART_NOT_ALLOWED`) before
 *     the reservation: no pricing evaluation, no ledger fact, the wallet's reserved and balance
 *     unchanged, no idempotency key. A single-part SMS on the same priced, funded organisation
 *     reserves exactly one segment (control).
 *   SP-7 — campaign path: the executor (`CampaignDispatchService`, the application's shared core,
 *     driven explicitly on an `acc_campaign` pool exactly as `campaigns-dispatch.int-spec.ts`
 *     does) submits each recipient through `MessageSubmissionCore`; a recipient whose rendered
 *     text is multipart is refused by the core and recorded as failed with
 *     `SMS_MULTIPART_NOT_ALLOWED` — no message row, queue row, event, ledger fact or reservation.
 *     A single-part campaign on the same organisation sends (control).
 *   SP-8 (billing on; Gemini review F-2) — dispatch: a queued, reserved SMS whose stored text is
 *     multipart (as a row queued before the ceiling was lowered would be) is refused by the
 *     application's own DispatcherService: failed `SMS_MULTIPART_NOT_ALLOWED`, no attempt, no
 *     provider call, and the reservation released with no charge — wallet back to its start.
 *
 * Nothing is sent to a provider (the dispatch loop is off; simulator providers; SP-8 drives one
 * claim explicitly and asserts the simulator is never called). Disposable clones only
 * (`scripts/with-db-clone.mjs`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ERROR_CODES, PERMISSIONS, type SmsDltMetadata } from '@acc/contracts';
import { createDatabase, createPool, schema, type Database } from '@acc/db';
import { eq, inArray, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import request from 'supertest';
import { uuidv7 } from 'uuidv7';

import { AuditWriter } from '../src/audit/audit-writer.service';
import { CampaignDispatchService } from '../src/campaigns/dispatch/campaign-dispatch.service';
import { CampaignDispatchWorker } from '../src/campaigns/dispatch/campaign-dispatch.worker';
import { AppConfigService } from '../src/config/app-config.service';
import { CredentialService } from '../src/iam/credential.service';
import { DispatcherService } from '../src/messages/dispatch/dispatcher.service';
import { SMS_SEGMENT_CEILING } from '../src/messages/dispatch/submission-mapping';
import { MessageSubmissionCore } from '../src/messages/submission/message-submission.core';
import { SimulatorAdapter } from '../src/provider-adapters/simulator.adapter';
import {
  PASSWORD,
  PREFIX,
  createTenant,
  destroyTenant,
  purgeAudit,
  purgeMessageEvents,
  startHarness,
  type Harness,
  type TenantFixture,
} from './auth-harness';

jest.setTimeout(90_000);

const url = (p: string) => `/${PREFIX}${p}`;
const hex = (n: number) => randomBytes(n).toString('hex');
const DLT: SmsDltMetadata = {
  entityId: '1201159123456789012',
  templateId: '1207161234567890123',
  headerId: 'ALENDE',
};
const SMS_PRICE = 155_000; // 15.5 paise per segment (1/10,000 paisa, migration 0051)
const SMS_PAISE = 16; // one segment, rounded up
const BODY = `${'A'.repeat(154)}{{1}}`; // 6-char variable → 160 (one segment), 7 → 161

describe('D5/E single-part SMS pilot with billing enforcement: reservation and campaign path', () => {
  let h: Harness;
  let credentials: CredentialService;
  let smsChannel: string;
  let T: TenantFixture;
  let token: string;
  let templateId: string;
  let providerId: string;
  let planId: string;
  let roleId: string;
  let executorPool: Pool;
  let executorDb: Database;
  let seq = 0;

  beforeAll(async () => {
    h = await startHarness();
    const config = h.app.get(AppConfigService);
    expect([config.billing.enforcementEnabled, config.sms.maxSegments]).toEqual([true, 1]);
    // The application's campaign worker is stopped before its first cycle (poll 60 s).
    await h.app.get(CampaignDispatchWorker).onModuleDestroy();
    await h.clearRateLimits();
    credentials = h.app.get(CredentialService);
    smsChannel = (
      await h.admin
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.code, 'sms'))
    )[0]!.id;

    T = await createTenant(h.admin, 'sp-billing', credentials);
    const perms = await h.admin
      .select({ id: schema.permissions.id })
      .from(schema.permissions)
      .where(
        inArray(schema.permissions.key, [PERMISSIONS.MESSAGES_SEND, PERMISSIONS.MESSAGES_READ]),
      );
    roleId = uuidv7();
    await h.admin.insert(schema.roles).values({
      id: roleId,
      orgId: T.orgId,
      key: `spb_${hex(4)}`,
      name: 'SP billing sender',
      description: 'Sends and reads messages',
      isSystemRole: false,
      allowedScopeTypes: ['organization'],
    });
    for (const p of perms)
      await h.admin
        .insert(schema.rolePermissions)
        .values({ roleId, permissionId: p.id, orgId: T.orgId });
    await h.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.is_platform_admin','on',true)`);
      await tx.insert(schema.userRoles).values({
        userId: T.userId,
        roleId,
        scopeType: 'organization',
        scopeId: T.orgId,
      });
    });

    const slug = `spb-${hex(4)}`;
    const [prov] = await h.admin
      .insert(schema.providers)
      .values({
        channelId: smsChannel,
        name: `SP billing ${slug}`,
        slug,
        adapterKey: 'simulator',
        status: 'active',
        healthState: 'healthy',
        circuitState: 'closed',
      })
      .returning();
    providerId = prov!.id;
    await h.admin.insert(schema.organizationProviderAssignments).values({
      orgId: T.orgId,
      channelId: smsChannel,
      providerId,
      priority: 1,
      status: 'active',
    });

    await h.admin.transaction(async (tx) => {
      const plan = await tx.execute<{ id: string }>(
        sql`INSERT INTO pricing_plans (name) VALUES (${`spb-${uuidv7()}`}) RETURNING id`,
      );
      planId = plan.rows[0]!.id;
      const version = await tx.execute<{ id: string }>(
        sql`INSERT INTO pricing_plan_versions (plan_id, version_number) VALUES (${planId}, 1) RETURNING id`,
      );
      await tx.execute(
        sql`INSERT INTO pricing_rules (plan_version_id, channel_id, unit_price_e4)
            VALUES (${version.rows[0]!.id}, ${smsChannel}, ${SMS_PRICE})`,
      );
      await tx.execute(
        sql`UPDATE pricing_plan_versions SET status = 'active', effective_from = now() WHERE id = ${version.rows[0]!.id}`,
      );
      await tx.execute(
        sql`INSERT INTO customer_pricing_assignments (org_id, plan_id, effective_from) VALUES (${T.orgId}, ${planId}, now())`,
      );
    });
    await h.admin.execute(
      sql`INSERT INTO wallets (org_id, balance_paise) VALUES (${T.orgId}, 100000)`,
    );

    const [tpl] = await h.admin
      .insert(schema.templates)
      .values({
        id: uuidv7(),
        orgId: T.orgId,
        channelId: smsChannel,
        name: `spb_${hex(3)}`,
        body: BODY,
        variables: { names: ['1'], dlt: DLT },
        approvalStatus: 'approved',
      })
      .returning();
    templateId = tpl!.id;

    const login = await request(h.app.getHttpServer())
      .post(url('/auth/login'))
      .send({ email: T.email, password: PASSWORD })
      .expect(200);
    token = login.body.data.accessToken as string;

    executorPool = createPool({
      connectionString: process.env.DATABASE_ADMIN_URL!,
      max: 4,
      applicationName: 'acc-test-sp-executor',
    });
    executorPool.on('connect', (client) => {
      void client.query('SET ROLE acc_campaign');
    });
    executorDb = createDatabase(executorPool);
  }, 180_000);

  afterAll(async () => {
    if (!h) return;
    try {
      await executorPool?.end();
      const org = sql`${T.orgId}::uuid`;
      await purgeMessageEvents(h.admin, sql`org_id = ${org}`);
      await purgeAudit(
        h.admin,
        sql`resource_type = 'Campaign' AND scope_id IN (SELECT id FROM workspaces WHERE org_id = ${org})`,
      );
      await h.admin.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(
          sql`DELETE FROM pricing_evaluation_components WHERE evaluation_id IN (SELECT id FROM pricing_evaluations WHERE org_id = ${org})`,
        );
        for (const table of [
          'usage_ledger',
          'pricing_evaluations',
          'automation_capabilities',
          'automation_controls',
          'message_dispatch_queue',
          'campaign_dispatch',
          'messages',
          'campaign_recipients',
          'campaigns',
          'idempotency_keys',
          'templates',
          'contact_identities',
          'contacts',
          'customer_pricing_assignments',
          'wallets',
          'organization_provider_assignments',
        ])
          await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
        await tx.execute(
          sql`DELETE FROM pricing_rules WHERE plan_version_id IN (SELECT id FROM pricing_plan_versions WHERE plan_id = ${planId})`,
        );
        await tx.execute(sql`DELETE FROM pricing_plan_versions WHERE plan_id = ${planId}`);
        await tx.execute(sql`DELETE FROM pricing_plans WHERE id = ${planId}`);
        await tx.execute(sql`DELETE FROM user_roles WHERE role_id = ${roleId}`);
        await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${roleId}`);
        await tx.execute(sql`DELETE FROM roles WHERE id = ${roleId}`);
      });
      await destroyTenant(h.admin, T);
      await h.admin.delete(schema.providers).where(eq(schema.providers.id, providerId));
    } finally {
      await h.close();
    }
  }, 120_000);

  // --- helpers ------------------------------------------------------------------------------------

  function recipient(): string {
    seq += 1;
    return `+1202554${String(1000 + seq).padStart(4, '0')}`;
  }

  function post(variable: string, key: string) {
    return request(h.app.getHttpServer())
      .post(url('/messages'))
      .set('Authorization', `Bearer ${token}`)
      .set('X-Acc-Organization', T.orgId)
      .set('Idempotency-Key', key)
      .send({
        channelCode: 'sms',
        recipient: recipient(),
        templateId,
        payload: { variables: { '1': variable } },
      });
  }

  /** Row counts of every table the submission path writes, plus the wallet. */
  async function footprint() {
    const n = async (table: string) =>
      Number(
        (
          await h.admin.execute<{ n: string }>(
            sql`SELECT count(*)::text AS n FROM ${sql.identifier(table)} WHERE org_id = ${T.orgId}`,
          )
        ).rows[0]!.n,
      );
    const wallet = (
      await h.admin.execute<{ reserved: string; balance: string }>(
        sql`SELECT reserved_paise::text AS reserved, balance_paise::text AS balance
              FROM wallets WHERE org_id = ${T.orgId}`,
      )
    ).rows[0]!;
    return {
      messages: await n('messages'),
      queue: await n('message_dispatch_queue'),
      events: await n('message_events'),
      contacts: await n('contacts'),
      identities: await n('contact_identities'),
      keys: await n('idempotency_keys'),
      evaluations: await n('pricing_evaluations'),
      ledger: await n('usage_ledger'),
      reserved: Number(wallet.reserved),
      balance: Number(wallet.balance),
    };
  }

  // --- SP-8 with billing enforcement (Gemini review F-2) ----------------------------------------
  // First in the file, so the dispatch queue holds only this message when it is claimed.

  it('SP-8 (billing on): a queued, reserved multipart SMS is refused at dispatch — no attempt, no provider call, reservation released, no charge', async () => {
    const dispatcher = h.app.get(DispatcherService);
    // The production wiring: the application's dispatcher carries the configured ceiling of 1.
    expect(h.app.get(SMS_SEGMENT_CEILING)).toBe(1);
    const simulated = jest.spyOn(
      SimulatorAdapter.prototype as unknown as { simulate: () => unknown },
      'simulate',
    );
    try {
      const before = await footprint();

      // A real reservation through the send path (one segment, enforcement on) ...
      const ok = await post('123456', `sp8b-${randomUUID()}`);
      expect(ok.status).toBe(202);
      const id = ok.body.data.id as string;
      const ledgerOf = async () =>
        (
          await h.admin.execute<{ entry_type: string; amount: number }>(
            sql`SELECT entry_type, amount_paise::int AS amount FROM usage_ledger
                 WHERE message_id = ${id} ORDER BY entry_type`,
          )
        ).rows;
      expect(await ledgerOf()).toEqual([{ entry_type: 'reservation', amount: SMS_PAISE }]);
      expect((await footprint()).reserved).toBe(before.reserved + SMS_PAISE);

      // ... whose stored text is then multipart: the shape of a row queued before the ceiling
      // was lowered (the send path can no longer write one).
      await h.admin.execute(
        sql`UPDATE messages SET payload = jsonb_set(payload, '{text}', to_jsonb(${'A'.repeat(161)}::text))
             WHERE id = ${id}`,
      );

      const [claim] = await dispatcher.claimBatch(1);
      expect(claim?.messageId).toBe(id);
      const outcome = await dispatcher.processClaim(claim!);

      const reason =
        'SMS_MULTIPART_NOT_ALLOWED: stored SMS text needs 2 segments; this deployment dispatches single-part SMS only';
      expect(outcome).toEqual({ messageId: id, outcome: 'failed', error: reason });
      const [m] = await h.admin.select().from(schema.messages).where(eq(schema.messages.id, id));
      expect([m!.status, m!.failureReason, m!.billingEnforced]).toEqual(['failed', reason, true]);
      expect(
        await h.admin
          .select()
          .from(schema.messageAttempts)
          .where(eq(schema.messageAttempts.messageId, id)),
      ).toHaveLength(0);
      expect(simulated).not.toHaveBeenCalled();

      // Settlement: the reservation is released, nothing is charged, no provider cost exists.
      expect(await ledgerOf()).toEqual([
        { entry_type: 'reservation', amount: SMS_PAISE },
        { entry_type: 'reservation_release', amount: SMS_PAISE },
      ]);
      const after = await footprint();
      expect([after.reserved, after.balance]).toEqual([before.reserved, before.balance]);
      expect(after.queue).toBe(before.queue);
      const failedEvents = (
        await h.admin.execute<{ payload: { reason: string; attempts: number } }>(
          sql`SELECT payload FROM message_events WHERE message_id = ${id} AND event_type = 'message.failed'`,
        )
      ).rows;
      expect(failedEvents.map((e) => e.payload)).toEqual([{ reason, attempts: 0 }]);

      // Permanent and idempotent: nothing left to claim, and the money does not move again.
      expect(await dispatcher.claimBatch(1)).toEqual([]);
      expect(await ledgerOf()).toHaveLength(2);
    } finally {
      simulated.mockRestore();
    }
  });

  // --- SP-6 -------------------------------------------------------------------------------------

  it('SP-6: with billing enforcement on, a multipart SMS is refused before the reservation — no ledger fact, wallet unchanged, no key', async () => {
    const before = await footprint();
    const key = `sp6-${randomUUID()}`;
    const res = await post('1234567', key);
    expect([res.status, res.body.error?.code]).toEqual([
      422,
      ERROR_CODES.SMS_MULTIPART_NOT_ALLOWED,
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/paise|balance|reserved|price_e4/i);
    expect(await footprint()).toEqual(before);

    // Control: a single-part SMS under the same key (not stored by the refusal) reserves one
    // segment on the same priced, funded wallet.
    const ok = await post('123456', key);
    expect(ok.status).toBe(202);
    const id = ok.body.data.id as string;
    const ledger = (
      await h.admin.execute<{ entry_type: string; amount: number }>(
        sql`SELECT entry_type, amount_paise::int AS amount FROM usage_ledger WHERE message_id = ${id}`,
      )
    ).rows;
    expect(ledger).toEqual([{ entry_type: 'reservation', amount: SMS_PAISE }]);
    const [m] = await h.admin.select().from(schema.messages).where(eq(schema.messages.id, id));
    expect(m).toMatchObject({
      billableUnits: 1,
      billableUnit: 'sms_segment',
      billingEnforced: true,
    });
    const after = await footprint();
    expect(after).toEqual({
      ...before,
      messages: before.messages + 1,
      queue: before.queue + 1,
      events: before.events + 1,
      contacts: before.contacts + 1,
      identities: before.identities + 1,
      keys: before.keys + 1,
      evaluations: before.evaluations + 1,
      ledger: before.ledger + 1,
      reserved: before.reserved + SMS_PAISE,
    });
  });

  // --- SP-7 -------------------------------------------------------------------------------------

  /** A running SMS campaign whose template renders with `variable`, with `n` pending recipients. */
  async function plantCampaign(variable: string, n: number) {
    const [c] = await h.admin
      .insert(schema.campaigns)
      .values({
        orgId: T.orgId,
        workspaceId: T.workspaceId,
        name: `sp7-${uuidv7()}`,
        channelId: smsChannel,
        templateId,
        templateVariables: { '1': variable },
        recipientSource: { type: 'all_contacts' },
        status: 'running',
        throttling: { rateLimitPerSecond: 25, maxAttemptsPerRecipient: 1 },
        startedBy: T.userId,
        startedAt: new Date(),
      })
      .returning({ id: schema.campaigns.id });
    for (let i = 0; i < n; i++) {
      const address = recipient();
      const [contact] = await h.admin
        .insert(schema.contacts)
        .values({ orgId: T.orgId, workspaceId: T.workspaceId, firstName: `sp7-${seq}` })
        .returning({ id: schema.contacts.id });
      const [identity] = await h.admin
        .insert(schema.contactIdentities)
        .values({
          orgId: T.orgId,
          workspaceId: T.workspaceId,
          contactId: contact!.id,
          channelId: smsChannel,
          rawAddress: address,
          normalizedAddress: address,
          isPrimary: true,
        })
        .returning({ id: schema.contactIdentities.id });
      await h.admin.insert(schema.campaignRecipients).values({
        id: uuidv7(),
        campaignId: c!.id,
        orgId: T.orgId,
        workspaceId: T.workspaceId,
        contactId: contact!.id,
        identityId: identity!.id,
        status: 'pending',
      });
    }
    await h.admin.execute(
      sql`INSERT INTO campaign_dispatch (campaign_id, org_id) VALUES (${c!.id}, ${T.orgId})`,
    );
    return c!.id;
  }

  const executor = () =>
    new CampaignDispatchService(
      executorDb,
      h.app.get(MessageSubmissionCore, { strict: false }),
      h.app.get(AuditWriter),
      undefined,
      {
        workerId: `sp7-${hex(3)}`,
        batchSize: 10,
        perOrgLimit: 10,
        leaseSeconds: 30,
        lockTimeoutMs: 2_000,
      },
    );

  /** Claims and processes this campaign until it is no longer claimable now. */
  async function drive(campaignId: string) {
    const x = executor();
    const outcomes: string[] = [];
    for (let i = 0; i < 10; i++) {
      await h.admin.execute(
        sql`UPDATE campaign_dispatch SET next_slot_at = now(), available_at = now() WHERE campaign_id = ${campaignId}`,
      );
      const claim = (await x.claim()).find((c) => c.campaignId === campaignId);
      if (!claim) break;
      const result = await x.processClaim(claim);
      outcomes.push(result.outcome);
      if (result.outcome !== 'released') break;
    }
    return outcomes;
  }

  const recipientsOf = (campaignId: string) =>
    h.admin
      .select()
      .from(schema.campaignRecipients)
      .where(eq(schema.campaignRecipients.campaignId, campaignId))
      .orderBy(schema.campaignRecipients.id);
  const messagesOf = async (campaignId: string) =>
    Number(
      (
        await h.admin.execute<{ n: string }>(
          sql`SELECT count(*)::text AS n FROM messages WHERE campaign_id = ${campaignId}`,
        )
      ).rows[0]!.n,
    );

  it('SP-7: a campaign recipient whose rendered text is multipart is refused through the core — failed SMS_MULTIPART_NOT_ALLOWED, no message row, no reservation', async () => {
    const campaignId = await plantCampaign('1234567', 2); // renders 161 characters
    const before = await footprint();
    expect(await drive(campaignId)).toEqual(['completed']);

    const recipients = await recipientsOf(campaignId);
    expect(recipients.map((r) => [r.status, r.errorCode, r.messageId])).toEqual([
      ['failed', ERROR_CODES.SMS_MULTIPART_NOT_ALLOWED, null],
      ['failed', ERROR_CODES.SMS_MULTIPART_NOT_ALLOWED, null],
    ]);
    expect(await messagesOf(campaignId)).toBe(0);
    const after = await footprint();
    // Nothing the core writes: no message, queue row, event, evaluation, ledger fact or reservation.
    expect({
      messages: after.messages,
      queue: after.queue,
      events: after.events,
      evaluations: after.evaluations,
      ledger: after.ledger,
      reserved: after.reserved,
      balance: after.balance,
    }).toEqual({
      messages: before.messages,
      queue: before.queue,
      events: before.events,
      evaluations: before.evaluations,
      ledger: before.ledger,
      reserved: before.reserved,
      balance: before.balance,
    });
    const [row] = await h.admin
      .select()
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    expect(row!.status).toBe('completed');
  });

  it('SP-7 control: the same campaign rendering a single-part text sends every recipient through the core with a one-segment reservation', async () => {
    const campaignId = await plantCampaign('123456', 2); // renders 160 characters
    const before = await footprint();
    expect(await drive(campaignId)).toEqual(['completed']);
    const recipients = await recipientsOf(campaignId);
    expect(recipients.map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(await messagesOf(campaignId)).toBe(2);
    const after = await footprint();
    expect([after.messages - before.messages, after.reserved - before.reserved]).toEqual([
      2,
      2 * SMS_PAISE,
    ]);
  });
});
