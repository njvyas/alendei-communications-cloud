import {
  CHANNEL_CODES,
  PROVIDER_ADAPTER_KEYS,
  PROVIDER_FAILURE_CATEGORIES,
  PROVIDER_HEALTH_DEFAULTS,
  PROVIDER_SUBMISSION_DEFAULTS,
  RETRYABLE_FAILURE_CATEGORIES,
  SIMULATOR_BEHAVIORS,
  type ChannelCode,
  type ProviderAdapter,
  type ProviderAdapterContext,
  type ProviderHealthCheckOptions,
  type ProviderHealthProbe,
  type ProviderSubmission,
  type ProviderSubmissionResult,
  type SimulatorBehavior,
  type SimulatorHealthBehavior,
  type SubmissionPermit,
} from '@acc/contracts';

import { ProviderAdapterNotRegistered, ProviderAdapterRegistry } from './adapter-registry';
import {
  CircuitAdmission,
  CircuitAdmissionRequired,
  CircuitAdmissions,
  GuardedProviderAdapter,
  ProviderAdapterRefused,
  type AdapterSubmitOptions,
  type AdmissionGrant,
} from './circuit-admission';
import { ProviderAdapterUnsupportedOperation, SimulatorAdapter } from './simulator.adapter';
import { ProviderAdapterVariantRefused, ProviderSubmissionExecutor } from './submission-executor';
import type { SubmissionTimer } from './submission-timer';
import { SmppAdapter } from './smpp/smpp.adapter';
import { DISABLED_SMPP_RUNTIME } from './smpp/smpp-runtime';

/**
 * R-2 (03-Dec-2026): the SMPP adapter as a disabled deployment builds it (no profiles, a
 * credential source that never resolves), so a test registry matches PROVIDER_ADAPTER_KEYS.
 */
const disabledSmppAdapter = () =>
  new SmppAdapter({
    providers: DISABLED_SMPP_RUNTIME.providers,
    bindSecrets: DISABLED_SMPP_RUNTIME.bindSecrets,
    receiptKeys: () => Promise.reject(new Error('no receipt keys in this test')),
  });
const withDisabledSmpp = (adapters: readonly GuardedProviderAdapter[]): GuardedProviderAdapter[] =>
  adapters.some((a) => a.adapterKey === 'smpp')
    ? [...adapters]
    : [...adapters, disabledSmppAdapter()];

/**
 * A virtual clock: `sleep` registers a wake-up, `advance` moves time and wakes
 * every sleeper that is due, in order. Nothing here waits on the wall clock, so
 * every latency below is exact.
 */
class VirtualTimer implements SubmissionTimer {
  private time = 0;
  private sleepers: { at: number; wake: () => void }[] = [];

  now(): number {
    return this.time;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const sleeper = { at: this.time + ms, wake: resolve };
      this.sleepers.push(sleeper);
      signal?.addEventListener(
        'abort',
        () => {
          this.sleepers = this.sleepers.filter((s) => s !== sleeper);
          resolve();
        },
        { once: true },
      );
    });
  }

  /** Moves time forward, letting each woken sleeper's continuation run before the next. */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      await flush();
      const due = this.sleepers.filter((s) => s.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.time = due.at;
      this.sleepers = this.sleepers.filter((s) => s !== due);
      due.wake();
    }
    this.time = target;
    await flush();
  }

  get pending(): number {
    return this.sleepers.length;
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const PROVIDER = '01900000-0000-7000-8000-000000000001';

const context = (overrides: Partial<ProviderAdapterContext> = {}): ProviderAdapterContext => ({
  providerId: PROVIDER,
  adapterKey: 'simulator',
  channel: 'sms',
  capabilities: {},
  ...overrides,
});

const submission = (overrides: Partial<ProviderSubmission> = {}): ProviderSubmission => ({
  submissionId: '01900000-0000-7000-8000-0000000000aa',
  correlationId: '01900000-0000-7000-8000-0000000000bb',
  channel: 'sms',
  recipient: 'simulator:test-recipient',
  content: { text: 'synthetic' },
  ...overrides,
});

type Submit = (
  context: ProviderAdapterContext,
  submission: ProviderSubmission,
  options: AdapterSubmitOptions,
) => Promise<ProviderSubmissionResult>;

const acceptAll: Submit = async (_c, sub) => ({
  outcome: 'accepted',
  submissionId: sub.submissionId,
  correlationId: sub.correlationId,
  providerMessageId: 'p',
  latencyMs: 0,
});

/** A guarded test adapter: what `submit` does is the test's; `send` is the base's guard. */
class FakeAdapter extends GuardedProviderAdapter {
  readonly adapterKey: string;
  readonly #submit: Submit;
  readonly #health: (
    context: ProviderAdapterContext,
    options?: ProviderHealthCheckOptions,
  ) => Promise<ProviderHealthProbe>;

  constructor(
    options: {
      submit?: Submit;
      health?: FakeAdapter['healthCheck'];
      adapterKey?: string;
    } = {},
  ) {
    super();
    this.adapterKey = options.adapterKey ?? 'simulator';
    this.#submit = options.submit ?? acceptAll;
    this.#health = options.health ?? (async () => ({ healthy: true, latencyMs: 0 }));
    Object.freeze(this);
  }

  capabilities() {
    return { channels: ['sms'] as ChannelCode[] };
  }

  healthCheck(context: ProviderAdapterContext, options?: ProviderHealthCheckOptions) {
    return this.#health(context, options);
  }

  protected submit(
    context: ProviderAdapterContext,
    submission: ProviderSubmission,
    options: AdapterSubmitOptions,
  ) {
    return this.#submit(context, submission, options);
  }

  estimateCost(): Promise<never> {
    return Promise.reject(new Error('n/a'));
  }

  checkStatus(): Promise<never> {
    return Promise.reject(new Error('n/a'));
  }

  verifyWebhook(): Promise<never> {
    return Promise.reject(new Error('n/a'));
  }
  parseWebhook(): never {
    throw new Error('n/a');
  }
}

/**
 * A ledger, its executor, and an issuer standing in for the circuit's
 * admission (`ProviderStateStore.admit`, not under test here) — the executor
 * itself refuses any call without one (`PROVIDER_ADAPTER.md` §6h).
 */
