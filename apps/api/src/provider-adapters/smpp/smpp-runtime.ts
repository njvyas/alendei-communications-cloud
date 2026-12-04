/**
 * R-2 / R-8 / R-3(b) (CTO authorisation 03-Dec-2026) — what `ProviderAdaptersModule` needs to
 * build the SMPP adapter, and the lifecycle that starts and stops its sessions.
 *
 *  - `SMPP_RUNTIME` is supplied by the deployment plane (`provider-runtime/smpp-runtime.module.ts`),
 *    which reads the configuration document and holds the secrets port. Provider code receives
 *    only this token: the profiles (references, no secrets) and the credential source.
 *  - `SmppLifecycle` (R-8) starts every configured session at application bootstrap, only when
 *    SMPP is enabled AND this instance runs the dispatch worker, and unbinds them all at
 *    shutdown (after the worker has stopped). It holds two closures, never the adapter, so
 *    nothing reachable through the container can hand out an adapter (ADR-015 R-13).
 *  - `smppReceiptEvidence` (R-3(b)) turns an informational deliver_sm receipt into a structured
 *    log record for correlation with `message_attempts.provider_message_id`. It never reaches
 *    the delivery writer or billing (D-6) and carries no recipient and no message text.
 */
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';

import type { SmppReceiptRecord, SmppSessionEvent } from './session';
import type { SmppBindSecretSource, SmppProviderConfig } from './smpp-config';

export const SMPP_RUNTIME = Symbol('SMPP_RUNTIME');

export interface SmppRuntime {
  /** `SMPP_ADAPTER_ENABLED`. Off: no profiles, no sessions, every SMPP submission refused. */
  readonly enabled: boolean;
  /** Start sessions at bootstrap: enabled and this instance runs the dispatch worker. */
  readonly warmOnStart: boolean;
  readonly providers: ReadonlyMap<string, SmppProviderConfig>;
  readonly bindSecrets: SmppBindSecretSource;
}

/** A disabled runtime: nothing configured, and a credential source that never resolves. */
export const DISABLED_SMPP_RUNTIME: SmppRuntime = Object.freeze({
  enabled: false,
  warmOnStart: false,
  providers: new Map<string, SmppProviderConfig>(),
  bindSecrets: Object.freeze({
    resolve: () => Promise.reject(new Error('SMPP is disabled on this instance')),
    invalidate: () => undefined,
  }),
});

/** Starts the SMPP sessions at bootstrap and closes them at shutdown (R-8). */
@Injectable()
export class SmppLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly #logger = new Logger('SmppLifecycle');
  #warm: (() => number) | null = null;
  #close: (() => Promise<void>) | null = null;
  #shouldWarm = false;

  /** Called once, by the factory that builds the adapter. */
  attach(warm: () => number, close: () => Promise<void>, shouldWarm: boolean): void {
    if (this.#warm || this.#close) throw new Error('SmppLifecycle is already attached');
    this.#warm = warm;
    this.#close = close;
    this.#shouldWarm = shouldWarm;
  }

  onApplicationBootstrap(): void {
    if (!this.#warm || !this.#shouldWarm) {
      this.#logger.log('SMPP sessions are not started on this instance');
      return;
    }
    const sessions = this.#warm();
    this.#logger.log({ msg: 'SMPP sessions starting', sessions });
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.#close) await this.#close();
  }
}

/** Session events as structured log records: codes and counts only (they carry nothing else). */
export function smppSessionLog(logger: Pick<Logger, 'log' | 'warn'>) {
  return (event: SmppSessionEvent): void => {
    const entry = { msg: `smpp session ${event.event}`, ...event, providerId: event.session };
    if (['bound', 'connecting', 'closed', 'backoff'].includes(event.event)) logger.log(entry);
    else logger.warn(entry);
  };
}

/**
 * R-3(b): an informational receipt as test evidence. Correlates by `providerMessageId` (the id
 * ACC stored from submit_sm_resp). Explicitly NOT a delivery status: `trust` says so.
 */
export function smppReceiptEvidence(logger: Pick<Logger, 'log'>) {
  return (record: SmppReceiptRecord): void => {
    const base = {
      msg: 'smpp informational receipt',
      evidence: 'smpp_receipt_informational',
      trust: record.trust,
      providerId: record.session,
      outcome: record.outcome,
    };
    if (record.outcome === 'refused') {
      logger.log({ ...base, reason: record.reason });
      return;
    }
    const r = record.receipt;
    logger.log({
      ...base,
      providerMessageId: r.providerMessageId,
      stat: r.stat,
      observedKind: r.observedKind,
      ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
      ...(r.submitted !== undefined ? { submitted: r.submitted } : {}),
      ...(r.delivered !== undefined ? { delivered: r.delivered } : {}),
      ...(r.submitDate !== undefined ? { submitDate: r.submitDate } : {}),
      ...(r.doneDate !== undefined ? { doneDate: r.doneDate } : {}),
    });
  };
}
