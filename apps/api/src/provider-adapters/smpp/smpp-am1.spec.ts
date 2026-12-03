import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  calculateSmsSegments,
  PROVIDER_SUBMISSION_DEFAULTS,
  type ProviderAdapterContext,
  type ProviderSubmission,
  type ProviderSubmissionResult,
} from '@acc/contracts';

import { FakeSmsc } from './test/fake-smsc';
import { EnvSecretsAdapter } from '../../secrets/env-secrets.adapter';
import { ProviderCredentialCache } from '../../secrets/provider-credential';
import { sealProviderCredential } from '../../secrets/provider-credential-seal';
import { SmppReceiptDiagnosticStore } from './receipt-diagnostics';
import type { SecretsPort } from '../../secrets/secrets.port';
import { CircuitAdmissions, CircuitAdmissionRequired } from '../circuit-admission';
import { signHttpReceipt } from '../http-receipt/http-receipt';
import { validateHttpReceiptProfile, type HttpReceiptProfile } from '../http-receipt/profile';
import { RealSubmissionTimer } from '../submission-timer';
import { validateSmppProfile, type SmppProfile } from './profile';
import {
  SMPP_MIN_SUBMIT_RESPONSE_MS,
  type SmppReceiptRecord,
  type SmppSessionEvent,
} from './session';
import {
  assertSmppTimeoutRelationship,
  SMPP_EXECUTOR_MARGIN_MS,
  SmppAdapter,
  type SmppProviderConfig,
} from './smpp.adapter';

/**
 * AM-1 — the first end-to-end demonstration of the generic SMPP engine, against the
 * in-repository fake SMSC on loopback (owner authorisation 27-Nov-2026, item 6). Every
 * submission goes through the guarded `send()` with a genuine admission permit.
 *
 * Synthetic data only: the bind secret and receipt key are generated at run time, recipients
 * are reserved test numbers, and nothing leaves 127.0.0.1. This demonstrates the engine
 * against ACC's own fake; it says nothing about compatibility with any real SMSC.
 *
 * Timing: the profiles below shorten the keepalive, response and backoff settings below the
 * validator's production minimums (by spreading a validated profile), so the demonstration
 * runs in seconds. Everything else is the validated profile.
 */
jest.setTimeout(20_000);

const PROVIDER = '01900000-0000-7000-8000-0000000000a1';
const PROVIDER_SAR = '01900000-0000-7000-8000-0000000000a2';
const PROVIDER_PAYLOAD = '01900000-0000-7000-8000-0000000000a3';
const PROVIDER_NO_RECEIPTS = '01900000-0000-7000-8000-0000000000a4';
const BIND_REF = 'env:SMPP_AM1_BIND_REF';
// R-1: the bind credential is stored sealed; the key-encryption key is generated per run.
const KEK = randomBytes(32);
const KEK_REF = 'env:SMPP_AM1_KEK_REF';
/** A secrets port holding `value` sealed under `ref`, and the key-encryption key. */
function sealedResolve(ref: string, value: string, onResolve?: (reference: string) => void) {
  const envelope = sealProviderCredential(KEK, ref, value);
  return async (reference: string): Promise<string> => {
    if (reference === KEK_REF) return KEK.toString('base64');
    onResolve?.(reference);
    if (reference !== ref) throw new Error('unknown reference');
    return envelope;
  };
}
const credentialCache = (secrets: SecretsPort) =>
  new ProviderCredentialCache(secrets, { now: () => performance.now(), kekReference: KEK_REF });
const RECIPIENT = '+919000000001';
const DLT = {
  entityId: '1101000000000000001',
  templateId: '1107000000000000001',
  headerId: 'ACCTST',
};
const TM_CHAIN = '1001,1002';

/**
 * The demonstration's response timeout (enquire_link and submit_sm). Test-only; the production
 * default stays 10 s (`SMPP_PROFILE_DEFAULTS`). The stability run sets it through
 * `SMPP_AM1_RESPONSE_TIMEOUT_MS` to characterise behaviour under load, and writes a diagnostic
 * timeline for every failure to `SMPP_AM1_DIAG_DIR` when that is set.
 */
const DEMO_RESPONSE_TIMEOUT_MS = Number(process.env.SMPP_AM1_RESPONSE_TIMEOUT_MS ?? 400);
const DIAG_DIR = process.env.SMPP_AM1_DIAG_DIR;

interface Harness {
  readonly fake: FakeSmsc;
  readonly adapter: SmppAdapter;
  readonly bindSecret: string;
  readonly receiptKey: Buffer;
  readonly receiptProfile: HttpReceiptProfile;
  readonly logs: SmppSessionEvent[];
  readonly timeline: { t: number; side: 'acc'; event: string; detail?: unknown }[];
  readonly receipts: SmppReceiptRecord[];
  readonly secretResolutions: string[];
  readonly results: ProviderSubmissionResult[];
  send(
    text: string,
    options?: { providerId?: string; timeoutMs?: number; submissionId?: string },
  ): Promise<ProviderSubmissionResult>;
  bound(providerId?: string): Promise<void>;
  close(): Promise<void>;
}