function rig(
  timer: SubmissionTimer = new VirtualTimer(),
  options: {
    adapters?: GuardedProviderAdapter[];
    submissionTimeoutMs?: number;
    /** R-9: the executor's permitted real-provider recipients (default none). */
    permittedRealRecipients?: readonly string[];
  } = {},
) {
  const ledger = new CircuitAdmissions(timer, { submissionTimeoutMs: options.submissionTimeoutMs });
  const issuer = ledger.claimIssuer();
  const executor = new ProviderSubmissionExecutor(
    timer,
    ledger,
    // R-2: the registry must match PROVIDER_ADAPTER_KEYS; SMPP is present and disabled.
    withDisabledSmpp(options.adapters ?? [new SimulatorAdapter(timer)]),
    undefined,
    { permittedRealRecipients: options.permittedRealRecipients },
  );
  const admit = (overrides: Partial<AdmissionGrant> = {}) =>
    issuer.issue({
      providerId: PROVIDER,
      adapterKey: 'simulator',
      channel: 'sms',
      capabilities: {},
      ticket: { generation: 0, probeId: null },
      circuitPolicyVersion: 1,
      ...overrides,
    });
  return { ledger, issuer, executor, admit };
}

/** Counts every call that reached the simulated provider. */
const simulated = () =>
  jest.spyOn(SimulatorAdapter.prototype as unknown as { simulate: () => unknown }, 'simulate');

afterEach(() => jest.restoreAllMocks());

/** Runs one submission through the executor, driving the virtual clock until it settles. */
async function run(
  behavior: SimulatorBehavior | undefined,
  timeoutMs: number = PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS,
  grant: Partial<AdmissionGrant> = {},
): Promise<{ result: ProviderSubmissionResult; timer: VirtualTimer }> {
  const timer = new VirtualTimer();
  const { executor, admit } = rig(timer, { submissionTimeoutMs: timeoutMs });
  let settled: ProviderSubmissionResult | undefined;
  let failed: unknown;
  void executor.execute(admit(grant), submission(), behavior).then(
    (s) => (settled = s.result),
    (error: unknown) => (failed = error),
  );
  await timer.advance(timeoutMs + 1000);
  // A refusal is a failure of the genuine flow, reported as such.
  if (failed !== undefined) throw failed;
  return { result: settled!, timer };
}

describe('provider adapter contract (Phase 2.2)', () => {
  it('the simulator implements every member of the ProviderAdapter port', () => {
    const adapter: ProviderAdapter = new SimulatorAdapter(new VirtualTimer());
    for (const member of [
      'capabilities',
      'healthCheck',
      'send',
      'estimateCost',
      'checkStatus',
      'verifyWebhook',
      'parseWebhook',
    ] as const) {
      expect(typeof adapter[member]).toBe('function');
    }
    expect(adapter.adapterKey).toBe('simulator');
    expect(adapter.capabilities().channels).toEqual(CHANNEL_CODES);
  });

  it('the members without behaviour (estimateCost, checkStatus) exist and refuse explicitly', async () => {
    const adapter = new SimulatorAdapter(new VirtualTimer());
    await expect(adapter.estimateCost()).rejects.toBeInstanceOf(
      ProviderAdapterUnsupportedOperation,
    );
    await expect(adapter.checkStatus()).rejects.toThrow(
      'checkStatus is not implemented in Phase 2',
    );
    // Phase 5.0: verifyWebhook/parseWebhook have behaviour (simulator-webhook.spec.ts);
    // without a wired signing key, verification refuses as a configuration error.
    await expect(
      adapter.verifyWebhook(context(), {
        headers: {},
        rawBody: new Uint8Array(),
        receivedAt: new Date(),
      }),
    ).rejects.toThrow('no webhook signing key is configured');
    const scenario: ProviderAdapter = adapter.forBehavior('SUCCESS');
    await expect(scenario.estimateCost(context(), submission())).rejects.toBeInstanceOf(
      ProviderAdapterUnsupportedOperation,
    );
  });

  it('the failure taxonomy is closed, and retryability is fixed per category', () => {
    expect(PROVIDER_FAILURE_CATEGORIES).toEqual([
      'TIMEOUT',
      'PROVIDER_ERROR',
      'RATE_LIMITED',
      'AUTH_ERROR',
      'INVALID_REQUEST',
      'INVALID_RECIPIENT',
      'UNSUPPORTED_CONTENT',
      'CONFIGURATION_ERROR',
      'UNKNOWN',
    ]);
    expect([...RETRYABLE_FAILURE_CATEGORIES].sort()).toEqual([
      'PROVIDER_ERROR',
      'RATE_LIMITED',
      'TIMEOUT',
    ]);
  });
});

