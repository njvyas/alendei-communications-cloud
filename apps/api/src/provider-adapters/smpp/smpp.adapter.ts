/**
 * SMS Release 1 Wave 1 (W1-7) — the generic, vendor-neutral SMPP provider adapter (key `smpp`,
 * owner authorisation B-1, 27-Nov-2026). Every vendor difference is profile data.
 *
 * It extends `GuardedProviderAdapter`, so it is reached only through a genuine submission
 * permit (ADR-015 R-13). R-2 (CTO authorisation 03-Dec-2026): registered in
 * `ProviderAdaptersModule` and `PROVIDER_ADAPTER_KEYS`, off by default; its profiles come from
 * the deployment plane's runtime document, held in memory (owner decision D-2: no table).
 *
 * Submission (`submit`): plan (`planSmppSubmission`) → for each part, `SmppSession.submit`,
 * in order, against one deadline. The result is classified so that nothing ambiguous is ever
 * reported as a clean failure that could be retried:
 *  - every part accepted → `accepted`, `providerMessageId` = the FIRST part's message id;
 *  - first part refused by the SMSC → that command_status's failure (origin `provider`);
 *  - nothing sent (not bound, deadline before the first write, local refusal) → a `local`
 *    failure: nothing reached the provider;
 *  - no response (timeout, dropped session, write error), an accepted response without a
 *    usable message id, or a multipart message only partly accepted → `TIMEOUT` / `UNKNOWN`,
 *    which the dispatcher settles `outcome_unknown` and never resubmits (ADR-014 D16).
 *
 * Trusted receipts (`verifyWebhook` / `parseWebhook`) come only through the existing HTTP
 * ingress and the provider's signed HTTP receipt profile (W1-5, D-5, H-1). SMPP deliver_sm
 * receipts are recorded as informational (`onReceipt`) and never reach the delivery writer
 * or billing (D-6).
 *
 * No secret is resolved here: the bind credential comes from `bindSecrets` (the secrets
 * module's `ProviderCredentialCache`) and the receipt signing keys from `receiptKeys`, both
 * supplied by the code that constructs the adapter.
 *
 * ADR-017 DEVIATION (narrow; owner approval 27-Nov-2026). ADR-017 §2 item 2 has the executor
 * resolve a provider credential per submission and hand it to the adapter for that one call. An
 * SMPP session authenticates once, at bind, not per submission, so for SMPP only:
 *   - the credential reference is resolved at each bind and rebind, never per submission;
 *   - through the secrets module's `ProviderCredentialCache` (at most 60 s, invalidated
 *     explicitly after a refused bind, rotation or revocation), injected by whoever constructs
 *     the adapter — provider code holds no `SecretsPort` and imports nothing from the secrets
 *     module;
 *   - the revealed value goes only into the bind PDU; it is not kept by the session, and never
 *     reaches application callers, logs, events, receipt records or results.
 * M2-AR-1 (claim-bound read) and M2-AR-3 (two-person lifecycle) are NOT waived: both remain
 * mandatory and are implemented when the `provider_credentials` migration and lifecycle
 * controls exist (D-2). Credential guard pins: `providers/credential-absence.architecture.spec.ts`.
 *
 * COMMERCIAL-LAUNCH BLOCKER CLB-1 (owner decision 27-Nov-2026). A multipart message that the
 * SMSC accepted only in part settles `outcome_unknown` (dispatch safety; never resubmitted, never
 * reported delivered), which the billing classification treats as not having reached the
 * provider — so provider cost for the accepted parts is not recorded. Before commercial launch,
 * a reconciliation of provider-accepted parts and their provider cost (per-part acceptance
 * evidence, provider records or invoices) is required, kept separate from customer usage
 * billing. Customer billing semantics are not changed here.
 */
import {
  PROVIDER_SUBMISSION_DEFAULTS,
  type ParsedWebhookRequest,
  type ProviderAdapterCapabilities,
  type ProviderAdapterContext,
  type ProviderFailure,
  type ProviderFailureCategory,
  type ProviderHealthProbe,
  type ProviderSubmission,
  type ProviderSubmissionResult,
  type RawWebhookRequest,
  RETRYABLE_FAILURE_CATEGORIES,
  SMPP_ADAPTER_KEY,
  type VerifiedWebhook,
  type WebhookVerification,
} from '@acc/contracts';

