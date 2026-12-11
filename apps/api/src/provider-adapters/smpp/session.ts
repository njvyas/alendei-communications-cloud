/**
 * SMS Release 1 Wave 1 (W1-6) — the ACC-owned SMPP session manager.
 *
 * One `SmppSession` holds one bound connection to one SMSC (one provider profile) and owns
 * everything the library is not trusted with (owner decision D-3, 27-Nov-2026):
 *
 *  - Binding: transceiver or transmitter, with the bind password resolved by the secrets module
 *    at each bind (`credential()`; a narrow ADR-017 deviation, see `smpp.adapter.ts`), revealed
 *    only into the bind request and never kept. A
 *    password that does not fit SMPP (at most 8 printable ASCII characters, §4.1.1) is refused
 *    locally; a refused bind drops the cached credential (`invalidateCredential`).
 *  - Keepalive: enquire_link every `enquireLinkIntervalSeconds`; an unanswered one drops the
 *    connection, which reconnects.
 *  - Reconnect: exponential backoff from `reconnect.initialDelayMs` doubling to `maxDelayMs`, with
 *    jitter (half fixed, half random), reset after a successful bind.
 *  - Send window (`windowSize` requests in flight), rate limit (token bucket at
 *    `throughputPerSecond`) and throttling (an ESME_RTHROTTLED or ESME_RMSGQFUL response pauses
 *    new submissions, with the same backoff curve, until a submission succeeds).
 *  - No resubmission, ever: a request whose response did not arrive (timeout, dropped
 *    connection, write error) is reported `unknown` and left alone — the dispatcher settles it
 *    `outcome_unknown` (ADR-014 D16). A request that was never written is `not_sent`.
 *  - Receipts: every deliver_sm receipt is acknowledged and parsed by the informational parser
 *    (owner decision D-6); the result goes to `onReceipt` for recording, never to the delivery
 *    writer. A deliver_sm that is not a receipt (mobile-originated: outside the transactional
 *    scope, D-4) is answered ESME_RX_P_APPN so the SMSC does not treat it as delivered.
 *
 * Log events carry codes and counts only — never the password, recipient, text or PDUs.
 */
import {
  parseSmppDeliveryReceipt,
  type SmppInformationalReceipt,
  type SmppReceiptRefusal,
} from './dlr-text';
import type { SmppProfile } from './profile';
import { formatCommandStatus } from './status-map';
import type { SmppSubmitSm } from './submit-plan';
import {
  SMPP_LIBRARY_CONNECTOR,
  SmppConnectError,
  type SmppConnection,
  type SmppConnector,
  type SmppInboundDeliverSm,
  type SmppRequestOutcome,
} from './smpp-transport';

export const SMPP_STATUS = {
  ESME_ROK: 0x00,
  ESME_RMSGQFUL: 0x14,
  ESME_RTHROTTLED: 0x58,
  ESME_RX_P_APPN: 0x65,
} as const;

/**
 * R-8 (03-Dec-2026): the least response time a submit_sm must have left when it is written. A
 * part is never written later than `deadline - SMPP_MIN_SUBMIT_RESPONSE_MS`: a write so late
 * that its response could not arrive in time would turn a request that need not have been sent
 * into an unknown outcome. Past that point the part is `not_sent` (nothing reached the SMSC).
 */
export const SMPP_MIN_SUBMIT_RESPONSE_MS = 500;

/** SMPP v3.4 §4.1.1: password is a C-Octet String of at most 9 octets including the NUL. */
const BIND_PASSWORD = /^[\x20-\x7e]{1,8}$/;

export interface SmppSessionClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const REAL_SMPP_CLOCK: SmppSessionClock = Object.freeze({
  now: () => performance.now(),
  setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
  clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout),
});

/** What the session needs to bind: a revealable value, nothing more. */
export interface SmppBindSecret {
  reveal(): string;
}

export type SmppSessionState = 'idle' | 'connecting' | 'binding' | 'bound' | 'backoff' | 'closed';

export type SmppSessionEventName =
  | 'connecting'
  | 'connect_failed'
  | 'bound'
  | 'bind_refused'
  | 'bind_unanswered'
  | 'bind_secret_unavailable'
  | 'bind_secret_unusable'
  | 'disconnected'
  | 'backoff'
  | 'enquire_link_failed'
  | 'throttled'
  | 'fault'
  | 'closed';

/** A log event: codes and counts only. */
export interface SmppSessionEvent {
  readonly event: SmppSessionEventName;
  readonly session: string;
  readonly attempt?: number;
  readonly delayMs?: number;
  readonly commandStatus?: string;
  readonly code?: string;
}