async function until(check: () => boolean, ms = 5_000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function smppProfile(port: number, patch: Record<string, unknown> = {}): SmppProfile {
  const r = validateSmppProfile({
    host: '127.0.0.1',
    port,
    transport: 'tcp',
    systemId: 'acctest',
    credentialRef: BIND_REF,
    dlt: {
      entityIdTag: 0x1400,
      templateIdTag: 0x1401,
      tmChain: { tag: 0x1402, value: TM_CHAIN },
      valueFormat: 'octet',
    },
    clientReferenceTlvTag: 0x1500,
    ...patch,
  });
  if (!r.profile) throw new Error(r.errors.join('; '));
  // Demonstration timing (see the header): below the production minimums on purpose.
  return {
    ...r.profile,
    enquireLinkIntervalSeconds: 0.15,
    responseTimeoutMs: DEMO_RESPONSE_TIMEOUT_MS,
    reconnect: { initialDelayMs: 20, maxDelayMs: 200 },
    throughputPerSecond: 200,
  };
}

function receiptProfile(): HttpReceiptProfile {
  const r = validateHttpReceiptProfile(
    {
      signature: {
        algorithm: 'hmac-sha256',
        header: 'x-receipt-signature',
        encoding: 'hex',
        timestampHeader: 'x-receipt-timestamp',
        keyRefs: ['env:SMPP_AM1_RECEIPT_KEY_REF'],
      },
      envelope: { mode: 'array' },
      fields: { clientReference: 'ref', status: 'stat', providerMessageId: 'id' },
      statusMap: { DELIVRD: 'delivered', UNDELIV: 'undelivered' },
    },
    'sms',
  );
  if (!r.profile) throw new Error(r.errors.join('; '));
  return r.profile;
}

async function harness(): Promise<Harness> {
  const bindSecret = randomBytes(4).toString('hex'); // 8 characters, generated per run
  const receiptKey = randomBytes(32);
  const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret });
  const secretResolutions: string[] = [];
  const secrets: SecretsPort = {
    backend: 'env',
    // Records bind-credential resolutions (the key-encryption key is not counted).
    resolve: sealedResolve(BIND_REF, bindSecret, (reference) => secretResolutions.push(reference)),
  };
  const logs: SmppSessionEvent[] = [];
  const timeline: Harness['timeline'] = [];
  const receipts: SmppReceiptRecord[] = [];
  const results: ProviderSubmissionResult[] = [];
  const rp = receiptProfile();
  const providers = new Map<string, SmppProviderConfig>([
    [PROVIDER, { smpp: smppProfile(fake.port), receipts: rp }],
    [PROVIDER_SAR, { smpp: smppProfile(fake.port, { concatenation: 'sar' }), receipts: rp }],
    [
      PROVIDER_PAYLOAD,
      { smpp: smppProfile(fake.port, { concatenation: 'message_payload' }), receipts: rp },
    ],
    [PROVIDER_NO_RECEIPTS, { smpp: smppProfile(fake.port) }],
  ]);
  const diagnostics = new SmppReceiptDiagnosticStore();
  const adapter = new SmppAdapter({
    providers,
    bindSecrets: credentialCache(secrets),
    receiptKeys: async () => [receiptKey],
    recipientPolicy: { mode: 'allowlist', recipients: [RECIPIENT] },
    receiptDiagnostics: diagnostics,
    random: () => 0.5,
    log: (e) => {
      logs.push(e);
      const { event, session: _s, ...detail } = e;
      timeline.push({ t: performance.now(), side: 'acc', event, detail });
    },
    onReceipt: (r) => receipts.push(r),
  });
  const timer = new RealSubmissionTimer();
  const ledger = new CircuitAdmissions(timer);
  const issuer = ledger.claimIssuer();
  const redeemer = ledger.claimRedeemer();
  let counter = 0;

  const send: Harness['send'] = async (text, options = {}) => {
    const providerId = options.providerId ?? PROVIDER;
    const a = calculateSmsSegments(text);
    const submission: ProviderSubmission = {
      submissionId:
        options.submissionId ??
        `01900000-0000-7000-8000-${(++counter).toString(16).padStart(12, '0')}`,
      correlationId: `am1-${counter}`,
      channel: 'sms',
      recipient: RECIPIENT,
      content: { text },
      sms: { dlt: DLT, encoding: a.encoding, segments: a.segmentCount },
    };
    const context: ProviderAdapterContext = {
      providerId,
      adapterKey: 'smpp',
      channel: 'sms',
      capabilities: {},
    };
    const admission = issuer.issue({
      providerId,
      adapterKey: 'smpp',
      channel: 'sms',
      capabilities: {},
      ticket: { generation: 1, probeId: null },
      circuitPolicyVersion: 1,
    });
    const permit = redeemer.authorize(redeemer.redeem(admission, submission), adapter);
    // R-8: a submission never starts a session; in production `warmAll` does at start-up.
    // The harness starts the provider's session here, as warming would have.
    adapter.warm(providerId);
    const result = await adapter.send(context, submission, {
      timeoutMs: options.timeoutMs ?? 2_000,
      permit,
    });
    results.push(result);
    return result;
  };

  const bound = async (providerId = PROVIDER) => {
    adapter.warm(providerId); // as start-up warming would (R-8)
    await until(() => adapter.sessionState(providerId) === 'bound', 5_000, 'bound');
  };

  return {
    fake,
    adapter,
    bindSecret,
    receiptKey,
    receiptProfile: rp,
    logs,
    timeline,
    receipts,
    secretResolutions,
    results,
    send,
    bound,
    close: async () => {
      await adapter.closeAll();
      await fake.stop();
    },
  };
}

/** The redaction sweep run after every scenario (item 6, last bullet). */
function assertRedacted(h: Harness, texts: readonly string[]): void {
  const observable = JSON.stringify({
    logs: h.logs,
    receipts: h.receipts,
    results: h.results,
    binds: h.fake.binds,
  });
  expect(observable).not.toContain(h.bindSecret);
  expect(observable).not.toContain(KEK.toString('base64'));
  expect(observable).not.toContain('accpc2.');
  expect(observable).not.toContain('accpc1.');
  expect(observable).not.toContain(h.receiptKey.toString('hex'));
  expect(observable).not.toContain('919000000001');
  for (const t of texts) expect(observable).not.toContain(t);
}

/**
 * Runs a scenario; on failure writes the merged ACC/SMSC timeline (relative ms, codes only —
 * the redaction rules hold for diagnostics too) to `SMPP_AM1_DIAG_DIR`, then rethrows.
 */
async function diagnosed(name: string, h: Harness, scenario: () => Promise<void>): Promise<void> {
  const started = performance.now();
  try {
    await scenario();
  } catch (error) {
    if (DIAG_DIR) {
      mkdirSync(DIAG_DIR, { recursive: true });
      const events = [...h.timeline, ...h.fake.timeline]
        .sort((a, b) => a.t - b.t)
        .map((e) => ({ ...e, t: Math.round((e.t - started) * 10) / 10 }));
      writeFileSync(
        join(DIAG_DIR, `${name}-${process.pid}-${Date.now()}.json`),
        JSON.stringify(
          {
            scenario: name,
            responseTimeoutMs: DEMO_RESPONSE_TIMEOUT_MS,
            error: String((error as Error).message).slice(0, 2_000),
            connections: h.fake.connections,
            sessionState: h.adapter.sessionState(PROVIDER),
            events,
          },
          null,
          1,
        ),
      );
    }
    throw error;
  }
}