import { type AdapterSubmitOptions, GuardedProviderAdapter } from '../circuit-admission';
import { parseHttpReceipt, verifyHttpReceipt } from '../http-receipt/http-receipt';
import { type SmppReceiptDiagnosticStore } from './receipt-diagnostics';
import {
  type CompiledSmppRecipientPolicy,
  type SmppRecipientPolicy,
  compileSmppRecipientPolicy,
  evaluateSmppRecipientPolicy,
} from './recipient-allowlist';
import type { SmppBindSecretSource, SmppProviderConfig } from './smpp-config';
import {
  REAL_SMPP_CLOCK,
  SMPP_MIN_SUBMIT_RESPONSE_MS,
  type SmppReceiptRecord,
  SmppSession,
  type SmppSessionClock,
  type SmppSessionEvent,
  type SmppSessionState,
} from './session';
import { registerSmppVendorTlvs, type SmppConnector } from './smpp-transport';
import { smppCommandStatusFailure } from './status-map';
import { planSmppSubmission } from './submit-plan';

export { SMPP_ADAPTER_KEY };

/**
 * R-8 (03-Dec-2026): the adapter finishes this long before the executor's own timeout. The
 * executor and the adapter are given the same `timeoutMs`; if both ran to the same instant the
 * executor's timer could win and report `TIMEOUT` (settled `outcome_unknown`) for a part the
 * adapter knows was never written. Ending first keeps the adapter's classification decisive:
 * `not_sent` stays a clean local failure, and only a written part can become unknown.
 */
export const SMPP_EXECUTOR_MARGIN_MS = 250;

/**
 * The submission timeout must leave room for the margin and for one written part's minimum
 * response time; checked when the adapter is built, so a change to either cannot silently
 * make every SMPP submission `not_sent`.
 */
export function assertSmppTimeoutRelationship(submissionTimeoutMs: number): void {
  if (
    !Number.isFinite(submissionTimeoutMs) ||
    submissionTimeoutMs <= SMPP_EXECUTOR_MARGIN_MS + SMPP_MIN_SUBMIT_RESPONSE_MS
  ) {
    throw new RangeError(
      `The provider submission timeout must exceed ${SMPP_EXECUTOR_MARGIN_MS + SMPP_MIN_SUBMIT_RESPONSE_MS} ms for SMPP`,
    );
  }
}

// Configuration types live in `smpp-config.ts` (R-2), so the deployment plane can name them
// without importing the adapter; re-exported here for existing callers.
export type { SmppBindSecretSource, SmppProviderConfig } from './smpp-config';

export interface SmppAdapterDeps {
  /** Wave 1: profiles held in memory, by provider id (D-2: no table yet). */
  readonly providers: ReadonlyMap<string, SmppProviderConfig>;
  readonly bindSecrets: SmppBindSecretSource;
  /** Resolves a receipt profile's key references to key bytes, current first. */
  readonly receiptKeys: (keyRefs: readonly string[]) => Promise<readonly Uint8Array[]>;
  readonly connector?: SmppConnector;
  readonly clock?: SmppSessionClock;
  readonly random?: () => number;
  readonly onReceipt?: (record: SmppReceiptRecord) => void;
  readonly log?: (event: SmppSessionEvent) => void;
  /** R-9: Fail-closed recipient allow-list policy (omitted = refuse all recipients). */
  readonly recipientPolicy?: SmppRecipientPolicy;
  /** Redacted informational-only `deliver_sm` diagnostic store (D-6). */
  readonly receiptDiagnostics?: SmppReceiptDiagnosticStore;
}

/** The provider has no trusted (signed HTTP) receipt profile: a configuration fault. */
export class SmppReceiptProfileUnavailable extends Error {
  constructor() {
    super('No signed HTTP receipt profile is configured for this SMPP provider');
    this.name = 'SmppReceiptProfileUnavailable';
  }
}

/** An adapter operation with no behaviour (ADR-013 PD-6), as the simulator reports it. */
export class SmppUnsupportedOperation extends Error {
  constructor(operation: string) {
    super(`${SMPP_ADAPTER_KEY}: ${operation} is not implemented`);
    this.name = 'ProviderAdapterUnsupportedOperation';
  }
}

/** A provider message id as ACC stores it: 1–65 printable ASCII characters (SMPP §5.2.23). */
const MESSAGE_ID = /^[\x21-\x7e]{1,65}$/;

export class SmppAdapter extends GuardedProviderAdapter {
  readonly adapterKey = SMPP_ADAPTER_KEY;
  readonly #deps: SmppAdapterDeps;
  readonly #providers: ReadonlyMap<string, SmppProviderConfig>;
  readonly #sessions = new Map<string, SmppSession>();
  readonly #clock: SmppSessionClock;
  /** Set by `closeAll`: no session is started afterwards (R-8 review R8-F3). */
  #closed = false;
  readonly #recipientPolicy: CompiledSmppRecipientPolicy;

