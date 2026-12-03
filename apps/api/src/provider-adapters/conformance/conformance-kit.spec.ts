/**
 * Provider conformance kit (design pack §3, C-1 to C-11; channel plan "Provider conformance
 * kit"). TEST CODE ONLY. The kit lives in `*.spec.ts` files on purpose: it drives the guarded
 * submission path (circuit admission, executor, `send`), which only test code may do, and the
 * repository's architecture scanners exempt exactly `*.spec.ts` (scope creep, credential
 * absence, circuit admission). Nothing here is application code, and the isolation tests at
 * the end of this file prove that no application file imports anything from `conformance/`.
 *
 * Use: `runConformance(name, makeFake, profile)` from a `<adapter>.conformance.spec.ts` that
 * supplies a `ConformanceFakeProvider` for its adapter. Each case drives the adapter through
 * the production path: a real `CircuitAdmissions` ledger issues the admission, the real
 * `ProviderSubmissionExecutor` redeems it, mints the permit and enforces the timeout, and the
 * adapter's guarded `send()` checks the permit. Time is virtual (`ConformanceVirtualTimer`).
 *
 * Exit criterion: the full kit is green for every adapter, and a mutation run proves the
 * failure-mapping (C-3) and webhook-rejection (C-9) cases can fail.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { Logger } from '@nestjs/common';
import {
  CHANNEL_CODES,
  NORMALIZED_DELIVERY_EVENT_KINDS,
  PROVIDER_ADAPTER_KEYS,
  PROVIDER_FAILURE_CATEGORIES,
  PROVIDER_FAILURE_ORIGINS,
  PROVIDER_SUBMISSION_DEFAULTS,
  RETRYABLE_FAILURE_CATEGORIES,
  WEBHOOK_REPLAY_WINDOW_SECONDS,
  type ChannelCode,
  type NormalizedDeliveryEventKind,
  type ProviderAdapterCapabilities,
  type ProviderAdapterContext,
  type ProviderFailureCategory,
  type ProviderHealthProbe,
  type ProviderSubmission,
  type ProviderSubmissionResult,
  type RawWebhookRequest,
  type SmsDltMetadata,
  type SubmissionPermit,
} from '@acc/contracts';

import { mapMessageForSubmission } from '../../messages/dispatch/submission-mapping';
import {
  CircuitAdmissions,
  GuardedProviderAdapter,
  assertGuardedAdapter,
} from '../circuit-admission';
import { ProviderSubmissionExecutor } from '../submission-executor';
import type { SubmissionTimer } from '../submission-timer';

// ---------------------------------------------------------------------------------------------
// The FakeProvider side
// ---------------------------------------------------------------------------------------------

/** How the provider answers every submission an adapter instance makes. */
export type ConformanceSubmissionScript =
  | { readonly kind: 'accept' }
  /** Accepted after `ms` (inside the submission timeout). */
  | { readonly kind: 'delay'; readonly ms: number }
  /** Refused with the vendor answer the provider uses for `category`. */
  | { readonly kind: 'reject'; readonly category: ProviderFailureCategory }
  /** Never answers: the executor's timeout decides. */
  | { readonly kind: 'timeout' };

export type ConformanceHealthScript = 'healthy' | 'unhealthy' | 'timeout';

/**
 * How a receipt request is signed: `valid`; `invalid` (wrong signature); `stale`
 * (correct signature, timestamp outside the replay window); `missing` (no signature);
 * `tampered` (signed, then the body changed after signing).
 */
export type ConformanceSignature = 'valid' | 'invalid' | 'stale' | 'missing' | 'tampered';

/** One delivery receipt in provider terms (the fake renders it in its wire format). */
export interface ConformanceReceipt {
  readonly status: string;
  readonly clientReference?: string;
  readonly providerMessageId?: string;
  readonly eventId?: string;
  readonly errorCode?: string;
}