describe('SimulatorAdapter — the seven submission-time behaviours, deterministically', () => {
  const expectations: Record<
    SimulatorBehavior,
    {
      outcome: 'accepted' | 'rejected';
      category?: string;
      retryable?: boolean;
      providerCode?: string | null;
      /** Phase 7 PR 7-5: a simulated provider answer is `provider`; the executor's timeout is `local`. */
      origin?: 'provider' | 'local';
      latencyMs: number;
    }
  > = {
    SUCCESS: { outcome: 'accepted', latencyMs: 0 },
    SLOW_RESPONSE: {
      outcome: 'accepted',
      latencyMs: PROVIDER_SUBMISSION_DEFAULTS.SIMULATOR_SLOW_RESPONSE_MS,
    },
    TIMEOUT: {
      outcome: 'rejected',
      category: 'TIMEOUT',
      retryable: true,
      providerCode: null,
      origin: 'local',
      latencyMs: PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS,
    },
    '500': {
      outcome: 'rejected',
      category: 'PROVIDER_ERROR',
      retryable: true,
      providerCode: 'SIM-500',
      origin: 'provider',
      latencyMs: 0,
    },
    '429': {
      outcome: 'rejected',
      category: 'RATE_LIMITED',
      retryable: true,
      providerCode: 'SIM-429',
      origin: 'provider',
      latencyMs: 0,
    },
    INVALID_CREDENTIALS: {
      outcome: 'rejected',
      category: 'AUTH_ERROR',
      retryable: false,
      providerCode: 'SIM-401',
      origin: 'provider',
      latencyMs: 0,
    },
    INVALID_REQUEST: {
      outcome: 'rejected',
      category: 'INVALID_REQUEST',
      retryable: false,
      providerCode: 'SIM-400',
      origin: 'provider',
      latencyMs: 0,
    },
  };

  it('covers exactly the frozen matrix', () => {
    expect(Object.keys(expectations).sort()).toEqual([...SIMULATOR_BEHAVIORS].sort());
  });

  for (const behavior of SIMULATOR_BEHAVIORS) {
    it(`${behavior} → ${expectations[behavior].outcome}${expectations[behavior].category ? ` / ${expectations[behavior].category}` : ''}`, async () => {
      const expected = expectations[behavior];
      const { result, timer } = await run(behavior);
      expect(result.outcome).toBe(expected.outcome);
      expect(result.submissionId).toBe(submission().submissionId);
      expect(result.correlationId).toBe(submission().correlationId);
      expect(result.latencyMs).toBe(expected.latencyMs);
      if (result.outcome === 'accepted') {
        // Derived from the submission id: the same submission always gets the same reference.
        expect(result.providerMessageId).toBe(`sim-${submission().submissionId}`);
        expect('failure' in result).toBe(false);
      } else {
        expect(result.failure).toMatchObject({
          category: expected.category,
          retryable: expected.retryable,
          providerCode: expected.providerCode,
          origin: expected.origin,
        });
        expect('providerMessageId' in result).toBe(false);
      }
      // Nothing is left waiting: a timed-out wait is aborted, not abandoned.
      expect(timer.pending).toBe(0);
    });
  }

  it('is reproducible: the same behaviour and submission give the same result, run after run', async () => {
    for (const behavior of SIMULATOR_BEHAVIORS) {
      const a = await run(behavior);
      const b = await run(behavior);
      expect(b.result).toEqual(a.result);
    }
  });

  it('SLOW_RESPONSE is still accepted when the timeout is only just longer than its latency, and is a TIMEOUT when shorter', async () => {
    const slow = PROVIDER_SUBMISSION_DEFAULTS.SIMULATOR_SLOW_RESPONSE_MS;
    expect((await run('SLOW_RESPONSE', slow + 1)).result.outcome).toBe('accepted');
    const short = (await run('SLOW_RESPONSE', slow - 1)).result;
    expect(short.outcome).toBe('rejected');
    expect(short.outcome === 'rejected' && short.failure.category).toBe('TIMEOUT');
  });

  it('without an explicit behaviour, or with an unknown one, or for a channel it does not serve, the simulator answers CONFIGURATION_ERROR — never success', async () => {
    const noBehaviour = (await run(undefined)).result;
    expect(noBehaviour.outcome === 'rejected' && noBehaviour.failure.category).toBe(
      'CONFIGURATION_ERROR',
    );
    const unknown = (await run('DELIVERY_DELAY' as SimulatorBehavior)).result;
    expect(unknown.outcome === 'rejected' && unknown.failure.category).toBe('CONFIGURATION_ERROR');
    const foreign = (await run('SUCCESS', undefined, { channel: 'fax' as never })).result;
    expect(foreign.outcome === 'rejected' && foreign.failure.category).toBe('CONFIGURATION_ERROR');
  });

  describe('channel and SMS metadata (Phase 4.2)', () => {
    const DLT = {
      entityId: '1201159123456789012',
      templateId: '1207161234567890123',
      headerId: 'ALENDE',
    };

    /** One submission through the executor, with the grant and submission given. */
    async function send(
      grant: Partial<AdmissionGrant>,
      sub: Partial<ProviderSubmission>,
    ): Promise<ProviderSubmissionResult> {
      const timer = new VirtualTimer();
      const { executor, admit } = rig(timer);
      const settled = executor.execute(admit(grant), submission(sub), 'SUCCESS');
      await timer.advance(1000);
      return (await settled).result;
    }
    const category = (r: ProviderSubmissionResult) =>
      r.outcome === 'rejected' && r.failure.category;

    it('a submission labelled for another channel than the provider is CONFIGURATION_ERROR, never accepted', async () => {
      // The pre-4.2 dispatcher labelled every submission whatsapp, whatever the provider served.
      expect(category(await send({ channel: 'sms' }, { channel: 'whatsapp' }))).toBe(
        'CONFIGURATION_ERROR',
      );
      expect(category(await send({ channel: 'whatsapp' }, { channel: 'sms' }))).toBe(
        'CONFIGURATION_ERROR',
      );
    });

    it('accepts an SMS submission with well-formed DLT metadata, and one without (a test-send)', async () => {
      expect(
        (await send({}, { sms: { dlt: DLT, encoding: 'GSM-7', segments: 1, maxSegments: 2 } }))
          .outcome,
      ).toBe('accepted');
      expect((await send({}, { sms: { dlt: DLT, encoding: 'UCS-2', segments: 10 } })).outcome).toBe(
        'accepted',
      );
      expect((await send({}, {})).outcome).toBe('accepted');
      expect((await send({ channel: 'whatsapp' }, { channel: 'whatsapp' })).outcome).toBe(
        'accepted',
      );
    });

    it('malformed SMS metadata, or SMS metadata on another channel, is INVALID_REQUEST / SIM-400', async () => {
      const cases: Partial<ProviderSubmission>[] = [
        { sms: { dlt: { ...DLT, entityId: 'not-numeric' }, encoding: 'GSM-7', segments: 1 } },
        { sms: { dlt: { ...DLT, extra: 'x' } as never, encoding: 'GSM-7', segments: 1 } },
        { sms: { dlt: DLT, encoding: 'GSM-7', segments: 1, maxSegments: 0 } },
        { sms: { dlt: DLT, encoding: 'GSM-7', segments: 1, maxSegments: 1.5 } },
        // Gate F.2 scope F.2.2: encoding and segment count are part of the submission.
        { sms: { dlt: DLT } as never },
        { sms: { dlt: DLT, segments: 1 } as never },
        { sms: { dlt: DLT, encoding: 'UTF-8' as never, segments: 1 } },
        { sms: { dlt: DLT, encoding: 'GSM-7', segments: 0 } },
        { sms: { dlt: DLT, encoding: 'GSM-7', segments: 1.5 } },
        { sms: { dlt: DLT, encoding: 'GSM-7', segments: 11 } },
        { sms: { dlt: DLT, encoding: 'GSM-7', segments: 3, maxSegments: 2 } },
      ];
      for (const sub of cases) {
        const r = await send({}, sub);
        expect(category(r)).toBe('INVALID_REQUEST');
        expect(r.outcome === 'rejected' && r.failure.providerCode).toBe('SIM-400');
      }
      expect(
        category(
          await send(
            { channel: 'whatsapp' },
            { channel: 'whatsapp', sms: { dlt: DLT, encoding: 'GSM-7', segments: 1 } },
          ),
        ),
      ).toBe('INVALID_REQUEST');
    });

    describe('RCS content', () => {
      const rcsGrant = { channel: 'rcs' as const };
      const text = { messageType: 'text', text: 'Hello RCS' } as const;
      const card = {
        messageType: 'rich_card',
        card: {
          title: 'Offer',
          suggestions: [
            {
              type: 'action_open_url',
              text: 'Open',
              postbackData: 'o',
              url: 'https://example.com',
            },
          ],
        },
      } as const;
      const media = { messageType: 'media', media: { url: 'https://example.com/a.png' } } as const;

      it('accepts each RCS type on an RCS provider without a declaration', async () => {
        for (const rcs of [text, media, card]) {
          expect((await send(rcsGrant, { channel: 'rcs', rcs })).outcome).toBe('accepted');
        }
      });

      it('malformed RCS content, or RCS content on another channel, is INVALID_REQUEST / SIM-400', async () => {
        const unsafe = {
          messageType: 'text',
          text: 'x',
          suggestions: [
            { type: 'action_open_url', text: 'Open', postbackData: 'o', url: 'javascript:x' },
          ],
        };
        for (const rcs of [{ messageType: 'text', text: '' }, unsafe, { messageType: 'nope' }]) {
          const r = await send(rcsGrant, { channel: 'rcs', rcs: rcs as never });
          expect(category(r)).toBe('INVALID_REQUEST');
          expect(r.outcome === 'rejected' && r.failure.providerCode).toBe('SIM-400');
        }
        expect(category(await send({}, { rcs: text }))).toBe('INVALID_REQUEST');
      });

      it('a type the provider declares it does not carry is UNSUPPORTED_CONTENT / SIM-415, never accepted', async () => {
        const declared = {
          ...rcsGrant,
          capabilities: { rcs_message_types: ['text'] },
        };
        expect((await send(declared, { channel: 'rcs', rcs: text })).outcome).toBe('accepted');
        for (const rcs of [media, card]) {
          const r = await send(declared, { channel: 'rcs', rcs });
          expect(category(r)).toBe('UNSUPPORTED_CONTENT');
          expect(r.outcome === 'rejected' && r.failure.providerCode).toBe('SIM-415');
        }
      });
    });
  });

  it('health check is deterministic', async () => {
    await expect(new SimulatorAdapter(new VirtualTimer()).healthCheck()).resolves.toEqual({
      healthy: true,
      latencyMs: 0,
    });
  });
});

