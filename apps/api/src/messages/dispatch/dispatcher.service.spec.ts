import type { Pool, PoolClient } from 'pg';
import type { ProviderSubmissionExecutor } from '../../provider-adapters/submission-executor';
import type { ProviderStateStore } from '../../providers/provider-state.store';
import { DispatcherService, type DispatchClaim } from './dispatcher.service';

/**
 * Issue #22: the dispatcher's three failure paths must log the cause in a
 * structured, safe form (message and SQLSTATE only) and keep their existing
 * rollback, rethrow and return behaviour.
 */

/** A pg-like error carrying fields that must never reach the log. */
function pgError(message: string, code?: unknown): Error {
  return Object.assign(new Error(message), {
    code,
    detail: 'Key (recipient_address)=(+12025550199) already exists.',
    query: 'UPDATE messages SET status = $1 WHERE id = $2',
    parameters: ['submitting', 'secret-message-id'],
  });
}

/** A client whose BEGIN and ROLLBACK succeed and every other query fails with `failure`. */
function makeService(failure: unknown) {
  const queries: string[] = [];
  const client = {
    query: jest.fn(async (sql: string) => {
      queries.push(sql);
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      throw failure;
    }),
    release: jest.fn(),
  };
  const pool = { connect: jest.fn(async () => client as unknown as PoolClient) };
  const service = new DispatcherService(
    pool as unknown as Pool,
    {} as ProviderStateStore,
    {} as ProviderSubmissionExecutor,
    10,
  );
  const logged = jest
    .spyOn((service as unknown as { logger: { error: (m: unknown) => void } }).logger, 'error')
    .mockImplementation(() => undefined);
  return { service, client, queries, logged };
}

const claim: DispatchClaim = {
  messageId: '01955b0a-7b3b-7411-9a4f-9e67d4f9e001',
  orgId: '01955b0a-7b3b-7411-9a4f-9e67d4f91111',
  dispatchEpoch: 1,
  claimToken: 'claim-token-1',
};