  /**
   * Registers every profile's vendor TLV tags in the library's process-wide table at
   * construction (start-up), refusing any conflict before a session exists.
   */
  constructor(deps: SmppAdapterDeps) {
    super();
    this.#deps = deps;
    this.#providers = new Map(deps.providers);
    this.#clock = deps.clock ?? REAL_SMPP_CLOCK;
    this.#recipientPolicy = compileSmppRecipientPolicy(deps.recipientPolicy);
    const tags = new Set<number>();
    for (const { smpp } of this.#providers.values()) {
      tags.add(smpp.dlt.entityIdTag);
      tags.add(smpp.dlt.templateIdTag);
      if (smpp.dlt.tmChain) tags.add(smpp.dlt.tmChain.tag);
      if (smpp.clientReferenceTlvTag !== undefined) tags.add(smpp.clientReferenceTlvTag);
    }
    registerSmppVendorTlvs([...tags].sort((a, b) => a - b));
    assertSmppTimeoutRelationship(PROVIDER_SUBMISSION_DEFAULTS.TIMEOUT_MS);
    Object.freeze(this);
  }

  capabilities(): ProviderAdapterCapabilities {
    return { channels: ['sms'] };
  }

  /** Healthy while the provider's session is bound. Never opens a connection itself. */
  async healthCheck(context: ProviderAdapterContext): Promise<ProviderHealthProbe> {
    return { healthy: this.#sessions.get(context.providerId)?.state === 'bound', latencyMs: 0 };
  }

  /**
   * Starts every configured provider's session (R-8: start-up warming, by the lifecycle owner
   * only). A session is started once: a closed one is not restarted, and nothing starts after
   * `closeAll`. Returns how many sessions exist afterwards.
   */
  warmAll(): number {
    for (const providerId of this.#providers.keys()) this.#start(providerId);
    return this.#sessions.size;
  }

  /**
   * Starts one configured provider's session (the lifecycle owner and the fake-SMSC tests).
   * Never called by `submit`, which uses only a session that already exists (R-8). Returns
   * false for an unconfigured provider or after `closeAll`.
   */
  warm(providerId: string): boolean {
    return this.#start(providerId) !== null;
  }

  /** The provider's session state, or null when none exists. Read-only: no session is exposed. */
  sessionState(providerId: string): SmppSessionState | null {
    return this.#sessions.get(providerId)?.state ?? null;
  }

  #start(providerId: string): SmppSession | null {
    if (this.#closed) return null;
    const existing = this.#sessions.get(providerId);
    if (existing) return existing;
    const config = this.#providers.get(providerId);
    if (!config) return null;
    const ref = config.smpp.credentialRef;
    const session = new SmppSession({
      label: providerId,
      profile: config.smpp,
      credential: () => this.#deps.bindSecrets.resolve(ref),
      invalidateCredential: () => this.#deps.bindSecrets.invalidate(ref),
      ...(this.#deps.connector ? { connector: this.#deps.connector } : {}),
      clock: this.#clock,
      ...(this.#deps.random ? { random: this.#deps.random } : {}),
      ...(this.#deps.onReceipt || this.#deps.receiptDiagnostics
        ? {
            onReceipt: (record: SmppReceiptRecord) => {
              this.#deps.receiptDiagnostics?.recordReceipt(record);
              this.#deps.onReceipt?.(record);
            },
          }
        : {}),
      ...(this.#deps.log ? { log: this.#deps.log } : {}),
    });
    this.#sessions.set(providerId, session);
    session.start();
    return session;
  }

  /** Unbinds every session (shutdown); no session is started afterwards. */
  async closeAll(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#sessions.values()].map((s) => s.close()));
  }

  protected async submit(
    context: ProviderAdapterContext,
    submission: ProviderSubmission,
    options: AdapterSubmitOptions,
  ): Promise<ProviderSubmissionResult> {
    const started = this.#clock.now();
    // R-8: end before the executor does (see SMPP_EXECUTOR_MARGIN_MS).
    const deadline = started + options.timeoutMs - SMPP_EXECUTOR_MARGIN_MS;
    const elapsed = () => Math.max(0, Math.round(this.#clock.now() - started));
    const reject = (failure: ProviderFailure): ProviderSubmissionResult => ({
      outcome: 'rejected',
      submissionId: submission.submissionId,
      correlationId: submission.correlationId,
      failure,
      latencyMs: elapsed(),
    });

    // R-8 review (R8-F1, R2-F4): a per-call timeout that cannot hold the margin and one part's
    // minimum response time (or is not a finite number) is refused before anything is written.
    if (
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs <= SMPP_EXECUTOR_MARGIN_MS + SMPP_MIN_SUBMIT_RESPONSE_MS
    ) {
      return reject(
        local('CONFIGURATION_ERROR', 'The submission timeout is too short for SMPP submission'),
      );
    }
    if (context.channel !== 'sms') {
      return reject(local('CONFIGURATION_ERROR', 'The SMPP adapter serves the sms channel only'));
    }
    const config = this.#providers.get(context.providerId);
    if (!config) {
      return reject(
        local('CONFIGURATION_ERROR', 'No SMPP profile is configured for this provider'),
      );
    }
    const recipientCheck = evaluateSmppRecipientPolicy(this.#recipientPolicy, submission.recipient);
    if (!recipientCheck.allowed) {
      return reject(
        local('INVALID_RECIPIENT', 'Recipient is not permitted by the SMPP recipient policy'),
      );
    }
    // R-8: a submission never opens a connection. Sessions are started by the lifecycle owner
    // (`warmAll` at start-up); without one, nothing can be sent within a submission's time.
    const session = this.#sessions.get(context.providerId);
    if (!session) {
      return reject(local('PROVIDER_ERROR', 'SMPP submission not sent (not_bound)'));
    }
    const plan = planSmppSubmission({
      profile: config.smpp,
      submission,
      referenceNumber: session.nextReference(),
    });
    if (!plan.ok) return reject(local(plan.category, plan.message));

    const messageIds: string[] = [];
    for (const part of plan.parts) {
      const first = messageIds.length === 0;
      const outcome = await session.submit(part, deadline, options.signal);
      if (outcome.kind === 'not_sent') {
        // Before the first write nothing reached the provider; after it, some part did.
        return reject(
          first
            ? local('PROVIDER_ERROR', `SMPP submission not sent (${outcome.reason})`)
            : unknown('UNKNOWN', 'SMPP multipart submission partly sent', 'local'),
        );
      }
      if (outcome.kind === 'unknown') {
        return reject(
          outcome.reason === 'response_timeout'
            ? unknown('TIMEOUT', 'SMPP submit_sm response not received in time', 'local')
            : unknown('UNKNOWN', `SMPP submit_sm outcome unknown (${outcome.reason})`, 'local'),
        );
      }
      if (outcome.commandStatus !== 0) {
        if (first) {
          return reject(
            smppCommandStatusFailure(outcome.commandStatus, 'submit_sm_resp', config.smpp),
          );
        }
        // CLB-1: settled outcome_unknown; provider-cost reconciliation is a launch blocker.
        return reject(unknown('UNKNOWN', 'SMPP multipart submission partly accepted', 'provider'));
      }
      if (outcome.messageId === undefined || !MESSAGE_ID.test(outcome.messageId)) {
        return reject(
          unknown('UNKNOWN', 'SMPP submit_sm accepted without a usable message id', 'provider'),
        );
      }
      messageIds.push(outcome.messageId);
    }
    const primaryMessageId = messageIds[0]!;
    this.#deps.receiptDiagnostics?.recordAcceptedSubmission({
      providerId: context.providerId,
      submissionId: submission.submissionId,
      providerMessageId: primaryMessageId,
    });
    return {
      outcome: 'accepted',
      submissionId: submission.submissionId,
      correlationId: submission.correlationId,
      providerMessageId: primaryMessageId,
      latencyMs: elapsed(),
    };
  }

  estimateCost(): Promise<never> {
    return Promise.reject(new SmppUnsupportedOperation('estimateCost'));
  }

  checkStatus(): Promise<never> {
    return Promise.reject(new SmppUnsupportedOperation('checkStatus'));
  }

  /** The provider's signed HTTP receipt, verified over the exact raw bytes (W1-5, D-5). */
  async verifyWebhook(
    context: ProviderAdapterContext,
    request: RawWebhookRequest,
  ): Promise<WebhookVerification> {
    const receipts = this.#providers.get(context.providerId)?.receipts;
    if (!receipts) throw new SmppReceiptProfileUnavailable();
    const keys = await this.#deps.receiptKeys(receipts.signature.keyRefs);
    return verifyHttpReceipt(receipts, keys, request);
  }

  /** Pure: the verified body's elements; each requires the echoed client reference (H-1). */
  parseWebhook(context: ProviderAdapterContext, verified: VerifiedWebhook): ParsedWebhookRequest {
    const receipts = this.#providers.get(context.providerId)?.receipts;
    if (!receipts) throw new SmppReceiptProfileUnavailable();
    return parseHttpReceipt(receipts, verified);
  }
}

function local(category: ProviderFailureCategory, message: string): ProviderFailure {
  return {
    category,
    retryable: RETRYABLE_FAILURE_CATEGORIES.includes(category),
    providerCode: null,
    message,
    origin: 'local',
  };
}

/** An ambiguous outcome: settled `outcome_unknown` by the dispatcher, never resubmitted. */
function unknown(
  category: 'TIMEOUT' | 'UNKNOWN',
  message: string,
  origin: ProviderFailure['origin'],
): ProviderFailure {
  return {
    category,
    retryable: RETRYABLE_FAILURE_CATEGORIES.includes(category),
    providerCode: null,
    message,
    origin,
  };
}