describe('ProviderSubmissionExecutor — normalization', () => {
  const executeWith = async (submit: Submit) => {
    const { executor, admit } = rig(new VirtualTimer(), {
      adapters: [new FakeAdapter({ submit })],
    });
    return (await executor.execute(admit(), submission())).result;
  };

  it('an adapter that throws becomes rejected / UNKNOWN, not an error and never a success', async () => {
    const result = await executeWith(() =>
      Promise.reject(new Error('boom: secret-looking detail')),
    );
    expect(result).toMatchObject({
      outcome: 'rejected',
      failure: { category: 'UNKNOWN', retryable: false, providerCode: null },
    });
    expect(JSON.stringify(result)).not.toContain('secret-looking detail');
  });

  it('a result outside the contract becomes rejected / UNKNOWN', async () => {
    for (const bogus of [
      { outcome: 'delivered' },
      { outcome: 'accepted' }, // no providerMessageId
      { outcome: 'rejected', failure: { category: 'VENDOR_SPECIFIC_E42' } },
      null,
    ]) {
      const result = await executeWith(() => Promise.resolve(bogus as never));
      expect(result.outcome === 'rejected' && result.failure.category).toBe('UNKNOWN');
    }
  });

  it('retryability and identifiers are the executor’s, not the adapter’s', async () => {
    const result = await executeWith(() =>
      Promise.resolve({
        outcome: 'rejected',
        submissionId: 'forged',
        correlationId: 'forged',
        failure: {
          category: 'AUTH_ERROR',
          retryable: true,
          providerCode: 'X',
          message: 'm',
          origin: 'provider',
        },
        latencyMs: 999,
      }),
    );
    expect(result).toMatchObject({
      submissionId: submission().submissionId,
      correlationId: submission().correlationId,
      failure: { category: 'AUTH_ERROR', retryable: false },
      latencyMs: 0,
    });
  });

  // Phase 7 PR 7-5 (owner decision 09-Nov-2026): whether a provider response decided a
  // failure is recorded at this boundary, never inferred from the category name.
  describe('failure origin', () => {
    const rejectedWith = (failure: Record<string, unknown>) =>
      executeWith(() =>
        Promise.resolve({
          outcome: 'rejected',
          submissionId: 's',
          correlationId: 'c',
          failure: { retryable: false, providerCode: null, message: 'm', ...failure },
          latencyMs: 1,
        } as never),
      );

    it('a provider-originated authentication failure keeps origin provider', async () => {
      const result = await rejectedWith({ category: 'AUTH_ERROR', origin: 'provider' });
      expect(result.outcome === 'rejected' && result.failure).toMatchObject({
        category: 'AUTH_ERROR',
        origin: 'provider',
      });
    });

    it('a locally detected authentication failure keeps origin local', async () => {
      const result = await rejectedWith({ category: 'AUTH_ERROR', origin: 'local' });
      expect(result.outcome === 'rejected' && result.failure.origin).toBe('local');
    });

    it.each([undefined, 'remote', 'PROVIDER', true])(
      'an absent or unrecognised origin (%s) is held to local',
      async (origin) => {
        const result = await rejectedWith({ category: 'PROVIDER_ERROR', origin });
        expect(result.outcome === 'rejected' && result.failure.origin).toBe('local');
      },
    );

    it('the executor’s own failures are local: an adapter that threw, a result outside the contract', async () => {
      const threw = await executeWith(() => Promise.reject(new Error('boom')));
      expect(
        threw.outcome === 'rejected' && [threw.failure.category, threw.failure.origin],
      ).toEqual(['UNKNOWN', 'local']);
      const bogus = await executeWith(() => Promise.resolve({ outcome: 'delivered' } as never));
      expect(bogus.outcome === 'rejected' && bogus.failure.origin).toBe('local');
    });
  });

  it('the settled result is frozen: what will be recorded cannot be changed afterwards', async () => {
    const { executor, admit } = rig();
    const settled = await executor.execute(admit(), submission(), '500');
    expect(Object.isFrozen(settled)).toBe(true);
    expect(Object.isFrozen(settled.result)).toBe(true);
    expect(() => {
      (settled.result as { outcome: string }).outcome = 'accepted';
    }).toThrow(TypeError);
  });
});