/** One recorded deliver_sm, informational only (D-6). Carries no content and no recipient. */
export type SmppReceiptRecord =
  | {
      readonly session: string;
      readonly trust: 'informational_only';
      readonly outcome: 'parsed';
      readonly receipt: SmppInformationalReceipt;
    }
  | {
      readonly session: string;
      readonly trust: 'informational_only';
      readonly outcome: 'refused';
      readonly reason: SmppReceiptRefusal;
    };

export interface SmppSessionDeps {
  /** A label for logs and records (the provider id); never a credential. */
  readonly label: string;
  readonly profile: SmppProfile;
  readonly credential: () => Promise<SmppBindSecret>;
  readonly invalidateCredential: () => void;
  readonly connector?: SmppConnector;
  readonly clock?: SmppSessionClock;
  /** A number in [0, 1) for backoff jitter. */
  readonly random?: () => number;
  readonly onReceipt?: (record: SmppReceiptRecord) => void;
  readonly log?: (event: SmppSessionEvent) => void;
  /** The SMSC's receipt date offset from UTC, in minutes (default 0). */
  readonly receiptDateUtcOffsetMinutes?: number;
}

export type SmppSubmitOutcome =
  | { readonly kind: 'response'; readonly commandStatus: number; readonly messageId?: string }
  | {
      readonly kind: 'not_sent';
      readonly reason: 'not_bound' | 'deadline' | 'aborted' | 'closed' | 'refused_locally';
    }
  | {
      readonly kind: 'unknown';
      readonly reason: 'response_timeout' | 'session_closed' | 'write_error';
    };

export class SmppSession {
  readonly #d: Required<SmppSessionDeps>;
  #state: SmppSessionState = 'idle';
  #connection: SmppConnection | null = null;
  #attempt = 0;
  #inFlight = 0;
  #tokens: number;
  #tokensAt: number;
  #pausedUntil = 0;
  #throttleStreak = 0;
  #reference = 0;
  #waiters = new Set<() => void>();
  #sleepCancel: (() => void) | null = null;
  #enquireTimer: unknown = null;
  #running: Promise<void> | null = null;