const accepted = (r: ProviderSubmissionResult) => {
  if (r.outcome !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(r)}`);
  return r;
};
const rejected = (r: ProviderSubmissionResult) => {
  if (r.outcome !== 'rejected') throw new Error(`expected rejected, got ${JSON.stringify(r)}`);
  return r;
};

describe('AM-1: generic SMPP engine against the in-repository fake SMSC', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });
  afterEach(() =>
    // Bounded teardown: a hang in close() is a defect, reported with its timeline. The bound's
    // timer is cleared once close() settles, so no handle outlives the test.
    diagnosed('teardown', h, () => {
      let bound: NodeJS.Timeout | undefined;
      return Promise.race([
        h.close(),
        new Promise<never>((_, reject) => {
          bound = setTimeout(() => reject(new Error('teardown did not finish within 5 s')), 5_000);
        }),
      ]).finally(() => clearTimeout(bound));
    }),
  );

  it('binds as a transceiver with the credential resolved by reference, and keeps the link with enquire_link', async () => {
    await h.bound();
    expect(h.fake.binds).toEqual([
      { command: 'bind_transceiver', systemId: 'acctest', accepted: true },
    ]);
    expect(h.secretResolutions).toEqual([BIND_REF]);
    await until(() => h.fake.enquireLinks.length >= 2, 3_000, 'enquire_link');
    expect(h.adapter.sessionState(PROVIDER)).toBe('bound');
    await expect(
      h.adapter.healthCheck({
        providerId: PROVIDER,
        adapterKey: 'smpp',
        channel: 'sms',
        capabilities: {},
      }),
    ).resolves.toEqual({ healthy: true, latencyMs: 0 });
    assertRedacted(h, []);
  });

  it('reconnects after a dropped connection', () =>
    diagnosed('reconnect-drop', h, async () => {
      await h.bound();
      h.fake.dropAll();
      await until(() => h.logs.some((e) => e.event === 'disconnected'), 3_000, 'disconnect');
      await until(() => h.fake.connections === 2, 3_000, 'second connection');
      await h.bound();
      expect(h.fake.binds.map((b) => b.accepted)).toEqual([true, true]);
      expect(h.logs.filter((e) => e.event === 'backoff').map((e) => e.delayMs)).toEqual([15]);
      assertRedacted(h, []);
    }));

  it('reconnects after an unanswered enquire_link (keepalive failure)', () =>
    diagnosed('keepalive', h, async () => {
      await h.bound();
      await until(() => h.fake.enquireLinks.length >= 1, 3_000, 'first enquire_link');
      h.fake.answerEnquireLink = false;
      await until(
        () => h.logs.some((e) => e.event === 'enquire_link_failed'),
        3_000,
        'keepalive failure',
      );
      h.fake.answerEnquireLink = true;
      await until(() => h.fake.connections === 2, 3_000, 'reconnect after keepalive failure');
      await until(() => h.fake.binds.filter((b) => b.accepted).length === 2, 3_000, 'rebind');
      await h.bound();
      expect(h.logs.filter((e) => e.event === 'enquire_link_failed')).toEqual([
        { session: PROVIDER, event: 'enquire_link_failed', code: 'response_timeout' },
      ]);
      // Exactly one keepalive failure: no spurious timeout on the healthy connections.
      expect(h.fake.connections).toBe(2);
      assertRedacted(h, []);
    }));

  it('backs off with growing jittered delays after refused binds, dropping the cached credential each time', () =>
    diagnosed('refused-binds', h, async () => {
      await h.bound();
      const before = h.secretResolutions.length;
      const logStart = h.logs.length;
      h.fake.refuseBinds = 2;
      h.fake.dropAll();
      await until(() => h.fake.binds.filter((b) => b.accepted).length === 2, 5_000, 'rebind');
      // random fixed at 0.5: 3/4 of 20, 40, 80 ms.
      const delays = h.logs
        .slice(logStart)
        .filter((e) => e.event === 'backoff')
        .map((e) => e.delayMs);
      expect(delays).toEqual([15, 30, 60]);
      expect(h.logs.slice(logStart).filter((e) => e.event === 'bind_refused')).toEqual([
        { session: PROVIDER, event: 'bind_refused', commandStatus: '0x0000000e' },
        { session: PROVIDER, event: 'bind_refused', commandStatus: '0x0000000e' },
      ]);
      // The first rebind used the cached credential (under 60 s old); each refusal dropped it,
      // so the two binds after the refusals resolved it again.
      expect(h.secretResolutions.length - before).toBe(2);
      assertRedacted(h, []);
    }));

  it('submits GSM-7 single-part with DLT TLVs, the tm chain and the client reference; returns the provider message id', async () => {
    await h.bound();
    const text = 'Your code is 4821 [AM1]';
    const r = accepted(
      await h.send(text, { submissionId: '01900000-0000-7000-8000-00000000c0de' }),
    );
    const [s] = h.fake.submits;
    expect(r.providerMessageId).toBe(s!.messageId);
    expect(s).toMatchObject({
      sourceAddr: 'ACCTST',
      sourceAddrTon: 5,
      destinationAddr: '919000000001',
      destAddrTon: 1,
      esmClass: 0,
      dataCoding: 0,
      registeredDelivery: 1,
      text, // decoded by the library's own GSM 03.38 decoder
      udh: null,
    });
    expect(
      Object.fromEntries(
        [...s!.vendorTlvs].map(([t, v]) => [t.toString(16), v.toString('latin1')]),
      ),
    ).toEqual({
      '1400': DLT.entityId,
      '1401': DLT.templateId,
      '1402': TM_CHAIN,
      '1500': '01900000-0000-7000-8000-00000000c0de',
    });
    assertRedacted(h, [text]);
  });

  it('submits GSM-7 multipart with a UDH, splitting at 153 septets without breaking an escape pair', async () => {
    await h.bound();
    const text = 'a'.repeat(152) + '€' + ' multipart tail [x]';
    const r = accepted(await h.send(text));
    expect(h.fake.submits).toHaveLength(2);
    const [p1, p2] = h.fake.submits;
    expect(p1!.udh!.subarray(0, 3)).toEqual(Buffer.from([0x05, 0x00, 0x03]));
    expect([p1!.udh![4], p1!.udh![5], p2!.udh![4], p2!.udh![5]]).toEqual([2, 1, 2, 2]);
    expect(p1!.udh![3]).toBe(p2!.udh![3]); // one reference number
    expect(p1!.esmClass & 0x40).toBe(0x40);
    expect(p1!.text + p2!.text).toBe(text);
    expect(p1!.text).toBe('a'.repeat(152));
    expect(r.providerMessageId).toBe(p1!.messageId);
    expect(
      h.fake.submits.every((s) => s.vendorTlvs.get(0x1401)?.toString() === DLT.templateId),
    ).toBe(true);
    assertRedacted(h, [text]);
  });

  it('submits UCS-2 single-part and multipart (data_coding 8), never splitting a surrogate pair', async () => {
    await h.bound();
    const single = 'आपका कोड 4821 है';
    accepted(await h.send(single));
    expect(h.fake.submits[0]).toMatchObject({ dataCoding: 8, text: single, udh: null });

    const multi = 'क'.repeat(66) + '😀' + 'ख'.repeat(10);
    accepted(await h.send(multi));
    const parts = h.fake.submits.slice(1);
    expect(parts).toHaveLength(2);
    expect(parts.map((p) => p.dataCoding)).toEqual([8, 8]);
    expect(parts[0]!.text).toBe('क'.repeat(66));
    expect(parts[0]!.text + parts[1]!.text).toBe(multi);
    assertRedacted(h, [single, multi]);
  });

  it('supports SAR TLV concatenation and message_payload as profile choices', async () => {
    await h.bound(PROVIDER_SAR);
    const text = 'b'.repeat(200);
    accepted(await h.send(text, { providerId: PROVIDER_SAR }));
    const sar = h.fake.submits.slice(-2);
    expect(sar.map((s) => s.udh)).toEqual([null, null]);
    expect(sar.map((s) => [s.sar!.total, s.sar!.seq])).toEqual([
      [2, 1],
      [2, 2],
    ]);
    expect(sar[0]!.sar!.ref).toBe(sar[1]!.sar!.ref);
    expect(sar.map((s) => s.text).join('')).toBe(text);

    await h.bound(PROVIDER_PAYLOAD);
    const before = h.fake.submits.length;
    accepted(await h.send(text, { providerId: PROVIDER_PAYLOAD }));
    expect(h.fake.submits.length - before).toBe(1);
    expect(h.fake.submits.at(-1)!.messagePayloadText).toBe(text);
  });

  it('classifies permanent errors from the provider, without retrying', async () => {
    await h.bound();
    h.fake.script({ kind: 'status', status: 0x0b }, { kind: 'status', status: 0x45 });
    expect(rejected(await h.send('Hello one')).failure).toEqual({
      category: 'INVALID_RECIPIENT',
      retryable: false,
      providerCode: '0x0000000b',
      message: 'SMPP submit_sm_resp ESME_RINVDSTADR (0x0000000b)',
      origin: 'provider',
    });
    expect(rejected(await h.send('Hello two')).failure).toMatchObject({
      category: 'PROVIDER_ERROR',
      origin: 'provider',
    });
    expect(h.fake.submits).toHaveLength(2);
  });

  it('classifies throttling as RATE_LIMITED and pauses new submissions before the next one', async () => {
    await h.bound();
    h.fake.script({ kind: 'status', status: 0x58 });
    expect(rejected(await h.send('Throttled')).failure).toMatchObject({
      category: 'RATE_LIMITED',
      retryable: true,
      origin: 'provider',
    });
    const throttled = h.logs.find((e) => e.event === 'throttled');
    expect(throttled).toMatchObject({ commandStatus: '0x00000058', delayMs: 15 });
    const started = performance.now();
    accepted(await h.send('After the pause'));
    expect(performance.now() - started).toBeGreaterThanOrEqual(10);
    expect(h.fake.submits).toHaveLength(2);
  });

  it('maps a response timeout to TIMEOUT (outcome_unknown) and never resubmits, even after reconnecting', async () => {
    await h.bound();
    h.fake.script({ kind: 'silent' });
    const id = '01900000-0000-7000-8000-0000000071e0';
    const r = rejected(await h.send('No answer', { submissionId: id }));
    expect(r.failure).toEqual({
      category: 'TIMEOUT',
      retryable: true,
      providerCode: null,
      message: 'SMPP submit_sm response not received in time',
      origin: 'local',
    });
    h.fake.dropAll();
    await until(() => h.fake.connections === 2, 3_000, 'reconnect');
    await h.bound();
    await new Promise((r2) => setTimeout(r2, 300));
    const sent = h.fake.submits.filter((s) => s.vendorTlvs.get(0x1500)?.toString() === id);
    expect(sent).toHaveLength(1);
  });

  it('maps a connection dropped mid-submission to UNKNOWN (outcome_unknown), not resubmitted', async () => {
    await h.bound();
    h.fake.script({ kind: 'drop' });
    const id = '01900000-0000-7000-8000-0000000d0d0d';
    expect(rejected(await h.send('Dropped', { submissionId: id })).failure).toMatchObject({
      category: 'UNKNOWN',
      providerCode: null,
      message: 'SMPP submit_sm outcome unknown (session_closed)',
    });
    await h.bound();
    await new Promise((r) => setTimeout(r, 200));
    expect(h.fake.submits.filter((s) => s.vendorTlvs.get(0x1500)?.toString() === id)).toHaveLength(
      1,
    );
  });

  it('treats a partly accepted multipart message, or an acceptance without a message id, as outcome unknown', async () => {
    await h.bound();
    h.fake.script({ kind: 'accept' }, { kind: 'status', status: 0x08 });
    expect(rejected(await h.send('c'.repeat(200))).failure).toMatchObject({
      category: 'UNKNOWN',
      message: 'SMPP multipart submission partly accepted',
    });
    h.fake.script({ kind: 'accept_without_id' });
    expect(rejected(await h.send('No id')).failure).toMatchObject({
      category: 'UNKNOWN',
      message: 'SMPP submit_sm accepted without a usable message id',
    });
  });

  it('refuses locally, before anything is sent: not bound by the deadline, unknown provider, wrong channel', async () => {
    h.fake.refuseBinds = 1_000;
    const r = rejected(await h.send('Never sent', { timeoutMs: 150 }));
    expect(r.failure).toMatchObject({ category: 'PROVIDER_ERROR', origin: 'local' });
    expect(r.failure.message).toBe('SMPP submission not sent (not_bound)');
    expect(h.fake.submits).toHaveLength(0);
    expect(
      rejected(await h.send('x', { providerId: '01900000-0000-7000-8000-0000000000ff' })).failure,
    ).toMatchObject({ category: 'CONFIGURATION_ERROR', origin: 'local' });
  });

  it('is reached only through a genuine permit', async () => {
    await expect(
      h.adapter.send(
        { providerId: PROVIDER, adapterKey: 'smpp', channel: 'sms', capabilities: {} },
        {
          submissionId: 's',
          correlationId: 'c',
          channel: 'sms',
          recipient: RECIPIENT,
          content: { text: 'x' },
        },
        { timeoutMs: 100, permit: {} as never },
      ),
    ).rejects.toBeInstanceOf(CircuitAdmissionRequired);
    expect(h.fake.submits).toHaveLength(0);
  });

  it('acknowledges and records deliver_sm receipts as informational only; refuses non-receipts', async () => {
    await h.bound();
    const r = accepted(await h.send('Receipt me'));
    const status = await h.fake.deliver({
      esm_class: 0x04,
      short_message: `id:${r.providerMessageId} sub:001 dlvrd:001 submit date:2611271030 done date:2611271031 stat:DELIVRD err:000 text:Receipt me`,
      receipted_message_id: r.providerMessageId,
      message_state: 2,
    });
    expect(status).toBe(0);
    await until(() => h.receipts.length === 1, 2_000, 'receipt record');
    expect(h.receipts[0]).toEqual({
      session: PROVIDER,
      trust: 'informational_only',
      outcome: 'parsed',
      receipt: {
        trust: 'informational_only',
        providerMessageId: r.providerMessageId,
        stat: 'DELIVRD',
        observedKind: 'delivered',
        errorCode: '000',
        submitted: 1,
        delivered: 1,
        submitDate: '2026-11-27T10:30:00.000Z',
        doneDate: '2026-11-27T10:31:00.000Z',
      },
    });
    expect(h.receipts[0]).not.toHaveProperty('receipt.kind');

    // A mobile-originated message (not a receipt) is refused so the SMSC does not treat it as delivered.
    expect(await h.fake.deliver({ esm_class: 0x00, short_message: 'Hi' })).toBe(0x65);
    // An unparseable receipt is still acknowledged, and recorded as refused.
    expect(await h.fake.deliver({ esm_class: 0x04, short_message: 'garbage' })).toBe(0);
    await until(() => h.receipts.length === 3, 2_000, 'receipt records');
    expect(h.receipts.slice(1).map((x) => (x.outcome === 'refused' ? x.reason : 'parsed'))).toEqual(
      ['not_a_receipt', 'missing_id'],
    );
    assertRedacted(h, ['Receipt me']);
  });

  it('takes trusted receipts only through the signed HTTP hooks, which require the client reference (D-5, H-1)', async () => {
    const context = {
      providerId: PROVIDER,
      adapterKey: 'smpp',
      channel: 'sms' as const,
      capabilities: {},
    };
    const ref = '01900000-0000-7000-8000-0000000000c1';
    const body = new TextEncoder().encode(
      JSON.stringify([
        { ref, stat: 'DELIVRD', id: 'a1b2c300' },
        { stat: 'DELIVRD', id: 'a1b2c300' }, // provider message id alone
      ]),
    );
    const now = new Date();
    const t = String(Math.floor(now.getTime() / 1000));
    const request = {
      headers: {
        'x-receipt-signature': signHttpReceipt(h.receiptProfile, h.receiptKey, t, body),
        'x-receipt-timestamp': t,
      },
      rawBody: body,
      receivedAt: now,
    };
    const verified = await h.adapter.verifyWebhook(context, request);
    expect(verified.verified).toBe(true);
    const parsed = h.adapter.parseWebhook(context, { rawBody: body, receivedAt: now });
    expect(
      parsed.ok && parsed.elements.map((e) => (e.ok ? e.event.clientReference : e.reason)),
    ).toEqual([ref, 'missing_reference']);
    // A forged signature is refused; a provider without a signed receipt profile cannot verify at all.
    await expect(
      h.adapter.verifyWebhook(context, {
        ...request,
        headers: { ...request.headers, 'x-receipt-signature': '0'.repeat(64) },
      }),
    ).resolves.toEqual({ verified: false, reason: 'bad_signature' });
    await expect(
      h.adapter.verifyWebhook({ ...context, providerId: PROVIDER_NO_RECEIPTS }, request),
    ).rejects.toThrow('No signed HTTP receipt profile');
  });
});

describe('AM-1: bind credential handling', () => {
  it('refuses a resolved bind secret SMPP cannot carry, before any bind is sent, and redacts it', async () => {
    const tooLong = randomBytes(8).toString('hex'); // 16 characters: over the SMPP maximum of 8
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret: tooLong });
    const logs: SmppSessionEvent[] = [];
    const secrets: SecretsPort = { backend: 'env', resolve: sealedResolve(BIND_REF, tooLong) };
    const adapter = new SmppAdapter({
      providers: new Map([[PROVIDER, { smpp: smppProfile(fake.port) }]]),
      bindSecrets: credentialCache(secrets),
      receiptKeys: async () => [],
      log: (e) => logs.push(e),
    });
    adapter.warm(PROVIDER);
    try {
      await until(() => logs.some((e) => e.event === 'bind_secret_unusable'), 3_000, 'refusal');
      expect(fake.binds).toEqual([]);
      expect(JSON.stringify(logs)).not.toContain(tooLong);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('reports an unresolvable credential reference by code only, and never binds', async () => {
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret: 'unused0' });
    const logs: SmppSessionEvent[] = [];
    const secrets: SecretsPort = {
      backend: 'vault', // the reference names env: a backend mismatch fails closed
      resolve: async () => 'never',
    };
    const adapter = new SmppAdapter({
      providers: new Map([[PROVIDER, { smpp: smppProfile(fake.port) }]]),
      bindSecrets: credentialCache(secrets),
      receiptKeys: async () => [],
      log: (e) => logs.push(e),
    });
    adapter.warm(PROVIDER);
    try {
      await until(() => logs.some((e) => e.event === 'bind_secret_unavailable'), 3_000, 'refusal');
      expect(logs.find((e) => e.event === 'bind_secret_unavailable')).toEqual({
        session: PROVIDER,
        event: 'bind_secret_unavailable',
        code: 'backend_mismatch',
      });
      expect(fake.binds).toEqual([]);
      expect(JSON.stringify(logs)).not.toContain('SMPP_AM1_BIND_REF');
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });
});

describe('AM-1: R-8 connection lifecycle and timeout relationships', () => {
  const context = {
    providerId: PROVIDER,
    adapterKey: 'smpp',
    channel: 'sms' as const,
    capabilities: {},
  };
  const DLT_R8 = DLT;

  async function setup(
    ledgerOptions: { submissionTimeoutMs?: number } = {},
    profileOverrides: { responseTimeoutMs?: number } = {},
  ) {
    const bindSecret = randomBytes(4).toString('hex');
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret });
    const secrets: SecretsPort = { backend: 'env', resolve: sealedResolve(BIND_REF, bindSecret) };
    const adapter = new SmppAdapter({
      providers: new Map([
        [PROVIDER, { smpp: { ...smppProfile(fake.port), ...profileOverrides } }],
        [PROVIDER_SAR, { smpp: smppProfile(fake.port, { concatenation: 'sar' }) }],
      ]),
      bindSecrets: credentialCache(secrets),
      receiptKeys: async () => [],
      recipientPolicy: { mode: 'allowlist', recipients: [RECIPIENT] },
    });
    const ledger = new CircuitAdmissions(new RealSubmissionTimer(), ledgerOptions);
    const issuer = ledger.claimIssuer();
    const redeemer = ledger.claimRedeemer();
    const send = (timeoutMs: number, text = 'R8') => {
      const submission: ProviderSubmission = {
        submissionId: '01900000-0000-7000-8000-0000000000b8',
        correlationId: 'r8',
        channel: 'sms',
        recipient: RECIPIENT,
        content: { text },
        sms: { dlt: DLT_R8, encoding: 'GSM-7', segments: calculateSmsSegments(text).segmentCount },
      };
      const admission = issuer.issue({
        providerId: PROVIDER,
        adapterKey: 'smpp',
        channel: 'sms',
        capabilities: {},
        ticket: { generation: 1, probeId: null },
        circuitPolicyVersion: 1,
      });
      const permit = redeemer.authorize(redeemer.redeem(admission, submission), adapter);
      return adapter.send(context, submission, { timeoutMs, permit });
    };
    return { fake, adapter, send };
  }

  it('a submission never opens a connection: with no warmed session it is not_sent, and nothing connects', async () => {
    const { fake, adapter, send } = await setup();
    try {
      const r = rejected(await send(2_000));
      expect(r.failure).toMatchObject({
        category: 'PROVIDER_ERROR',
        origin: 'local',
        message: 'SMPP submission not sent (not_bound)',
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.connections).toBe(0);
      expect(fake.submits).toHaveLength(0);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('warmAll starts every configured session once; after closeAll nothing is restarted', async () => {
    const { fake, adapter, send } = await setup();
    try {
      expect(adapter.warmAll()).toBe(2);
      await until(() => adapter.sessionState(PROVIDER) === 'bound', 5_000, 'bound');
      await until(() => adapter.sessionState(PROVIDER_SAR) === 'bound', 5_000, 'bound');
      expect(fake.connections).toBe(2);
      expect(adapter.warmAll()).toBe(2); // idempotent: no new connection
      expect(fake.connections).toBe(2);
      accepted(await send(2_000));
      await adapter.closeAll();
      expect(adapter.sessionState(PROVIDER)).toBe('closed');
      adapter.warmAll();
      expect(adapter.sessionState(PROVIDER)).toBe('closed');
      const r = rejected(await send(2_000));
      expect(r.failure.message).toBe('SMPP submission not sent (closed)');
      expect(fake.connections).toBe(2);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('ends before the executor would: an unbound submission is not_sent inside the admission timeout', async () => {
    // The adapter's time comes from the admission (the executor's timeout), not the caller.
    const { fake, adapter, send } = await setup();
    fake.refuseBinds = 1_000;
    try {
      adapter.warmAll();
      const timeoutMs = PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS;
      const r = rejected(await send(timeoutMs));
      expect(r.failure.message).toBe('SMPP submission not sent (not_bound)');
      // It waited for a bind until the last moment to write, and no longer.
      const writeBy = timeoutMs - SMPP_EXECUTOR_MARGIN_MS - SMPP_MIN_SUBMIT_RESPONSE_MS;
      expect(r.latencyMs).toBeGreaterThanOrEqual(writeBy - 20);
      expect(r.latencyMs).toBeLessThan(timeoutMs - SMPP_EXECUTOR_MARGIN_MS);
      expect(fake.submits).toHaveLength(0);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('closeAll before warmAll: nothing is ever started, and warm refuses (R8-F3)', async () => {
    const { fake, adapter } = await setup();
    try {
      await adapter.closeAll();
      expect(adapter.warmAll()).toBe(0);
      expect(adapter.warm(PROVIDER)).toBe(false);
      expect(adapter.sessionState(PROVIDER)).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.connections).toBe(0);
    } finally {
      await fake.stop();
    }
  });

  it('a bound session refuses a too-short admission timeout locally, before any write (R8-F1)', async () => {
    const short = SMPP_EXECUTOR_MARGIN_MS + SMPP_MIN_SUBMIT_RESPONSE_MS;
    const { fake, adapter, send } = await setup({ submissionTimeoutMs: short });
    try {
      adapter.warm(PROVIDER);
      await until(() => adapter.sessionState(PROVIDER) === 'bound', 5_000, 'bound');
      const r = rejected(await send(short));
      expect(r.failure).toMatchObject({
        category: 'CONFIGURATION_ERROR',
        origin: 'local',
        message: 'The submission timeout is too short for SMPP submission',
      });
      expect(fake.submits).toHaveLength(0);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('a multipart message whose first response arrives after the write cutoff is partly sent: outcome unknown, the rest never written (R8-F4)', async () => {
    // Admission timeout 1,500 ms: deadline 1,250 ms, write cutoff 750 ms. The first part is
    // answered at 850 ms (inside the 1,000 ms response timeout), after the cutoff.
    const timeoutMs = 1_500;
    const { fake, adapter, send } = await setup(
      { submissionTimeoutMs: timeoutMs },
      { responseTimeoutMs: 1_000 },
    );
    try {
      adapter.warm(PROVIDER);
      await until(() => adapter.sessionState(PROVIDER) === 'bound', 5_000, 'bound');
      fake.script({ kind: 'accept_after', ms: 850 });
      const r = rejected(await send(timeoutMs, 'd'.repeat(200)));
      expect(r.failure).toMatchObject({
        category: 'UNKNOWN',
        message: 'SMPP multipart submission partly sent',
      });
      expect(fake.submits).toHaveLength(1); // the second part was never written
      expect(r.latencyMs).toBeLessThan(timeoutMs - SMPP_EXECUTOR_MARGIN_MS);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('an unanswered written part ends with the adapter, before a racing executor timer (review R8-F4)', async () => {
    // The response timeout (10 s) exceeds the submission's: the part's wait is capped at the
    // adapter deadline (timeout - margin), so the adapter answers before the executor would.
    const timeoutMs = PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS;
    const { fake, adapter, send } = await setup({}, { responseTimeoutMs: 10_000 });
    try {
      adapter.warm(PROVIDER);
      await until(() => adapter.sessionState(PROVIDER) === 'bound', 5_000, 'bound');
      fake.script({ kind: 'silent' });
      const executorTimer = new Promise<'executor'>((resolve) =>
        setTimeout(() => resolve('executor'), timeoutMs),
      );
      const winner = await Promise.race([send(timeoutMs), executorTimer]);
      expect(winner).not.toBe('executor');
      const r = rejected(winner as Exclude<typeof winner, 'executor'>);
      expect(r.failure).toMatchObject({ category: 'TIMEOUT' });
      expect(fake.submits).toHaveLength(1); // written once, never resent
      expect(r.latencyMs).toBeLessThan(timeoutMs);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('a non-finite or too-short timeout given to submit directly is refused before anything is written (review R8-F4)', async () => {
    const { fake, adapter } = await setup();
    try {
      adapter.warm(PROVIDER);
      await until(() => adapter.sessionState(PROVIDER) === 'bound', 5_000, 'bound');
      const direct = adapter as unknown as {
        submit(
          c: typeof context,
          s: ProviderSubmission,
          o: { timeoutMs: number },
        ): Promise<ProviderSubmissionResult>;
      };
      const submission: ProviderSubmission = {
        submissionId: '01900000-0000-7000-8000-0000000000b9',
        correlationId: 'r8-direct',
        channel: 'sms',
        recipient: RECIPIENT,
        content: { text: 'R8' },
        sms: { dlt: DLT_R8, encoding: 'GSM-7', segments: 1 },
      };
      for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 750]) {
        const r = rejected(await direct.submit(context, submission, { timeoutMs }));
        expect(r.failure).toMatchObject({
          category: 'CONFIGURATION_ERROR',
          origin: 'local',
          message: 'The submission timeout is too short for SMPP submission',
        });
      }
      expect(fake.submits).toHaveLength(0);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('refuses a submission timeout that leaves no room for the margin and one response', () => {
    expect(() =>
      assertSmppTimeoutRelationship(PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS),
    ).not.toThrow();
    expect(() =>
      assertSmppTimeoutRelationship(SMPP_EXECUTOR_MARGIN_MS + SMPP_MIN_SUBMIT_RESPONSE_MS),
    ).toThrow(RangeError);
    expect(() => assertSmppTimeoutRelationship(Number.NaN)).toThrow(RangeError);
  });
});

describe('AM-1: independent security remediation (R-1 rotation, R-9 allowlist, D-6 diagnostics, no resend)', () => {
  const context = {
    providerId: PROVIDER,
    adapterKey: 'smpp',
    channel: 'sms' as const,
    capabilities: {},
  };

  function submitFixture(
    recipient = RECIPIENT,
    submissionId = '01900000-0000-7000-8000-0000000000d1',
  ): ProviderSubmission {
    return {
      submissionId,
      correlationId: 'sec-rem-1',
      channel: 'sms',
      recipient,
      content: { text: 'Allowed text' },
      sms: { dlt: DLT, encoding: 'GSM-7', segments: 1 },
    };
  }

  function permitFor(
    adapter: SmppAdapter,
    submission: ProviderSubmission,
    submissionTimeoutMs?: number,
  ) {
    const ledger = new CircuitAdmissions(
      new RealSubmissionTimer(),
      submissionTimeoutMs !== undefined ? { submissionTimeoutMs } : undefined,
    );
    const issuer = ledger.claimIssuer();
    const redeemer = ledger.claimRedeemer();
    const admission = issuer.issue({
      providerId: PROVIDER,
      adapterKey: 'smpp',
      channel: 'sms',
      capabilities: {},
      ticket: { generation: 1, probeId: null },
      circuitPolicyVersion: 1,
    });
    return redeemer.authorize(redeemer.redeem(admission, submission), adapter);
  }

  it('R-9 fail-closed allowlist refuses unconfigured policy and unapproved numbers with 0 PDUs and no leakage', async () => {
    const bindSecret = randomBytes(4).toString('hex');
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret });
    const logs: SmppSessionEvent[] = [];
    const secrets: SecretsPort = { backend: 'env', resolve: sealedResolve(BIND_REF, bindSecret) };
    const forbiddenRecipient = '+919999998888';

    // 1. Omitted recipientPolicy -> fails closed even for valid E.164
    const unconfiguredAdapter = new SmppAdapter({
      providers: new Map([[PROVIDER, { smpp: smppProfile(fake.port) }]]),
      bindSecrets: credentialCache(secrets),
      receiptKeys: async () => [],
      log: (e) => logs.push(e),
    });
    unconfiguredAdapter.warmAll();
    // 2. Allowlist policy configured for RECIPIENT only
    const allowlistAdapter = new SmppAdapter({
      providers: new Map([[PROVIDER, { smpp: smppProfile(fake.port) }]]),
      bindSecrets: credentialCache(secrets),
      receiptKeys: async () => [],
      recipientPolicy: { mode: 'allowlist', recipients: [RECIPIENT] },
      log: (e) => logs.push(e),
    });
    allowlistAdapter.warmAll();

    try {
      await until(
        () =>
          unconfiguredAdapter.sessionState(PROVIDER) === 'bound' &&
          allowlistAdapter.sessionState(PROVIDER) === 'bound',
        5_000,
        'both bound',
      );
      const s1 = submitFixture(RECIPIENT, '01900000-0000-7000-8000-0000000000e1');
      const r1 = rejected(
        await unconfiguredAdapter.send(context, s1, {
          timeoutMs: 2_000,
          permit: permitFor(unconfiguredAdapter, s1),
        }),
      );
      expect(r1.failure).toMatchObject({
        category: 'INVALID_RECIPIENT',
        origin: 'local',
        retryable: false,
      });

      const s2 = submitFixture(forbiddenRecipient, '01900000-0000-7000-8000-0000000000e2');
      const r2 = rejected(
        await allowlistAdapter.send(context, s2, {
          timeoutMs: 2_000,
          permit: permitFor(allowlistAdapter, s2),
        }),
      );
      expect(r2.failure).toMatchObject({
        category: 'INVALID_RECIPIENT',
        origin: 'local',
        retryable: false,
      });
      expect(JSON.stringify({ r2, logs })).not.toContain('9999998888');
      expect(fake.submits).toHaveLength(0);

      // Runtime safety: admission timeout <= 750ms also refuses locally with 0 PDUs.
      const s3 = submitFixture(RECIPIENT, '01900000-0000-7000-8000-0000000000e3');
      const shortTimeout = SMPP_EXECUTOR_MARGIN_MS + SMPP_MIN_SUBMIT_RESPONSE_MS;
      const r3 = rejected(
        await allowlistAdapter.send(context, s3, {
          timeoutMs: shortTimeout,
          permit: permitFor(allowlistAdapter, s3, shortTimeout),
        }),
      );
      expect(r3.failure).toMatchObject({ category: 'CONFIGURATION_ERROR', origin: 'local' });
      expect(fake.submits).toHaveLength(0);
    } finally {
      await unconfiguredAdapter.closeAll();
      await allowlistAdapter.closeAll();
      await fake.stop();
    }
  });

  it('supports KEK rotation (previousKekReference) and live EnvSecretsAdapter invalidation on bind secret rotation', async () => {
    const V1_SECRET = randomBytes(4).toString('hex');
    const V2_SECRET = randomBytes(4).toString('hex');
    const PREV_KEK = { kid: 'k-rot-1', key: randomBytes(32) };
    const CURR_KEK = { kid: 'k-rot-2', key: randomBytes(32) };
    const CRED_VAR = 'SMPP_ROTATION_LIVE_CRED';
    const CURR_KEK_VAR = 'SMPP_ROTATION_LIVE_CURR_KEK';
    const PREV_KEK_VAR = 'SMPP_ROTATION_LIVE_PREV_KEK';
    const credRef = `env:${CRED_VAR}`;
    const currKekRef = `env:${CURR_KEK_VAR}`;
    const prevKekRef = `env:${PREV_KEK_VAR}`;

    process.env[PREV_KEK_VAR] = `k-rot-1:${PREV_KEK.key.toString('hex')}`;
    process.env[CURR_KEK_VAR] = `k-rot-2:${CURR_KEK.key.toString('base64url')}`;
    process.env[CRED_VAR] = sealProviderCredential(PREV_KEK, credRef, V1_SECRET);

    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret: V1_SECRET });
    const envSecrets = new EnvSecretsAdapter();
    const cache = new ProviderCredentialCache(envSecrets, {
      now: () => performance.now(),
      kekReference: currKekRef,
      previousKekReference: prevKekRef,
    });
    const logs: SmppSessionEvent[] = [];
    const adapter = new SmppAdapter({
      providers: new Map([
        [PROVIDER, { smpp: smppProfile(fake.port, { credentialRef: credRef }) }],
      ]),
      bindSecrets: cache,
      receiptKeys: async () => [],
      recipientPolicy: { mode: 'allowlist', recipients: [RECIPIENT] },
      log: (e) => logs.push(e),
    });

    try {
      adapter.warmAll();
      await until(
        () => adapter.sessionState(PROVIDER) === 'bound',
        5_000,
        'initial previous-kek bind',
      );

      // Re-seal under CURR_KEK, inject 1 bind refusal & drop -> bind_refused invalidates both caches -> rebinds under CURR_KEK!
      process.env[CRED_VAR] = sealProviderCredential(CURR_KEK, credRef, V1_SECRET);
      fake.refuseBinds = 1;
      fake.dropAll();
      await until(() => logs.some((e) => e.event === 'bind_refused'), 5_000, 'bind refused');
      await until(
        () =>
          adapter.sessionState(PROVIDER) === 'bound' &&
          fake.binds.filter((b) => b.accepted).length >= 2,
        5_000,
        'rebound after cache invalidation under current KEK',
      );
      process.env[CRED_VAR] = sealProviderCredential(CURR_KEK, credRef, V2_SECRET);
      cache.invalidate(credRef);
      expect((await cache.resolve(credRef)).reveal()).toBe(V2_SECRET);

      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain(V1_SECRET);
      expect(serialized).not.toContain(V2_SECRET);
      expect(serialized).not.toContain('accpc2.');
    } finally {
      delete process.env[CRED_VAR];
      delete process.env[CURR_KEK_VAR];
      delete process.env[PREV_KEK_VAR];
      await adapter.closeAll();
      await fake.stop();
    }
  });

  it('persists redacted deliver_sm correlation diagnostics and never resends after an unknown outcome', async () => {
    const bindSecret = randomBytes(4).toString('hex');
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret });
    const secrets: SecretsPort = { backend: 'env', resolve: sealedResolve(BIND_REF, bindSecret) };
    const diagnostics = new SmppReceiptDiagnosticStore();
    const adapter = new SmppAdapter({
      providers: new Map([[PROVIDER, { smpp: smppProfile(fake.port) }]]),
      bindSecrets: credentialCache(secrets),
      receiptKeys: async () => [],
      recipientPolicy: { mode: 'allowlist', recipients: [RECIPIENT] },
      receiptDiagnostics: diagnostics,
    });

    try {
      adapter.warmAll();
      await until(() => adapter.sessionState(PROVIDER) === 'bound', 5_000, 'bound');

      // Accepted message correlates with deliver_sm in diagnostic store (informational_only)
      const subId1 = '01900000-0000-7000-8000-0000000000f1';
      const s1 = submitFixture(RECIPIENT, subId1);
      const acc = accepted(
        await adapter.send(context, s1, { timeoutMs: 2_000, permit: permitFor(adapter, s1) }),
      );
      await fake.deliver({
        esm_class: 0x04,
        short_message: `id:${acc.providerMessageId} sub:001 dlvrd:001 submit date:2612031000 done date:2612031001 stat:DELIVRD err:000 text:SecretMsg`,
        receipted_message_id: acc.providerMessageId,
        message_state: 2,
      });
      await until(() => diagnostics.entries().length === 1, 2_000, 'diagnostic recorded');
      expect(diagnostics.entries()[0]).toMatchObject({
        trust: 'informational_only',
        correlationStatus: 'matched',
        matchedSubmissionId: subId1,
        providerMessageId: acc.providerMessageId,
        observedKind: 'delivered',
      });
      expect(JSON.stringify(diagnostics.entries())).not.toContain('SecretMsg');
      expect(JSON.stringify(diagnostics.entries())).not.toContain('9000000001');

      // Unknown outcome (unanswered submit_sm): settles TIMEOUT/local, NEVER resends!
      fake.script({ kind: 'silent' });
      const callsBefore = fake.submits.length;
      const s2 = submitFixture(RECIPIENT, '01900000-0000-7000-8000-0000000000f2');
      const unknownRes = rejected(
        await adapter.send(context, s2, { timeoutMs: 1_000, permit: permitFor(adapter, s2) }),
      );
      expect(unknownRes.failure.category).toBe('TIMEOUT');
      expect(fake.submits.length - callsBefore).toBe(1);
    } finally {
      await adapter.closeAll();
      await fake.stop();
    }
  });
});