// R-2 (03-Dec-2026): the registered SMPP adapter, as a disabled deployment builds it.
describe('the generic SMPP adapter, registered and disabled (R-2)', () => {
  it('a permitted submission admitted for smpp with no profile is refused locally (CONFIGURATION_ERROR)', async () => {
    const timer = new VirtualTimer();
    const recipient = '+919000000001';
    const { executor, admit } = rig(timer, { permittedRealRecipients: [recipient] });
    const settled = await executor.execute(
      admit({ adapterKey: 'smpp' }),
      submission({ recipient }),
    );
    expect(settled.result).toMatchObject({
      outcome: 'rejected',
      failure: { category: 'CONFIGURATION_ERROR', origin: 'local' },
    });
  });

  it('a simulator behaviour for smpp is still refused (the executor variant rule is unchanged)', async () => {
    const timer = new VirtualTimer();
    const { executor, admit } = rig(timer);
    await expect(
      executor.execute(admit({ adapterKey: 'smpp' }), submission(), 'SUCCESS'),
    ).rejects.toBeInstanceOf(ProviderAdapterVariantRefused);
  });
});

// R-9 (03-Dec-2026): QA-only permitted recipients, enforced for every non-simulator adapter.
describe('R-9: a real provider sends only to a permitted recipient', () => {
  const PERMITTED = '+919000000001';
  function realRig(permitted: readonly string[]) {
    const calls: string[] = [];
    const real = new FakeAdapter({
      adapterKey: 'smpp',
      submit: async (_context, s) => {
        calls.push(s.submissionId);
        return {
          outcome: 'accepted',
          submissionId: s.submissionId,
          correlationId: s.correlationId,
          providerMessageId: 'pm-1',
          latencyMs: 1,
        };
      },
    });
    const timer = new VirtualTimer();
    const r = rig(timer, {
      adapters: [new SimulatorAdapter(timer), real],
      permittedRealRecipients: permitted,
    });
    return { ...r, calls };
  }

  it.each([
    ['not on the list', [PERMITTED], '+919000000002'],
    ['with no list at all (fail closed)', [], PERMITTED],
    ['not an E.164 number', [PERMITTED], 'simulator:test-recipient'],
    ['carrying leading or trailing whitespace', [PERMITTED], ` ${PERMITTED} `],
  ])(
    'a recipient %s is refused INVALID_RECIPIENT (local); the adapter is never called',
    async (_n, permitted, recipient) => {
      const { executor, admit, calls } = realRig(permitted);
      const settled = await executor.execute(
        admit({ adapterKey: 'smpp' }),
        submission({ recipient }),
      );
      expect(settled.result).toMatchObject({
        outcome: 'rejected',
        failure: { category: 'INVALID_RECIPIENT', origin: 'local', retryable: false },
      });
      expect(calls).toEqual([]);
      expect(JSON.stringify(settled.result)).not.toContain(recipient.replace(/^\+/, ''));
    },
  );

  it('a permitted recipient reaches the adapter, with or without its +', async () => {
    for (const recipient of [PERMITTED, PERMITTED.slice(1)]) {
      const { executor, admit, calls } = realRig([PERMITTED]);
      const settled = await executor.execute(
        admit({ adapterKey: 'smpp' }),
        submission({ recipient }),
      );
      expect(settled.result).toMatchObject({ outcome: 'accepted', providerMessageId: 'pm-1' });
      expect(calls).toHaveLength(1);
    }
  });

  it('refuses a malformed or over-long permitted list at construction, without quoting a number (review R9-F4)', () => {
    for (const permitted of [
      [PERMITTED.slice(1)],
      [` ${PERMITTED}`],
      ['+91-900-000'],
      ['simulator:test-recipient'],
      Array.from({ length: 11 }, (_, i) => `+9190000000${String(i).padStart(2, '0')}`),
    ]) {
      let thrown: unknown;
      try {
        realRig(permitted);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(RangeError);
      expect((thrown as Error).message).not.toMatch(/9000/);
    }
  });

  it('the simulator is not affected by the list', async () => {
    const { executor, admit } = realRig([]);
    const settled = await executor.execute(admit(), submission(), 'SUCCESS');
    expect(settled.result.outcome).toBe('accepted');
  });

  it('a refused submission is settled once and recorded once, like any other (review R9-F1)', async () => {
    const { executor, admit, issuer, calls } = realRig([]);
    const admission = admit({ adapterKey: 'smpp' });
    const settled = await executor.execute(admission, submission());
    expect(issuer.takeForRecording(settled)).toMatchObject({
      providerId: PROVIDER,
      result: { outcome: 'rejected', failure: { category: 'INVALID_RECIPIENT', origin: 'local' } },
    });
    expect(() => issuer.takeForRecording(settled)).toThrow('settled submission already recorded');
    // The admission is spent: it cannot be redeemed again for a second attempt.
    await expect(executor.execute(admission, submission())).rejects.toBeInstanceOf(
      CircuitAdmissionRequired,
    );
    expect(calls).toEqual([]);
  });
});

describe('ProviderAdapterRegistry', () => {
  const simulator = () => new SimulatorAdapter(new VirtualTimer());

  it('resolves simulator, and only the keys published in PROVIDER_ADAPTER_KEYS', () => {
    const registry = new ProviderAdapterRegistry([simulator(), disabledSmppAdapter()]);
    expect(registry.resolve('simulator')).toBeInstanceOf(SimulatorAdapter);
    expect([...registry.keys()]).toEqual([...PROVIDER_ADAPTER_KEYS]);
  });

  it('an unknown key fails closed — including case and whitespace variants', () => {
    const registry = new ProviderAdapterRegistry([simulator(), disabledSmppAdapter()]);
    for (const key of [
      'acme_sms',
      'Simulator',
      ' simulator',
      'simulator ',
      '',
      '__proto__',
      'constructor',
    ]) {
      expect(() => registry.resolve(key)).toThrow(ProviderAdapterNotRegistered);
    }
  });

  it('a key registered twice fails at construction, so registration order can never decide', () => {
    expect(() => new ProviderAdapterRegistry([simulator(), simulator()])).toThrow(
      'registered twice',
    );
  });

  it('the registered set must equal the published keys, in both directions', () => {
    expect(() => new ProviderAdapterRegistry([])).toThrow('do not match PROVIDER_ADAPTER_KEYS');
    // R-2: a registry without the (disabled) SMPP adapter is refused too.
    expect(() => new ProviderAdapterRegistry([simulator()])).toThrow(
      'do not match PROVIDER_ADAPTER_KEYS',
    );
    const extra = new FakeAdapter({ adapterKey: 'acme_sms' });
    expect(() => new ProviderAdapterRegistry([simulator(), disabledSmppAdapter(), extra])).toThrow(
      'do not match PROVIDER_ADAPTER_KEYS',
    );
  });

  it('an adapter that is not a GuardedProviderAdapter is refused: a plain object, a spread copy, an Object.create clone', () => {
    const genuine = simulator();
    const clone = Object.freeze(Object.create(SimulatorAdapter.prototype) as object);
    for (const fake of [
      { adapterKey: 'simulator', send: async () => ({}) },
      Object.freeze({ ...genuine, send: genuine.send }),
      clone,
    ]) {
      expect(() => new ProviderAdapterRegistry([fake as never])).toThrow(
        'is not a GuardedProviderAdapter',
      );
    }
    expect(() => new ProviderAdapterRegistry([{ adapterKey: 'simulator' } as never])).toThrow(
      ProviderAdapterRefused,
    );
  });

  it('a subclass that overrides send() is refused at construction; one that replaces it on the instance is refused by the registry', () => {
    class Overriding extends SimulatorAdapter {
      override async send(): Promise<ProviderSubmissionResult> {
        return acceptAll(context(), submission(), { timeoutMs: 1 });
      }
    }
    expect(() => new Overriding(new VirtualTimer())).toThrow('it overrides send()');

    // The inherited `send` is read-only (the base prototype is frozen), so an
    // instance can only shadow it by defining its own property before freezing.
    class Shadowing extends GuardedProviderAdapter {
      readonly adapterKey = 'simulator';
      constructor(replace: boolean) {
        super();
        if (replace) Object.defineProperty(this, 'send', { value: acceptAll });
        Object.freeze(this);
      }
      capabilities() {
        return { channels: ['sms'] as ChannelCode[] };
      }
      async healthCheck() {
        return { healthy: true, latencyMs: 0 };
      }
      protected submit = acceptAll;
      estimateCost(): Promise<never> {
        return Promise.reject(new Error('n/a'));
      }
      checkStatus(): Promise<never> {
        return Promise.reject(new Error('n/a'));
      }
      verifyWebhook(): Promise<never> {
        return Promise.reject(new Error('n/a'));
      }
      parseWebhook(): never {
        throw new Error('n/a');
      }
    }
    expect(() => new ProviderAdapterRegistry([new Shadowing(true)])).toThrow('it overrides send()');
    expect(
      () => new ProviderAdapterRegistry([new Shadowing(false), disabledSmppAdapter()]),
    ).not.toThrow();
  });

  it('an adapter that is not frozen is refused', () => {
    class Thawed extends GuardedProviderAdapter {
      readonly adapterKey = 'simulator';
      constructor() {
        super();
      }
      capabilities() {
        return { channels: ['sms'] as ChannelCode[] };
      }
      async healthCheck() {
        return { healthy: true, latencyMs: 0 };
      }
      protected submit = acceptAll;
      estimateCost(): Promise<never> {
        return Promise.reject(new Error('n/a'));
      }
      checkStatus(): Promise<never> {
        return Promise.reject(new Error('n/a'));
      }
      verifyWebhook(): Promise<never> {
        return Promise.reject(new Error('n/a'));
      }
      parseWebhook(): never {
        throw new Error('n/a');
      }
    }
    expect(() => new ProviderAdapterRegistry([new Thawed()])).toThrow('it is not frozen');
    expect(Object.isFrozen(new SimulatorAdapter(new VirtualTimer()))).toBe(true);
    expect(Object.isFrozen(new SimulatorAdapter(new VirtualTimer()).forBehavior('SUCCESS'))).toBe(
      true,
    );
  });

  it('the guard itself cannot be replaced: the base prototype and class are frozen', () => {
    expect(Object.isFrozen(GuardedProviderAdapter.prototype)).toBe(true);
    expect(() => {
      (GuardedProviderAdapter.prototype as { send: unknown }).send = acceptAll;
    }).toThrow(TypeError);
  });
});

describe('health check — simulator behaviours and the executor probe (Phase 2.3)', () => {
  /** Runs one health check through the executor, driving the virtual clock until it settles. */
  async function probe(
    variant?: SimulatorHealthBehavior,
    adapters?: GuardedProviderAdapter[],
  ): Promise<{ result: { outcome: string; latencyMs: number }; timer: VirtualTimer }> {
    const timer = new VirtualTimer();
    const { executor } = rig(timer, { adapters });
    let settled: { outcome: string; latencyMs: number } | undefined;
    void executor.probe(context(), variant).then((r) => (settled = r));
    await timer.advance(PROVIDER_HEALTH_DEFAULTS.PROBE_TIMEOUT_MS + 1000);
    return { result: settled!, timer };
  }

  it('HEALTHY and UNHEALTHY answer at once and deterministically, run after run', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await probe('HEALTHY')).result).toEqual({ outcome: 'healthy', latencyMs: 0 });
      expect((await probe('UNHEALTHY')).result).toEqual({ outcome: 'unhealthy', latencyMs: 0 });
    }
  });

  it('TIMEOUT never answers: the executor reports timeout at exactly the probe timeout, and leaves no waiter behind', async () => {
    const timer = new VirtualTimer();
    const { executor } = rig(timer);
    let settled: { outcome: string; latencyMs: number } | undefined;
    void executor.probe(context(), 'TIMEOUT').then((r) => (settled = r));
    await timer.advance(PROVIDER_HEALTH_DEFAULTS.PROBE_TIMEOUT_MS - 1);
    expect(settled).toBeUndefined();
    await timer.advance(1);
    expect(settled).toEqual({
      outcome: 'timeout',
      latencyMs: PROVIDER_HEALTH_DEFAULTS.PROBE_TIMEOUT_MS,
    });
    expect(timer.pending).toBe(0);
  });

  it('an unknown behaviour, a thrown error or an answer outside the contract is unhealthy — never healthy', async () => {
    expect((await probe('BOGUS' as never)).result.outcome).toBe('unhealthy');
    const adapter = (health: FakeAdapter['healthCheck']) => [new FakeAdapter({ health })];
    expect(
      (
        await probe(
          undefined,
          adapter(() => Promise.reject(new Error('boom'))),
        )
      ).result.outcome,
    ).toBe('unhealthy');
    expect(
      (
        await probe(
          undefined,
          adapter(async () => ({ healthy: 'yes', latencyMs: 0 }) as never),
        )
      ).result.outcome,
    ).toBe('unhealthy');
    expect(
      (
        await probe(
          undefined,
          adapter(async () => null as never),
        )
      ).result.outcome,
    ).toBe('unhealthy');
  });

  it('a health view never sends: without a permit its send() is refused, and the provider is never reached', async () => {
    const reached = simulated();
    const view = new SimulatorAdapter(new VirtualTimer()).forHealthBehavior('HEALTHY');
    await expect(
      view.send(context(), submission(), { timeoutMs: 10 } as never),
    ).rejects.toBeInstanceOf(CircuitAdmissionRequired);
    expect(reached).not.toHaveBeenCalled();
  });

  it('the probe resolves the adapter from the binding, takes no adapter or timeout, and a behaviour only for the simulator', async () => {
    const health = jest.fn(
      async (_c: ProviderAdapterContext, options?: ProviderHealthCheckOptions) => ({
        healthy: options?.timeoutMs === PROVIDER_HEALTH_DEFAULTS.PROBE_TIMEOUT_MS,
        latencyMs: 0,
      }),
    );
    const { executor } = rig(new VirtualTimer(), { adapters: [new FakeAdapter({ health })] });
    await expect(executor.probe(context())).resolves.toMatchObject({ outcome: 'healthy' });
    expect(health).toHaveBeenCalledTimes(1);
    await expect(executor.probe(context({ adapterKey: 'acme_sms' }))).rejects.toBeInstanceOf(
      ProviderAdapterNotRegistered,
    );
    await expect(executor.probe(context(), 'HEALTHY')).rejects.toBeInstanceOf(
      ProviderAdapterVariantRefused,
    );
    const legacy = executor.probe as unknown as (...args: unknown[]) => Promise<unknown>;
    await expect(legacy.call(executor, new FakeAdapter(), context(), 1)).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(health).toHaveBeenCalledTimes(1);
  });
});