  constructor(deps: SmppSessionDeps) {
    this.#d = {
      connector: SMPP_LIBRARY_CONNECTOR,
      clock: REAL_SMPP_CLOCK,
      random: Math.random,
      onReceipt: () => undefined,
      log: () => undefined,
      receiptDateUtcOffsetMinutes: 0,
      ...deps,
    };
    this.#tokens = deps.profile.throughputPerSecond;
    this.#tokensAt = this.#d.clock.now();
  }

  get state(): SmppSessionState {
    return this.#state;
  }

  /** Requests in flight now (for tests and health). */
  get inFlight(): number {
    return this.#inFlight;
  }

  /** Starts connecting and binding, in the background. Idempotent. */
  start(): void {
    if (this.#running || this.#state === 'closed') return;
    this.#running = this.#run();
  }

  /** The next concatenation reference: 0–255 for `udh`, 0–65535 for `sar`. */
  nextReference(): number {
    const modulus = this.#d.profile.concatenation === 'sar' ? 0x10000 : 0x100;
    const value = this.#reference % modulus;
    this.#reference = (this.#reference + 1) % modulus;
    return value;
  }

  /**
   * Submits one planned part, waiting (on the session clock) for a bound connection, a window
   * slot, a rate token and the end of any throttling pause — but never writing it later than
   * `deadline - SMPP_MIN_SUBMIT_RESPONSE_MS` (R-8): a part that cannot be written by then is
   * `not_sent`. Its response is awaited until `deadline` at the latest. Never resends.
   */
  async submit(
    part: SmppSubmitSm,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<SmppSubmitOutcome> {
    const clock = this.#d.clock;
    for (;;) {
      if (this.#state === 'closed') return { kind: 'not_sent', reason: 'closed' };
      if (signal?.aborted) return { kind: 'not_sent', reason: 'aborted' };
      const now = clock.now();
      const writeBy = deadline - SMPP_MIN_SUBMIT_RESPONSE_MS;
      // A non-finite deadline fails closed (R8-F1): NaN would otherwise never compare as late.
      if (!Number.isFinite(writeBy) || now >= writeBy) {
        return { kind: 'not_sent', reason: this.#state === 'bound' ? 'deadline' : 'not_bound' };
      }
      this.#refill(now);
      const connection = this.#connection;
      if (
        this.#state === 'bound' &&
        connection &&
        now >= this.#pausedUntil &&
        this.#inFlight < this.#d.profile.windowSize &&
        this.#tokens >= 1
      ) {
        this.#tokens -= 1;
        this.#inFlight += 1;
        let outcome: SmppRequestOutcome;
        try {
          const budget = Math.min(deadline - now, this.#d.profile.responseTimeoutMs);
          outcome = await connection.submitSm(part, budget);
        } finally {
          this.#inFlight -= 1;
          this.#wake();
        }
        if (outcome.kind === 'not_sent') return { kind: 'not_sent', reason: 'refused_locally' };
        if (outcome.kind === 'response') this.#afterResponse(outcome.commandStatus);
        return outcome;
      }
      // Wait for a change, a token, the end of a pause, or the last moment to write.
      let wait = writeBy - now;
      if (this.#tokens < 1) {
        wait = Math.min(
          wait,
          Math.ceil((1 - this.#tokens) * (1000 / this.#d.profile.throughputPerSecond)),
        );
      }
      if (this.#pausedUntil > now) wait = Math.min(wait, this.#pausedUntil - now);
      await this.#waitForChange(Math.max(1, wait), signal);
    }
  }

  /** Unbinds and stops; in-flight requests settle `unknown` if their responses never come. */
  async close(): Promise<void> {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#stopEnquireLink();
    this.#sleepCancel?.();
    const connection = this.#connection;
    this.#connection = null;
    if (connection && !connection.closed) {
      await connection.unbind(this.#d.profile.responseTimeoutMs);
    }
    this.#wake();
    await this.#running;
    this.#log({ event: 'closed' });
  }

  // --- internals

  /** Read through a call: `close()` changes the state while this code awaits. */
  #isClosed(): boolean {
    return this.#state === 'closed';
  }

  async #run(): Promise<void> {
    const { profile } = this.#d;
    while (!this.#isClosed()) {
      this.#state = 'connecting';
      this.#log({ event: 'connecting', attempt: this.#attempt });
      let closedSignal!: () => void;
      const disconnected = new Promise<void>((resolve) => (closedSignal = resolve));
      let connection: SmppConnection;
      try {
        connection = await this.#d.connector.connect(
          {
            host: profile.host,
            port: profile.port,
            transport: profile.transport,
            connectTimeoutMs: profile.responseTimeoutMs,
          },
          {
            onDeliverSm: (pdu) => this.#onDeliverSm(pdu),
            onClose: () => closedSignal(),
            onFault: (code) => this.#log({ event: 'fault', code }),
          },
        );
      } catch (e) {
        this.#log({
          event: 'connect_failed',
          code: e instanceof SmppConnectError ? e.code : 'error',
        });
        await this.#backoff();
        continue;
      }
      if (this.#isClosed()) {
        connection.destroy();
        break;
      }
      this.#connection = connection;
      this.#state = 'binding';

      const bound = await this.#bind(connection);
      // close() may have run while the bind was in flight: never overwrite `closed` with
      // `bound`, or the closed connection would be taken for a drop and reconnected.
      if (this.#isClosed()) {
        if (this.#connection === connection) this.#connection = null;
        connection.destroy();
        break;
      }
      if (!bound) {
        this.#connection = null;
        connection.destroy();
        await this.#backoff();
        continue;
      }
      this.#attempt = 0;
      this.#state = 'bound';
      this.#log({ event: 'bound' });
      this.#startEnquireLink(connection);
      this.#wake();

      await disconnected;
      this.#stopEnquireLink();
      if (this.#connection === connection) this.#connection = null;
      if (this.#isClosed()) break;
      this.#log({ event: 'disconnected' });
      this.#wake();
      await this.#backoff();
    }
  }

  async #bind(connection: SmppConnection): Promise<boolean> {
    const { profile } = this.#d;
    let secret: SmppBindSecret;
    try {
      secret = await this.#d.credential();
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      this.#log({
        event: 'bind_secret_unavailable',
        code: typeof code === 'string' ? code : 'error',
      });
      return false;
    }
    let outcome: SmppRequestOutcome;
    {
      // The revealed value lives only in this block and the bind PDU.
      const password = secret.reveal();
      if (!BIND_PASSWORD.test(password)) {
        this.#log({ event: 'bind_secret_unusable' });
        this.#d.invalidateCredential();
        return false;
      }
      outcome = await connection.bind(
        {
          mode: profile.bindMode,
          systemId: profile.systemId,
          password,
          systemType: profile.systemType,
        },
        profile.responseTimeoutMs,
      );
    }
    if (outcome.kind !== 'response') {
      this.#log({
        event: 'bind_unanswered',
        code: outcome.kind === 'unknown' ? outcome.reason : 'not_sent',
      });
      return false;
    }
    if (outcome.commandStatus !== SMPP_STATUS.ESME_ROK) {
      this.#log({
        event: 'bind_refused',
        commandStatus: formatCommandStatus(outcome.commandStatus),
      });
      this.#d.invalidateCredential();
      return false;
    }
    return true;
  }

  #startEnquireLink(connection: SmppConnection): void {
    const { profile, clock } = this.#d;
    const tick = () => {
      this.#enquireTimer = null;
      if (this.#state !== 'bound' || this.#connection !== connection) return;
      void connection.enquireLink(profile.responseTimeoutMs).then((outcome) => {
        if (this.#state !== 'bound' || this.#connection !== connection) return;
        if (outcome.kind === 'response' && outcome.commandStatus === SMPP_STATUS.ESME_ROK) {
          this.#enquireTimer = clock.setTimeout(tick, profile.enquireLinkIntervalSeconds * 1000);
          return;
        }
        this.#log({
          event: 'enquire_link_failed',
          code: outcome.kind === 'unknown' ? outcome.reason : outcome.kind,
        });
        // No new submission may use a link that failed its keepalive.
        if (this.#connection === connection) this.#connection = null;
        connection.destroy();
      });
    };
    this.#enquireTimer = clock.setTimeout(tick, profile.enquireLinkIntervalSeconds * 1000);
  }

  #stopEnquireLink(): void {
    if (this.#enquireTimer !== null) this.#d.clock.clearTimeout(this.#enquireTimer);
    this.#enquireTimer = null;
  }

  #delay(attempt: number): number {
    const { initialDelayMs, maxDelayMs } = this.#d.profile.reconnect;
    const base = Math.min(maxDelayMs, initialDelayMs * 2 ** Math.min(attempt, 30));
    return Math.round(base / 2 + this.#d.random() * (base / 2));
  }

  async #backoff(): Promise<void> {
    if (this.#state === 'closed') return;
    this.#state = 'backoff';
    const delayMs = this.#delay(this.#attempt);
    this.#attempt += 1;
    this.#log({ event: 'backoff', attempt: this.#attempt, delayMs });
    await new Promise<void>((resolve) => {
      const handle = this.#d.clock.setTimeout(done, delayMs);
      const clock = this.#d.clock;
      this.#sleepCancel = done;
      function done() {
        clock.clearTimeout(handle);
        resolve();
      }
    });
    this.#sleepCancel = null;
  }

  #afterResponse(commandStatus: number): void {
    if (
      commandStatus === SMPP_STATUS.ESME_RTHROTTLED ||
      commandStatus === SMPP_STATUS.ESME_RMSGQFUL
    ) {
      const pauseMs = this.#delay(this.#throttleStreak);
      this.#throttleStreak += 1;
      this.#pausedUntil = this.#d.clock.now() + pauseMs;
      this.#log({
        event: 'throttled',
        commandStatus: formatCommandStatus(commandStatus),
        delayMs: pauseMs,
      });
    } else if (commandStatus === SMPP_STATUS.ESME_ROK) {
      this.#throttleStreak = 0;
    }
  }

  #refill(now: number): void {
    const rate = this.#d.profile.throughputPerSecond;
    this.#tokens = Math.min(rate, this.#tokens + ((now - this.#tokensAt) * rate) / 1000);
    this.#tokensAt = now;
  }

  #waitForChange(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const clock = this.#d.clock;
      const done = () => {
        clock.clearTimeout(handle);
        this.#waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const handle = clock.setTimeout(done, ms);
      this.#waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }

  #onDeliverSm(pdu: SmppInboundDeliverSm): number {
    const result = parseSmppDeliveryReceipt(pdu, {
      messageIdFormat: this.#d.profile.receiptMessageIdFormat,
      dateUtcOffsetMinutes: this.#d.receiptDateUtcOffsetMinutes,
    });
    const session = this.#d.label;
    if (!result.ok && result.reason === 'not_a_receipt') {
      this.#record({
        session,
        trust: 'informational_only',
        outcome: 'refused',
        reason: 'not_a_receipt',
      });
      return SMPP_STATUS.ESME_RX_P_APPN;
    }
    this.#record(
      result.ok
        ? { session, trust: 'informational_only', outcome: 'parsed', receipt: result.receipt }
        : { session, trust: 'informational_only', outcome: 'refused', reason: result.reason },
    );
    return SMPP_STATUS.ESME_ROK;
  }

  #record(record: SmppReceiptRecord): void {
    try {
      this.#d.onReceipt(record);
    } catch {
      this.#log({ event: 'fault', code: 'receipt_sink' });
    }
  }

  #log(event: Omit<SmppSessionEvent, 'session'>): void {
    try {
      this.#d.log({ session: this.#d.label, ...event });
    } catch {
      // A failing log sink never breaks the session.
    }
  }
}