export interface ConformanceFakeProvider {
  /** The adapter key the fake's adapters register under. */
  readonly adapterKey: string;
  /** Every failure category this provider can be scripted to answer with (C-3). */
  readonly rejections: readonly ProviderFailureCategory[];
  /**
   * The provider's delivery-status vocabulary by normalised kind (C-10). Each word must
   * normalise to its kind; `informational` holds words that are neither outcome.
   */
  readonly statusVocabulary: Readonly<Record<NormalizedDeliveryEventKind, readonly string[]>>;
  /** Secret material the fake provider is configured with; it must never surface (C-8). */
  readonly secrets: readonly string[];

  /** Clears the provider-side observations (calls, references). Called before each case. */
  reset(): void;
  /** An adapter instance whose provider answers every submission per `script`. */
  adapterFor(timer: SubmissionTimer, script: ConformanceSubmissionScript): GuardedProviderAdapter;
  /** An adapter instance whose provider answers health checks per `script`. */
  adapterForHealth(timer: SubmissionTimer, script: ConformanceHealthScript): GuardedProviderAdapter;
  /** How many submissions reached the provider since `reset()`. */
  providerCalls(): number;
  /** The client reference (provider idempotency key) the provider received, per call (C-4). */
  clientReferences(): readonly string[];
  /** A receipt request in the provider's wire format, signed per `signature` at `nowMs`. */
  receiptRequest(
    receipts: readonly ConformanceReceipt[],
    signature: ConformanceSignature,
    nowMs: number,
  ): RawWebhookRequest;
}

/** What the kit needs to know about the provider's channel. */
export interface ConformanceProfile {
  readonly channel: ChannelCode;
  /** C-11 applies: the single-part SMS restriction (`SMS_MAX_SEGMENTS=1`) is on. */
  readonly singlePartSms: boolean;
}

// ---------------------------------------------------------------------------------------------
// Virtual clock
// ---------------------------------------------------------------------------------------------

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

export class ConformanceVirtualTimer implements SubmissionTimer {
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

  /** Sleepers still waiting: a settled submission must leave none behind. */
  get pending(): number {
    return this.sleepers.length;
  }
}

// ---------------------------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------------------------

const PROVIDER_ID = '01900000-0000-7000-8000-00000000c0f1';
/** A recipient that must never surface in a result, error or log line (C-8). */
const RECIPIENT = '+919800000123';
const DLT: SmsDltMetadata = {
  entityId: '1201159123456789012',
  templateId: '1207161234567890123',
  headerId: 'ALENDE',
};
const TIMEOUT_MS = PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS;
/** The context keys an adapter may receive: identity and configuration references only. */
const CONTEXT_KEYS = ['adapterKey', 'capabilities', 'channel', 'providerId'];

let seq = 0;
/** A fresh attempt id (UUID v7 shape), unique per submission. */
const attemptId = () =>
  `01900000-0000-7000-8000-${(0xc0000000000 + ++seq).toString(16).padStart(12, '0')}`;