describe('circuit admission is mandatory before any provider call (Gate D.3, PROVIDER_ADAPTER.md §6h)', () => {
  const recording = () => {
    const submit = jest.fn(acceptAll);
    return { adapters: [new FakeAdapter({ submit })], submit };
  };

  it('a genuine admission is redeemed once, and the adapter is called with the context and timeout of the admission', async () => {
    const { adapters, submit } = recording();
    const { executor, admit } = rig(new VirtualTimer(), { adapters, submissionTimeoutMs: 1234 });
    const settled = await executor.execute(
      admit({ capabilities: { region: { name: 'in' } }, channel: 'sms' }),
      submission(),
    );
    expect(settled.result.outcome).toBe('accepted');
    expect(submit).toHaveBeenCalledTimes(1);
    const [ctx, , options] = submit.mock.calls[0]!;
    expect(ctx).toEqual({
      providerId: PROVIDER,
      adapterKey: 'simulator',
      channel: 'sms',
      capabilities: { region: { name: 'in' } },
    });
    // Deep-frozen: an adapter cannot change what the next reader of the admission sees.
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen((ctx.capabilities as { region: object }).region)).toBe(true);
    expect(options.timeoutMs).toBe(1234);
    expect(options).not.toHaveProperty('permit');
  });

  it('no admission, a routing-eligibility verdict, or a forged copy of an admission: refused, the adapter never called', async () => {
    const { adapters, submit } = recording();
    const { executor, admit } = rig(new VirtualTimer(), { adapters });
    const genuine = admit();
    for (const fake of [
      undefined,
      null,
      {},
      { verdict: 'eligible' },
      { verdict: 'probe_only', probeSlotsFree: 1 },
      { ...genuine },
      JSON.parse(JSON.stringify(genuine)),
      structuredClone(genuine),
      Object.freeze({ providerId: PROVIDER, generation: 0, probeId: null }),
      Object.freeze(Object.create(CircuitAdmission.prototype) as object),
      Object.freeze(Object.create(genuine) as object),
    ]) {
      await expect(
        executor.execute(fake as unknown as CircuitAdmission, submission()),
      ).rejects.toThrow('not an admission issued by the circuit');
    }
    expect(submit).not.toHaveBeenCalled();
    // The genuine one was never consumed by any of that.
    await executor.execute(genuine, submission());
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('an admission is single-use, and issued by this ledger only', async () => {
    const { adapters, submit } = recording();
    const { executor, admit } = rig(new VirtualTimer(), { adapters });
    const other = rig(new VirtualTimer());
    const once = admit();
    await executor.execute(once, submission());
    await expect(executor.execute(once, submission())).rejects.toThrow('admission already used');
    // Issued by another ledger (another process, in effect): not redeemable here.
    await expect(executor.execute(other.admit(), submission())).rejects.toThrow(
      'admission was issued by another ledger',
    );
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('an admission must be redeemed immediately: at exactly MAX_AGE_MS it is accepted, one millisecond later it is refused and void', async () => {
    const timer = new VirtualTimer();
    const { adapters, submit } = recording();
    const { executor, admit } = rig(timer, { adapters });
    const fresh = admit();
    const stale = admit();
    await timer.advance(CircuitAdmissions.MAX_AGE_MS);
    await executor.execute(fresh, submission());
    await timer.advance(1);
    await expect(executor.execute(stale, submission())).rejects.toThrow('admission expired');
    await expect(executor.execute(stale, submission())).rejects.toThrow('admission already used');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('the executor takes no adapter, context or timeout: extra arguments are refused before the admission is touched', async () => {
    const { adapters, submit } = recording();
    const { executor, admit } = rig(new VirtualTimer(), { adapters });
    const rogue = new FakeAdapter();
    const genuine = admit();
    const legacy = executor.execute as unknown as (...args: unknown[]) => Promise<unknown>;
    for (const extra of [
      [rogue, context(), submission(), 1],
      [submission(), undefined, 1],
      [submission(), undefined, context({ providerId: 'other' })],
    ]) {
      await expect(legacy.call(executor, genuine, ...extra)).rejects.toBeInstanceOf(TypeError);
    }
    expect(submit).not.toHaveBeenCalled();
    await executor.execute(genuine, submission());
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("the submission timeout is the admission's, not a constant and not the caller's", async () => {
    const timer = new VirtualTimer();
    const { executor, admit } = rig(timer, { submissionTimeoutMs: 1000 });
    let settled: ProviderSubmissionResult | undefined;
    let failed: unknown;
    void executor.execute(admit(), submission(), 'TIMEOUT').then(
      (s) => (settled = s.result),
      (error: unknown) => (failed = error),
    );
    await timer.advance(999);
    expect(settled).toBeUndefined();
    await timer.advance(1);
    expect(failed).toBeUndefined();
    expect(settled).toMatchObject({ outcome: 'rejected', latencyMs: 1000 });
    expect(timer.pending).toBe(0);
  });

  it('a behaviour is refused for an adapter that is not the simulator: nothing is sent, and the admission is spent', async () => {
    const { adapters, submit } = recording();
    const { executor, admit } = rig(new VirtualTimer(), { adapters });
    const admission = admit();
    await expect(executor.execute(admission, submission(), 'SUCCESS')).rejects.toBeInstanceOf(
      ProviderAdapterVariantRefused,
    );
    await expect(executor.execute(admission, submission())).rejects.toThrow(
      'admission already used',
    );
    expect(submit).not.toHaveBeenCalled();
    expect(executor.isSimulator('simulator')).toBe(false);
    expect(rig().executor.isSimulator('simulator')).toBe(true);
    expect(() => executor.isSimulator('acme_sms')).toThrow(ProviderAdapterNotRegistered);
  });

  it('an admission for an unregistered adapter key fails closed, and is spent', async () => {
    const reached = simulated();
    const { executor, admit } = rig();
    const admission = admit({ adapterKey: 'acme_sms' });
    await expect(executor.execute(admission, submission(), 'SUCCESS')).rejects.toBeInstanceOf(
      ProviderAdapterNotRegistered,
    );
    await expect(executor.execute(admission, submission(), 'SUCCESS')).rejects.toThrow(
      'admission already used',
    );
    expect(reached).not.toHaveBeenCalled();
  });

  it('a simulator view that is not guarded is refused before the call', async () => {
    class Leaky extends SimulatorAdapter {
      override forBehavior(): SimulatorAdapter {
        return Object.create(SimulatorAdapter.prototype) as SimulatorAdapter;
      }
    }
    const timer = new VirtualTimer();
    const reached = simulated();
    const { executor, admit } = rig(timer, { adapters: [new Leaky(timer)] });
    await expect(executor.execute(admit(), submission(), 'SUCCESS')).rejects.toBeInstanceOf(
      ProviderAdapterRefused,
    );
    expect(reached).not.toHaveBeenCalled();
  });

  it('a health-check probe is a diagnostic, not a submission, and needs no admission', async () => {
    const { executor } = rig(new VirtualTimer(), { adapters: recording().adapters });
    await expect(executor.probe(context())).resolves.toMatchObject({ outcome: 'healthy' });
  });

  it('the executor exposes no adapter: its public surface is execute, probe, the registered keys and webhook verify/parse', () => {
    const { executor } = rig();
    expect(Object.getOwnPropertyNames(ProviderSubmissionExecutor.prototype).sort()).toEqual([
      'adapterKeys',
      'constructor',
      'execute',
      'isSimulator',
      // Phase 5.0 PR-C: delegate to the registered adapter; return a verdict or a parse,
      // never the adapter (circuit-admission.architecture.spec: ingress pipeline only).
      'parseWebhook',
      'probe',
      'verifyWebhook',
    ]);
    expect(Object.keys(executor)).toEqual([]);
    expect(executor.adapterKeys()).toEqual([...PROVIDER_ADAPTER_KEYS]);
  });
});

describe('a raw adapter send() is refused without a redeemed permit (ADR-015 R-13)', () => {
  it('no permit, a forged permit, an admission in place of a permit: refused, the provider never reached', async () => {
    const reached = simulated();
    const timer = new VirtualTimer();
    const { admit } = rig(timer);
    const adapter = new SimulatorAdapter(timer).forBehavior('SUCCESS');
    for (const permit of [
      undefined,
      null,
      {},
      admit(),
      JSON.parse(JSON.stringify({ permit: true })),
      Object.freeze(Object.create(null) as object),
    ]) {
      await expect(
        adapter.send(context(), submission(), {
          timeoutMs: 10,
          permit: permit as unknown as SubmissionPermit,
        }),
      ).rejects.toThrow('no submission permit');
    }
    await expect(adapter.send(context(), submission(), undefined as never)).rejects.toThrow(
      CircuitAdmissionRequired,
    );
    expect(reached).not.toHaveBeenCalled();
  });
});