describe('DispatcherService failure logging (issue #22)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('claimBatch logs the message and SQLSTATE, rolls back, releases and rethrows', async () => {
    const failure = pgError('permission denied for table message_dispatch_queue', '42501');
    const { service, client, queries, logged } = makeService(failure);

    await expect(service.claimBatch(10)).rejects.toBe(failure);

    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith({
      msg: 'Failed to claim messages from queue',
      error: 'permission denied for table message_dispatch_queue',
      code: '42501',
    });
    expect(queries[queries.length - 1]).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('processClaim logs the cause and still returns outcome unknown with the error string', async () => {
    const failure = pgError('permission denied for function app_has_platform_permission', '42501');
    const { service, client, queries, logged } = makeService(failure);

    await expect(service.processClaim(claim)).resolves.toEqual({
      messageId: claim.messageId,
      attemptId: undefined,
      outcome: 'unknown',
      error: String(failure),
    });

    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith({
      msg: 'Failed to process dispatch claim',
      error: 'permission denied for function app_has_platform_permission',
      code: '42501',
    });
    expect(queries[queries.length - 1]).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('recoverExpiredLeases logs the message and SQLSTATE, rolls back, releases and rethrows', async () => {
    const failure = pgError('canceling statement due to statement timeout', '57014');
    const { service, client, queries, logged } = makeService(failure);

    await expect(service.recoverExpiredLeases()).rejects.toBe(failure);

    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith({
      msg: 'Failed to recover expired leases',
      error: 'canceling statement due to statement timeout',
      code: '57014',
    });
    expect(queries[queries.length - 1]).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('logs a non-Error thrown value as a string, with no code', async () => {
    const { service, logged } = makeService('connection terminated unexpectedly');

    await expect(service.claimBatch(10)).rejects.toBe('connection terminated unexpectedly');

    expect(logged).toHaveBeenCalledWith({
      msg: 'Failed to claim messages from queue',
      error: 'connection terminated unexpectedly',
    });
  });

  it.each([
    ['absent', undefined],
    ['not a SQLSTATE', 'ECONNRESET'],
    ['wrong length', '4250'],
    ['not a string', 42501],
  ])('omits the code when it is %s', async (_label, code) => {
    const { service, logged } = makeService(pgError('connection refused', code));

    await expect(service.recoverExpiredLeases()).rejects.toThrow('connection refused');

    expect(logged).toHaveBeenCalledWith({
      msg: 'Failed to recover expired leases',
      error: 'connection refused',
    });
  });

  it('never logs the error object, stack, SQL, parameters or detail', async () => {
    const failure = pgError('duplicate key value violates unique constraint', '23505');
    const { service, logged } = makeService(failure);

    await service.processClaim(claim);

    const entry = logged.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(['code', 'error', 'msg']);
    const serialized = JSON.stringify(logged.mock.calls);
    for (const leak of ['+12025550199', 'UPDATE messages', 'secret-message-id', 'Error: ']) {
      expect(serialized).not.toContain(leak);
    }
  });
});

describe('DispatcherService provider lifecycle exclusion before admission (Issue #20)', () => {
  afterEach(() => jest.restoreAllMocks());

  function makeDispatcherWithCandidates(
    candidates: {
      id: string;
      provider_id: string;
      priority: number;
      provider_status: 'active' | 'disabled' | 'draining';
    }[],
    options?: {
      admitted?: boolean;
      orgStatuses?: ('active' | 'suspended' | 'closed')[] | 'active' | 'suspended' | 'closed';
      /** The injected `SMS_SEGMENT_CEILING` (default 10, the development value). */
      smsMaxSegments?: number;
      /** The claimed message's channel and stored payload (default WhatsApp `hello`). */
      channelCode?: string;
      payload?: Record<string, unknown>;
      /** `messages.billing_enforced` of the claimed message (default false). */
      billingEnforced?: boolean;
      /** The admitted provider's adapter key (default the simulator). */
      adapterKey?: string;
    },
  ) {
    const orgStatusQueue = Array.isArray(options?.orgStatuses)
      ? [...options.orgStatuses]
      : options?.orgStatuses
        ? [options.orgStatuses]
        : ['active'];
    const admitMock = jest.fn(async () => ({
      admitted: (options?.admitted ?? true) as true,
      state: 'closed' as const,
      channel: 'whatsapp' as const,
      capabilities: {},
      ticket: 'ticket-1',
      timeoutMs: 5000,
      admission: { adapterKey: options?.adapterKey ?? 'simulator' } as never,
    }));
    const stateStore = {
      admit: admitMock,
      recordSubmission: jest.fn(),
      // Phase 7 PR 7-5: the settlement transaction takes the record once and writes it.
      takeSubmissionRecord: jest.fn(() => ({})),
      writeSubmissionRecord: jest.fn(async () => ({
        healthState: 'healthy',
        circuitState: 'closed',
        afterCommit: () => undefined,
      })),
    } as unknown as ProviderStateStore;

    const executor = {
      execute: jest.fn(async () => ({
        result: { outcome: 'accepted' as const, latencyMs: 50, externalId: 'ext-1' },
      })),
    } as unknown as ProviderSubmissionExecutor;

    const queries: { sql: string; params?: unknown[] }[] = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK')
          return { rows: [], rowCount: 0 };
        if (sql.includes('set_config')) return { rows: [{ set_config: '' }], rowCount: 1 };
        if (sql.includes('FROM message_dispatch_queue')) {
          return {
            rows: [{ claim_token: claim.claimToken, dispatch_epoch: claim.dispatchEpoch }],
            rowCount: 1,
          };
        }
        if (sql.includes('SELECT status, current_attempt_id FROM messages')) {
          return { rows: [{ status: 'queued', current_attempt_id: null }], rowCount: 1 };
        }
        if (sql.includes('SELECT status, current_attempt_id, billing_enforced FROM messages')) {
          return {
            rows: [
              {
                status: 'queued',
                current_attempt_id: null,
                billing_enforced: options?.billingEnforced ?? false,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM organizations')) {
          const status =
            orgStatusQueue.length > 1 ? orgStatusQueue.shift()! : (orgStatusQueue[0] ?? 'active');
          return { rows: [{ status }], rowCount: 1 };
        }
        if (sql.includes('FROM messages m')) {
          return {
            rows: [
              {
                id: claim.messageId,
                org_id: claim.orgId,
                channel_id: 'chan-1',
                status: 'queued',
                payload: options?.payload ?? { text: 'hello' },
                recipient_address: '+12025550199',
                contact_id: 'contact-1',
                channel_code: options?.channelCode ?? 'whatsapp',
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('app_dispatch_recipient_block'))
          return { rows: [{ block: null }], rowCount: 1 };
        if (sql.includes('FROM organization_provider_assignments opa')) {
          return { rows: candidates, rowCount: candidates.length };
        }
        if (sql.includes('max(attempt_number)')) return { rows: [{ max_num: 0 }], rowCount: 1 };
        // Phase 5.0: the settlement message lock (delivery-writer lockMessage, §B.8).
        if (sql.includes('FROM messages WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [
              {
                org_id: claim.orgId,
                current_attempt_id: null,
                delivery_status: null,
                delivered_at: null,
                read_at: null,
                delivered_attempt_id: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('SELECT count(*)::text AS count FROM message_attempts')) {
          return { rows: [{ count: '0' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: jest.fn(),
    };

    const pool = { connect: jest.fn(async () => client as unknown as PoolClient) };
    const service = new DispatcherService(
      pool as unknown as Pool,
      stateStore,
      executor,
      options?.smsMaxSegments ?? 10,
    );

    const warnSpy = jest
      .spyOn((service as unknown as { logger: { warn: (m: unknown) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    const errorSpy = jest
      .spyOn((service as unknown as { logger: { error: (m: unknown) => void } }).logger, 'error')
      .mockImplementation(() => undefined);

    return { service, client, stateStore, admitMock, executor, queries, warnSpy, errorSpy };
  }

  it('excludes disabled provider before circuit admission and admits the next active provider', async () => {
    const candidates = [
      { id: 'opa-1', provider_id: 'p-disabled', priority: 1, provider_status: 'disabled' as const },
      { id: 'opa-2', provider_id: 'p-active', priority: 2, provider_status: 'active' as const },
    ];
    const { service, admitMock, warnSpy, errorSpy } = makeDispatcherWithCandidates(candidates);

    const result = await service.processClaim(claim);

    expect(result.outcome).toBe('accepted');
    expect(admitMock).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p-disabled');
    expect(admitMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p-active');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: expect.stringContaining('not active'),
        providerId: 'p-disabled',
        status: 'disabled',
        messageId: claim.messageId,
        orgId: claim.orgId,
      }),
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('excludes draining provider before circuit admission and admits the next active provider', async () => {
    const candidates = [
      { id: 'opa-1', provider_id: 'p-draining', priority: 1, provider_status: 'draining' as const },
      { id: 'opa-2', provider_id: 'p-active', priority: 2, provider_status: 'active' as const },
    ];
    const { service, admitMock, warnSpy, errorSpy } = makeDispatcherWithCandidates(candidates);

    const result = await service.processClaim(claim);

    expect(result.outcome).toBe('accepted');
    expect(admitMock).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p-draining');
    expect(admitMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p-active');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: expect.stringContaining('not active'),
        providerId: 'p-draining',
        status: 'draining',
        messageId: claim.messageId,
        orgId: claim.orgId,
      }),
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('when all assigned providers are disabled or draining, never calls circuit admission and fails NO_ELIGIBLE_PROVIDER', async () => {
    const candidates = [
      { id: 'opa-1', provider_id: 'p-disabled', priority: 1, provider_status: 'disabled' as const },
      { id: 'opa-2', provider_id: 'p-draining', priority: 2, provider_status: 'draining' as const },
    ];
    const { service, admitMock, queries, warnSpy, errorSpy } =
      makeDispatcherWithCandidates(candidates);

    const result = await service.processClaim(claim);

    expect(result).toEqual({
      messageId: claim.messageId,
      attemptId: undefined,
      outcome: 'circuit_refused',
      error: 'NO_ELIGIBLE_PROVIDER',
    });
    expect(admitMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).not.toHaveBeenCalled();

    const eventInsert = queries.find((q) => q.sql.includes('INSERT INTO message_events'));
    expect(eventInsert).toBeDefined();
    const payload = JSON.parse(eventInsert!.params![3] as string);
    expect(payload).toEqual({
      reason: 'NO_ELIGIBLE_PROVIDER',
      details: 'No assigned provider is active (disabled or draining)',
    });
  });

  it('logs provider circuit refusal with messageId and orgId (issue #47, QAF-022)', async () => {
    const candidates = [
      {
        id: 'opa-1',
        provider_id: 'p-open-circuit',
        priority: 1,
        provider_status: 'active' as const,
      },
      { id: 'opa-2', provider_id: 'p-active', priority: 2, provider_status: 'active' as const },
    ];
    const { service, stateStore, warnSpy } = makeDispatcherWithCandidates(candidates);

    // First candidate refused by open circuit; second candidate admitted
    jest.spyOn(stateStore, 'admit').mockImplementation(async (_tx, _principal, providerId) => {
      if (providerId === 'p-open-circuit') {
        return { admitted: false, state: 'open', generation: 1 } as never;
      }
      // An admitted result always carries its admission (R-7 reads its adapter key).
      return {
        admitted: true,
        state: 'closed',
        generation: 0,
        admission: { adapterKey: 'simulator' },
      } as never;
    });

    const result = await service.processClaim(claim);
    expect(result.outcome).toBe('accepted');

    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: 'Provider circuit refused admission; trying next candidate',
        providerId: 'p-open-circuit',
        state: 'open',
        messageId: claim.messageId,
        orgId: claim.orgId,
      }),
    );
  });

  describe('organization lifecycle & pre-submission race protection (U13.2)', () => {
    const candidates = [
      { id: 'opa-1', provider_id: 'p-active', priority: 1, provider_status: 'active' as const },
    ];

    it('holds message with 60s backoff when organization is suspended at claim time', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(candidates, {
        orgStatuses: 'suspended',
      });

      const result = await service.processClaim(claim);

      expect(result).toEqual({
        messageId: claim.messageId,
        outcome: 'held',
        error: 'Organization suspended',
      });
      expect(executor.execute).not.toHaveBeenCalled();

      const queueUpdate = queries.find(
        (q) => q.sql.includes('UPDATE message_dispatch_queue') && q.sql.includes('60 seconds'),
      );
      expect(queueUpdate).toBeDefined();
    });

    it('terminalizes message as failed when organization is closed at claim time', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(candidates, {
        orgStatuses: 'closed',
      });

      const result = await service.processClaim(claim);

      expect(result).toEqual({
        messageId: claim.messageId,
        outcome: 'failed',
        error: 'Organization closed',
      });
      expect(executor.execute).not.toHaveBeenCalled();

      const msgUpdate = queries.find(
        (q) => q.sql.includes('UPDATE messages') && q.sql.includes("status = 'failed'"),
      );
      expect(msgUpdate).toBeDefined();

      const queueDelete = queries.find((q) => q.sql.includes('DELETE FROM message_dispatch_queue'));
      expect(queueDelete).toBeDefined();
    });

    it('pre-submission race protection: aborts provider submission and holds message if suspended after claim intent', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(candidates, {
        orgStatuses: ['active', 'suspended'],
      });

      const result = await service.processClaim(claim);

      expect(result).toEqual({
        messageId: claim.messageId,
        outcome: 'held',
        error: 'Organization suspended before provider submission',
      });
      expect(executor.execute).not.toHaveBeenCalled();

      const msgRevert = queries.find(
        (q) => q.sql.includes('UPDATE messages') && q.sql.includes("status = 'queued'"),
      );
      expect(msgRevert).toBeDefined();

      const attemptFail = queries.find(
        (q) =>
          q.sql.includes('UPDATE message_attempts') &&
          q.sql.includes('Organization was suspended before provider submission'),
      );
      expect(attemptFail).toBeDefined();

      const queueBackoff = queries.find(
        (q) => q.sql.includes('UPDATE message_dispatch_queue') && q.sql.includes('60 seconds'),
      );
      expect(queueBackoff).toBeDefined();
    });

    it('pre-submission race protection: aborts provider submission and fails message if closed after claim intent', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(candidates, {
        orgStatuses: ['active', 'closed'],
      });

      const result = await service.processClaim(claim);

      expect(result).toEqual({
        messageId: claim.messageId,
        outcome: 'failed',
        error: 'Organization closed',
      });
      expect(executor.execute).not.toHaveBeenCalled();

      const msgFail = queries.find(
        (q) => q.sql.includes('UPDATE messages') && q.sql.includes("status = 'failed'"),
      );
      expect(msgFail).toBeDefined();

      const attemptFail = queries.find(
        (q) =>
          q.sql.includes('UPDATE message_attempts') &&
          q.sql.includes("failure_reason = 'Organization is closed'"),
      );
      expect(attemptFail).toBeDefined();

      const eventInsert = queries.find(
        (q) => q.sql.includes('INSERT INTO message_events') && q.sql.includes('message.failed'),
      );
      expect(eventInsert).toBeDefined();

      const queueDelete = queries.find((q) => q.sql.includes('DELETE FROM message_dispatch_queue'));
      expect(queueDelete).toBeDefined();
    });
  });

  // --- Gemini review F-2: the dispatch-time single-part defence with SMS_SEGMENT_CEILING = 1 ------

  describe('SMS segment ceiling 1 (D5/E single-part pilot) at the dispatch boundary', () => {
    const DLT = {
      entityId: '1201159123456789012',
      templateId: '1207161234567890123',
      headerId: 'ALENDE',
    };
    const smsCandidates = [
      { id: 'opa-1', provider_id: 'p-sms', priority: 1, provider_status: 'active' as const },
    ];
    const sqlOf = (queries: { sql: string }[]) => queries.map((q) => q.sql);
    const indexOf = (queries: { sql: string }[], fragment: string) =>
      sqlOf(queries).findIndex((q) => q.includes(fragment));

    it('refuses a stored multipart SMS fail-closed: failed + event + settlement + dequeue + COMMIT, no provider selection, admission, attempt or submission', async () => {
      const { service, admitMock, executor, queries, errorSpy } = makeDispatcherWithCandidates(
        smsCandidates,
        {
          smsMaxSegments: 1,
          channelCode: 'sms',
          payload: { text: 'a'.repeat(161), dlt: DLT },
          billingEnforced: true,
        },
      );

      const result = await service.processClaim(claim);

      const reason =
        'SMS_MULTIPART_NOT_ALLOWED: stored SMS text needs 2 segments; this deployment dispatches single-part SMS only';
      expect(result).toEqual({ messageId: claim.messageId, outcome: 'failed', error: reason });

      // No provider is selected, admitted or called, and no attempt row is written.
      expect(executor.execute).not.toHaveBeenCalled();
      expect(admitMock).not.toHaveBeenCalled();
      expect(indexOf(queries, 'FROM organization_provider_assignments')).toBe(-1);
      expect(indexOf(queries, 'INSERT INTO message_attempts')).toBe(-1);
      expect(sqlOf(queries)).not.toContain('ROLLBACK');

      // The message fails permanently with the refusal reason.
      const update = queries.find((q) => q.sql.includes("SET status = 'failed'"));
      expect(update?.params).toEqual([reason, claim.messageId]);
      const event = queries.find((q) => q.sql.includes("'message.failed'"));
      expect(JSON.parse(String(event?.params?.[3]))).toEqual({ reason, attempts: 0 });

      // Billing-enforced message: the message settlement runs (it releases the reservation and
      // posts no charge for a failed message, migration 0054), inside the same transaction,
      // after the event and before the queue row is deleted and the transaction commits.
      const settle = indexOf(queries, 'app_dispatch_message_settle()');
      const dequeue = indexOf(queries, 'DELETE FROM message_dispatch_queue');
      const commit = sqlOf(queries).lastIndexOf('COMMIT');
      expect(
        sqlOf(queries).filter((q) => q.includes('app_dispatch_message_settle()')),
      ).toHaveLength(1);
      expect(indexOf(queries, "'message.failed'")).toBeLessThan(settle);
      expect(settle).toBeLessThan(dequeue);
      expect(dequeue).toBeLessThan(commit);
      expect(commit).toBe(queries.length - 1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('refuses a stored UCS-2 71-character SMS, and a stored maxSegments of 10 cannot raise the ceiling', async () => {
      const { service, executor, admitMock } = makeDispatcherWithCandidates(smsCandidates, {
        smsMaxSegments: 1,
        channelCode: 'sms',
        payload: { text: 'я'.repeat(71), dlt: DLT, maxSegments: 10 },
      });

      const result = await service.processClaim(claim);

      expect(result.outcome).toBe('failed');
      expect(result.error).toMatch(/^SMS_MULTIPART_NOT_ALLOWED: stored SMS text needs 2 segments/);
      expect(executor.execute).not.toHaveBeenCalled();
      expect(admitMock).not.toHaveBeenCalled();
    });

    it('a refused message submitted without billing enforcement runs no settlement', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(smsCandidates, {
        smsMaxSegments: 1,
        channelCode: 'sms',
        payload: { text: 'a'.repeat(161), dlt: DLT },
        billingEnforced: false,
      });

      const result = await service.processClaim(claim);

      expect(result.error).toMatch(/^SMS_MULTIPART_NOT_ALLOWED: /);
      expect(executor.execute).not.toHaveBeenCalled();
      expect(indexOf(queries, 'app_dispatch_message_settle()')).toBe(-1);
      expect(indexOf(queries, 'DELETE FROM message_dispatch_queue')).toBeGreaterThan(-1);
    });

    it('control: a single-part SMS (160 GSM-7) under ceiling 1 passes the boundary and is submitted once', async () => {
      const { service, executor, admitMock } = makeDispatcherWithCandidates(smsCandidates, {
        smsMaxSegments: 1,
        channelCode: 'sms',
        payload: { text: 'a'.repeat(160), dlt: DLT },
      });

      const result = await service.processClaim(claim);

      expect(result.error ?? '').not.toMatch(/SMS_MULTIPART_NOT_ALLOWED/);
      expect(admitMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p-sms');
      expect(executor.execute).toHaveBeenCalledTimes(1);
    });

    it('control: the same 161-character SMS under the development ceiling of 10 is not refused at the boundary', async () => {
      const { service, executor } = makeDispatcherWithCandidates(smsCandidates, {
        smsMaxSegments: 10,
        channelCode: 'sms',
        payload: { text: 'a'.repeat(161), dlt: DLT },
      });

      const result = await service.processClaim(claim);

      expect(result.error ?? '').not.toMatch(/SMS_MULTIPART_NOT_ALLOWED/);
      expect(executor.execute).toHaveBeenCalledTimes(1);
    });
  });
  // R-7 (03-Dec-2026): a simulator behaviour is a simulator-only variant. The executor refuses
  // any variant for another adapter, so a real adapter must be executed with none.
  describe('R-7: the simulator behaviour goes to the simulator only', () => {
    const active = [
      { id: 'opa-1', provider_id: 'p-1', priority: 1, provider_status: 'active' as const },
    ];
    const capabilityReads = (queries: { sql: string }[]) =>
      queries.filter((q) => q.sql.includes("capability_key = 'simulator_behavior'")).length;

    it('the simulator: its behaviour capability is read and passed (default SUCCESS)', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(active);

      await service.processClaim(claim);

      expect(capabilityReads(queries)).toBe(1);
      expect(executor.execute).toHaveBeenCalledTimes(1);
      expect((executor.execute as jest.Mock).mock.calls[0]).toHaveLength(3);
      expect((executor.execute as jest.Mock).mock.calls[0][2]).toBe('SUCCESS');
    });

    it('a non-simulator adapter: no behaviour is read and none is passed', async () => {
      const { service, executor, queries } = makeDispatcherWithCandidates(active, {
        adapterKey: 'smpp',
      });

      const result = await service.processClaim(claim);

      expect(result.outcome).toBe('accepted');
      expect(capabilityReads(queries)).toBe(0);
      expect(executor.execute).toHaveBeenCalledTimes(1);
      expect((executor.execute as jest.Mock).mock.calls[0][2]).toBeUndefined();
    });
  });
});