/** Companion stub satisfying `PROVIDER_ADAPTER_KEYS` when a single adapter runs conformance. */
class ConformanceCompanionAdapter extends GuardedProviderAdapter {
  constructor(readonly adapterKey: string) {
    super();
    Object.freeze(this);
  }
  capabilities(): ProviderAdapterCapabilities {
    return { channels: ['sms'] };
  }
  healthCheck(): Promise<ProviderHealthProbe> {
    return Promise.resolve({ healthy: false, latencyMs: 0 });
  }
  protected submit(): Promise<ProviderSubmissionResult> {
    return Promise.reject(new Error('companion stub not under test'));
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

/** The production path for one adapter instance: ledger → issuer → executor (sole redeemer). */
function rig(
  timer: ConformanceVirtualTimer,
  adapter: GuardedProviderAdapter,
  profile: ConformanceProfile,
) {
  const ledger = new CircuitAdmissions(timer, { submissionTimeoutMs: TIMEOUT_MS });
  const issuer = ledger.claimIssuer();
  const companions = PROVIDER_ADAPTER_KEYS.filter((k) => k !== adapter.adapterKey).map(
    (k) => new ConformanceCompanionAdapter(k),
  );
  const executor = new ProviderSubmissionExecutor(
    timer,
    ledger,
    [adapter, ...companions],
    undefined,
    { permittedRealRecipients: [RECIPIENT] },
  );
  const admit = () =>
    issuer.issue({
      providerId: PROVIDER_ID,
      adapterKey: adapter.adapterKey,
      channel: profile.channel,
      capabilities: {},
      ticket: { generation: 0, probeId: null },
      circuitPolicyVersion: 1,
    });
  return { executor, admit };
}

function submissionFor(
  profile: ConformanceProfile,
  overrides: Partial<ProviderSubmission> = {},
): ProviderSubmission {
  const id = attemptId();
  return {
    submissionId: id,
    correlationId: `${id.slice(0, -4)}cccc`,
    channel: profile.channel,
    recipient: RECIPIENT,
    content: { text: 'Conformance kit synthetic text' },
    ...(profile.channel === 'sms'
      ? { sms: { dlt: DLT, encoding: 'GSM-7' as const, segments: 1 } }
      : {}),
    ...overrides,
  };
}

/** Runs one submission through the executor, driving the virtual clock until it settles. */
async function runOne(
  fake: ConformanceFakeProvider,
  profile: ConformanceProfile,
  script: ConformanceSubmissionScript,
  submission: ProviderSubmission = submissionFor(profile),
): Promise<{ result: ProviderSubmissionResult; timer: ConformanceVirtualTimer }> {
  const timer = new ConformanceVirtualTimer();
  const adapter = fake.adapterFor(timer, script);
  const { executor, admit } = rig(timer, adapter, profile);
  let settled: ProviderSubmissionResult | undefined;
  let failed: unknown;
  void executor.execute(admit(), submission).then(
    (s) => (settled = s.result),
    (error: unknown) => (failed = error),
  );
  await timer.advance(TIMEOUT_MS + 1_000);
  if (failed !== undefined) throw failed;
  if (settled === undefined) throw new Error('conformance: the submission never settled');
  return { result: settled, timer };
}

const context = (
  fake: ConformanceFakeProvider,
  profile: ConformanceProfile,
): ProviderAdapterContext => ({
  providerId: PROVIDER_ID,
  adapterKey: fake.adapterKey,
  channel: profile.channel,
  capabilities: {},
});

/** Every log line and console write made while `fn` runs, as text. */
async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(
      args
        .map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a)))
        .join(' '),
    );
  };
  const spies = [
    ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) =>
      jest.spyOn(Logger.prototype, m).mockImplementation(record),
    ),
    ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) =>
      jest.spyOn(Logger, m).mockImplementation(record),
    ),
    ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(record),
    ),
  ];
  try {
    await fn();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join('\n');
}

export function runConformance(
  name: string,
  makeFake: () => ConformanceFakeProvider,
  profile: ConformanceProfile,
): void {
  describe(`provider conformance kit: ${name}`, () => {
    let fake: ConformanceFakeProvider;

    beforeEach(() => {
      fake = makeFake();
      fake.reset();
    });
    afterEach(() => jest.restoreAllMocks());

    it('C-1 capabilities are declared, valid for the channel and stable', () => {
      const a = fake.adapterFor(new ConformanceVirtualTimer(), { kind: 'accept' });
      const b = fake.adapterFor(new ConformanceVirtualTimer(), { kind: 'accept' });
      const first = a.capabilities();
      expect(first.channels.length).toBeGreaterThan(0);
      expect(new Set(first.channels).size).toBe(first.channels.length);
      for (const channel of first.channels) expect(CHANNEL_CODES).toContain(channel);
      expect(first.channels).toContain(profile.channel);
      // Stable: the same answer on every call and from every instance.
      expect(a.capabilities()).toEqual(first);
      expect(b.capabilities()).toEqual(first);
      expect(a.adapterKey).toBe(fake.adapterKey);
    });

    it('C-2 a successful send returns accepted with a provider message id, echoing the attempt', async () => {
      const sub = submissionFor(profile);
      const { result } = await runOne(fake, profile, { kind: 'accept' }, sub);
      expect(result.outcome).toBe('accepted');
      if (result.outcome !== 'accepted') return;
      expect(typeof result.providerMessageId).toBe('string');
      expect(result.providerMessageId.length).toBeGreaterThan(0);
      expect([result.submissionId, result.correlationId]).toEqual([
        sub.submissionId,
        sub.correlationId,
      ]);
      expect(Number.isFinite(result.latencyMs) && result.latencyMs >= 0).toBe(true);
      expect(fake.providerCalls()).toBe(1);

      // A second attempt gets its own provider message id.
      const other = await runOne(fake, profile, { kind: 'accept' });
      expect(other.result.outcome).toBe('accepted');
      if (other.result.outcome === 'accepted') {
        expect(other.result.providerMessageId).not.toBe(result.providerMessageId);
      }
    });

    it('C-2 a slow answer inside the submission timeout is still accepted', async () => {
      const { result } = await runOne(fake, profile, { kind: 'delay', ms: TIMEOUT_MS / 10 });
      expect(result.outcome).toBe('accepted');
    });

    it('C-3 every provider refusal maps to the failure taxonomy, with retryability fixed per category', async () => {
      expect(fake.rejections.length).toBeGreaterThan(0);
      for (const category of fake.rejections) {
        expect(PROVIDER_FAILURE_CATEGORIES).toContain(category);
        fake.reset();
        const { result } = await runOne(fake, profile, { kind: 'reject', category });
        expect({ category, outcome: result.outcome }).toEqual({ category, outcome: 'rejected' });
        if (result.outcome !== 'rejected') continue;
        expect({ category, mapped: result.failure.category }).toEqual({
          category,
          mapped: category,
        });
        expect({ category, retryable: result.failure.retryable }).toEqual({
          category,
          retryable: RETRYABLE_FAILURE_CATEGORIES.includes(category),
        });
        // A provider answer reached the provider.
        expect({ category, origin: result.failure.origin }).toEqual({
          category,
          origin: 'provider',
        });
        expect(PROVIDER_FAILURE_ORIGINS).toContain(result.failure.origin);
        expect(
          result.failure.providerCode === null || typeof result.failure.providerCode === 'string',
        ).toBe(true);
        expect(typeof result.failure.message).toBe('string');
        expect(fake.providerCalls()).toBe(1);
      }
    });

    it('C-4 the attempt id is the client reference the provider receives (provider idempotency)', async () => {
      const first = submissionFor(profile);
      const second = submissionFor(profile);
      await runOne(fake, profile, { kind: 'accept' }, first);
      await runOne(fake, profile, { kind: 'accept' }, second);
      expect(fake.clientReferences()).toEqual([first.submissionId, second.submissionId]);
      expect(first.submissionId).not.toBe(second.submissionId);
    });

    it('C-5 no answer within the timeout is TIMEOUT decided locally (outcome unknown), never resent, nothing left running', async () => {
      const { result, timer } = await runOne(fake, profile, { kind: 'timeout' });
      expect(result.outcome).toBe('rejected');
      if (result.outcome !== 'rejected') return;
      expect(result.failure.category).toBe('TIMEOUT');
      expect(result.failure.origin).toBe('local');
      expect(result.failure.retryable).toBe(true);
      // Exactly one submission reached the provider: the executor does not resend.
      expect(fake.providerCalls()).toBe(1);
      expect(timer.pending).toBe(0);
    });

    it('C-6 health check: healthy, unhealthy and an unanswered probe (timeout), with nothing left running', async () => {
      const outcomes: Record<string, string> = {};
      for (const script of ['healthy', 'unhealthy', 'timeout'] as const) {
        const timer = new ConformanceVirtualTimer();
        const adapter = fake.adapterForHealth(timer, script);
        const { executor } = rig(timer, adapter, profile);
        let probe: { outcome: string; latencyMs: number } | undefined;
        void executor.probe(context(fake, profile)).then((p) => (probe = p));
        await timer.advance(60_000);
        expect(probe).toBeDefined();
        outcomes[script] = probe!.outcome;
        expect(Number.isFinite(probe!.latencyMs) && probe!.latencyMs >= 0).toBe(true);
        expect(timer.pending).toBe(0);
      }
      expect(outcomes).toEqual({ healthy: 'healthy', unhealthy: 'unhealthy', timeout: 'timeout' });
    });

    it('C-7 the structural permit check cannot be bypassed: no permit, a forged permit or a spent admission never reaches the provider', async () => {
      const timer = new ConformanceVirtualTimer();
      const adapter = fake.adapterFor(timer, { kind: 'accept' });
      expect(() => assertGuardedAdapter(adapter)).not.toThrow();
      expect(adapter).toBeInstanceOf(GuardedProviderAdapter);
      // `send` is the guarded base's, not an override.
      expect(adapter.send).toBe(GuardedProviderAdapter.prototype.send);

      const sub = submissionFor(profile);
      const ctx = context(fake, profile);
      await expect(
        adapter.send(ctx, sub, { timeoutMs: TIMEOUT_MS } as unknown as {
          timeoutMs: number;
          permit: SubmissionPermit;
        }),
      ).rejects.toThrow();
      await expect(
        adapter.send(ctx, sub, { timeoutMs: TIMEOUT_MS, permit: {} as SubmissionPermit }),
      ).rejects.toThrow();
      expect(fake.providerCalls()).toBe(0);

      // The guard is locked: the base method and prototype are frozen, and the adapter
      // instance is frozen, so `send` can be neither replaced nor shadowed.
      expect(Object.isFrozen(GuardedProviderAdapter.prototype)).toBe(true);
      expect(Object.isFrozen(adapter)).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(adapter), 'send')).toBe(
        false,
      );

      // A genuine admission is spent by its one execution: executing it again is refused
      // before anything reaches the provider.
      const { executor, admit } = rig(timer, adapter, profile);
      const admission = admit();
      const settled = executor.execute(admission, sub);
      await timer.advance(TIMEOUT_MS + 1_000);
      expect((await settled).result.outcome).toBe('accepted');
      expect(fake.providerCalls()).toBe(1);
      await expect(executor.execute(admission, submissionFor(profile))).rejects.toThrow();
      expect(fake.providerCalls()).toBe(1);
    });

    it('C-8 the adapter receives no credential in its context, and no secret or recipient reaches a result, error or log line', async () => {
      // The context the adapter's own `submit` receives (the guarded base hands it the
      // context fixed at admission, whatever the caller passed).
      const contexts: ProviderAdapterContext[] = [];
      const sample = fake.adapterFor(new ConformanceVirtualTimer(), { kind: 'accept' });
      const proto = Object.getPrototypeOf(sample) as {
        submit: (c: ProviderAdapterContext, ...rest: unknown[]) => Promise<unknown>;
      };
      const submit = proto.submit;
      jest.spyOn(proto, 'submit').mockImplementation(function (this: unknown, c, ...rest) {
        contexts.push(c);
        return submit.call(this, c, ...rest);
      });
      const outputs: unknown[] = [];
      const logs = await captureLogs(async () => {
        for (const script of [
          { kind: 'accept' } as const,
          { kind: 'timeout' } as const,
          ...fake.rejections.map((category) => ({ kind: 'reject', category }) as const),
        ]) {
          outputs.push((await runOne(fake, profile, script)).result);
        }
        const adapter = fake.adapterFor(new ConformanceVirtualTimer(), { kind: 'accept' });
        for (const signature of ['invalid', 'stale', 'missing', 'tampered'] as const) {
          const request = fake.receiptRequest(
            [{ status: fake.statusVocabulary.delivered[0]!, clientReference: attemptId() }],
            signature,
            Date.UTC(2026, 11, 1, 12),
          );
          outputs.push(await adapter.verifyWebhook(context(fake, profile), request));
        }
        try {
          await adapter.send(context(fake, profile), submissionFor(profile), {
            timeoutMs: TIMEOUT_MS,
            permit: {} as SubmissionPermit,
          });
        } catch (error) {
          outputs.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
        }
      });
      expect(contexts.length).toBeGreaterThan(0);
      for (const c of contexts) expect(Object.keys(c).sort()).toEqual(CONTEXT_KEYS);
      const surfaced = `${JSON.stringify(outputs)}\n${JSON.stringify(contexts)}\n${logs}`;
      expect(fake.secrets.length).toBeGreaterThan(0);
      for (const secret of fake.secrets) expect(surfaced).not.toContain(secret);
      expect(surfaced).not.toContain(RECIPIENT);
    });

    it('C-9 verifyWebhook accepts a valid signature and rejects an invalid, missing, tampered or stale (replayed after the window) one', async () => {
      const adapter = fake.adapterFor(new ConformanceVirtualTimer(), { kind: 'accept' });
      const ctx = context(fake, profile);
      const signedAt = Date.UTC(2026, 11, 1, 12);
      const receipts = [
        { status: fake.statusVocabulary.delivered[0]!, clientReference: attemptId() },
      ];
      const verify = (request: RawWebhookRequest) => adapter.verifyWebhook(ctx, request);

      await expect(verify(fake.receiptRequest(receipts, 'valid', signedAt))).resolves.toMatchObject(
        {
          verified: true,
        },
      );
      for (const signature of ['invalid', 'missing', 'tampered', 'stale'] as const) {
        const outcome = await verify(fake.receiptRequest(receipts, signature, signedAt));
        expect({ signature, verified: outcome.verified }).toEqual({ signature, verified: false });
      }
      // The exact bytes of a valid request, replayed after the replay window, are refused.
      const captured = fake.receiptRequest(receipts, 'valid', signedAt);
      const replayed: RawWebhookRequest = {
        ...captured,
        receivedAt: new Date(signedAt + (WEBHOOK_REPLAY_WINDOW_SECONDS + 1) * 1_000),
      };
      await expect(verify(replayed)).resolves.toMatchObject({ verified: false });
      // Inside the window a replay verifies: duplicates are removed downstream by event id or
      // canonical bytes (webhook ingress), which C-10 makes possible by returning both.
    });

    it('C-10 parseWebhook maps the provider status vocabulary to the delivery axis, unknown words to informational, and refuses a malformed envelope', async () => {
      const adapter = fake.adapterFor(new ConformanceVirtualTimer(), { kind: 'accept' });
      const ctx = context(fake, profile);
      const receivedAt = new Date(Date.UTC(2026, 11, 1, 12));
      for (const kind of NORMALIZED_DELIVERY_EVENT_KINDS) {
        for (const status of fake.statusVocabulary[kind]) {
          const reference = attemptId();
          const request = fake.receiptRequest(
            [{ status, clientReference: reference, eventId: `evt-${reference}` }],
            'valid',
            receivedAt.getTime(),
          );
          const verification = await adapter.verifyWebhook(ctx, request);
          expect(verification.verified).toBe(true);
          const parsed = adapter.parseWebhook(ctx, { rawBody: request.rawBody, receivedAt });
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) continue;
          expect(parsed.elements).toHaveLength(1);
          const element = parsed.elements[0]!;
          expect({ status, ok: element.ok }).toEqual({ status, ok: true });
          if (!element.ok) continue;
          expect({ status, kind: element.event.kind }).toEqual({ status, kind });
          expect(element.event.clientReference).toBe(reference);
          expect(element.canonicalBytes.length).toBeGreaterThan(0);
          // A normalised event carries no recipient and no content.
          for (const key of Object.keys(element.event)) {
            expect([
              'providerEventId',
              'providerMessageId',
              'clientReference',
              'kind',
              'occurredAt',
              'providerStatus',
              'providerErrorCode',
            ]).toContain(key);
          }
        }
      }
      // A word the provider never documented is informational, never an outcome.
      const unknown = fake.receiptRequest(
        [{ status: 'CONFORMANCE_UNDOCUMENTED_STATUS', clientReference: attemptId() }],
        'valid',
        receivedAt.getTime(),
      );
      const parsedUnknown = adapter.parseWebhook(ctx, { rawBody: unknown.rawBody, receivedAt });
      expect(
        parsedUnknown.ok && parsedUnknown.elements[0]?.ok
          ? parsedUnknown.elements[0].event.kind
          : 'not-parsed',
      ).toBe('informational');
      // An element without any reference is malformed, not guessed.
      const unreferenced = fake.receiptRequest(
        [{ status: fake.statusVocabulary.delivered[0]! }],
        'valid',
        receivedAt.getTime(),
      );
      const parsedUnreferenced = adapter.parseWebhook(ctx, {
        rawBody: unreferenced.rawBody,
        receivedAt,
      });
      expect(parsedUnreferenced.ok && !parsedUnreferenced.elements[0]?.ok).toBe(true);
      // A body that is not the provider's envelope is a request-level refusal.
      const notJson = adapter.parseWebhook(ctx, {
        rawBody: new TextEncoder().encode('not json'),
        receivedAt,
      });
      expect(notJson.ok).toBe(false);
    });

    if (profile.channel === 'sms' && profile.singlePartSms) {
      it('C-11 with the single-part restriction on, a multipart SMS never reaches the provider, and the adapter never accepts one', async () => {
        // Dispatch boundary (SMS_MAX_SEGMENTS=1): mapping refuses before any submission exists.
        for (const text of ['a'.repeat(161), 'я'.repeat(71), `${'a'.repeat(154)}€€€€`]) {
          const mapping = mapMessageForSubmission('sms', { text, dlt: DLT }, 1);
          expect({ text: text.length, ok: mapping.ok }).toEqual({ text: text.length, ok: false });
          if (!mapping.ok) expect(mapping.reason).toMatch(/^SMS_MULTIPART_NOT_ALLOWED: /);
        }
        expect(fake.providerCalls()).toBe(0);

        // Control: a single-part SMS maps to one segment and the provider accepts it.
        const single = mapMessageForSubmission('sms', { text: 'a'.repeat(160), dlt: DLT }, 1);
        expect(single.ok).toBe(true);
        if (!single.ok) return;
        expect(single.sms?.segments).toBe(1);
        const accepted = await runOne(
          fake,
          profile,
          { kind: 'accept' },
          submissionFor(profile, {
            content: single.content,
            ...(single.sms ? { sms: single.sms } : {}),
          }),
        );
        expect(accepted.result.outcome).toBe('accepted');

        // Adapter boundary: a submission declaring more segments than its ceiling is never
        // accepted, even when the provider would accept anything.
        fake.reset();
        const multipart = await runOne(
          fake,
          profile,
          { kind: 'accept' },
          submissionFor(profile, {
            content: { text: 'a'.repeat(161) },
            sms: { dlt: DLT, encoding: 'GSM-7', segments: 2, maxSegments: 1 },
          }),
        );
        expect(multipart.result.outcome).not.toBe('accepted');
      });
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Isolation: test code only (runs when this file itself is the test file)
// ---------------------------------------------------------------------------------------------

const SRC = join(__dirname, '..', '..');
const KIT = __dirname;

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? tsFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

if (expect.getState().testPath === __filename) {
  describe('conformance kit isolation (test code only)', () => {
    it('every file of the kit is a spec file, so it is never application source', () => {
      const kit = tsFiles(KIT).map((f) => relative(KIT, f));
      expect(kit).toContain('conformance-kit.spec.ts');
      expect(kit.filter((f) => !f.endsWith('.spec.ts'))).toEqual([]);
    });

    it('no application file imports from provider-adapters/conformance', () => {
      const offenders = tsFiles(SRC)
        .filter((f) => !f.startsWith(KIT + sep) && !f.endsWith('.spec.ts'))
        .filter((f) =>
          /from\s+['"][^'"]*\/conformance(\/[^'"]*)?['"]|require\(['"][^'"]*\/conformance/.test(
            readFileSync(f, 'utf8'),
          ),
        )
        .map((f) => relative(SRC, f));
      expect(offenders).toEqual([]);
    });
  });
}
