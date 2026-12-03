/**
 * SMS Release 1 Security Remediation — redacted SMPP deliver_sm diagnostic store.
 *
 * Owner decisions D-6 and H-1: SMPP deliver_sm receipts are INFORMATIONAL ONLY.
 * They MUST NEVER update `messages.delivery_status`, `message_attempts.delivery_status`,
 * `webhook_events`, or billing evidence. Trusted delivery state transitions arrive exclusively
 * through authenticated HTTP callbacks (`verifyWebhook` -> `parseWebhook` -> `acc_delivery`).
 *
 * This module provides bounded, append-only redacted diagnostic persistence & correlation
 * against recorded `submit_sm_resp` provider message IDs so operators can audit SMPP carrier
 * receipts (matched, unmatched, delayed, duplicate, or refused) without retaining PII, text
 * excerpts, or credential material.
 */
import type { NormalizedDeliveryEventKind } from '@acc/contracts';

import type { SmppReceiptRefusal } from './dlr-text';
import type { SmppReceiptRecord } from './session';

export const SMPP_RECEIPT_DIAGNOSTIC_DEFAULT_MAX_ENTRIES = 10_000;

export type SmppReceiptCorrelationStatus =
  'matched' | 'unmatched' | 'duplicate_observed' | 'refused';

export interface SmppAcceptedSubmissionRef {
  readonly providerId: string;
  readonly submissionId: string;
  readonly providerMessageId: string;
  readonly recordedAt: string;
}

export interface SmppReceiptDiagnosticEntry {
  readonly sequence: number;
  readonly recordedAt: string;
  readonly trust: 'informational_only';
  readonly providerId: string;
  readonly correlationStatus: SmppReceiptCorrelationStatus;
  readonly matchedSubmissionId: string | null;
  readonly duplicateCount: number;
  readonly providerMessageId?: string;
  readonly stat?: string;
  readonly observedKind?: NormalizedDeliveryEventKind;
  readonly errorCode?: string;
  readonly submitted?: number;
  readonly delivered?: number;
  readonly submitDate?: string;
  readonly doneDate?: string;
  readonly refusalReason?: SmppReceiptRefusal;
}

export interface SmppReceiptDiagnosticStoreOptions {
  readonly now?: () => Date;
  readonly maxEntries?: number;
  readonly onPersist?: (entry: SmppReceiptDiagnosticEntry) => void;
}

/**
 * Bounded, append-only in-memory store with optional external sink (`onPersist`) for redacted
 * informational SMPP `deliver_sm` diagnostics. Strictly carries no recipient, text, or secrets.
 */
export class SmppReceiptDiagnosticStore {
  readonly #now: () => Date;
  readonly #maxEntries: number;
  readonly #onPersist: ((entry: SmppReceiptDiagnosticEntry) => void) | undefined;
  readonly #submissions = new Map<string, SmppAcceptedSubmissionRef>();
  readonly #seenReceipts = new Map<string, SmppReceiptDiagnosticEntry>();
  readonly #entries: SmppReceiptDiagnosticEntry[] = [];
  #seq = 0;

  constructor(options: SmppReceiptDiagnosticStoreOptions = {}) {
    const max = options.maxEntries ?? SMPP_RECEIPT_DIAGNOSTIC_DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(max) || max < 1 || max > 100_000) {
      throw new RangeError('maxEntries must be an integer between 1 and 100000');
    }
    this.#now = options.now ?? (() => new Date());
    this.#maxEntries = max;
    this.#onPersist = options.onPersist;
  }

  /** Registers an accepted SMPP submission id ↔ `submit_sm_resp.message_id` for read-only correlation. */
  recordAcceptedSubmission(input: {
    readonly providerId: string;
    readonly submissionId: string;
    readonly providerMessageId: string;
  }): void {
    const key = submissionKey(input.providerId, input.providerMessageId);
    if (this.#submissions.has(key)) return;
    if (this.#submissions.size >= this.#maxEntries) {
      const oldest = this.#submissions.keys().next().value;
      if (oldest !== undefined) this.#submissions.delete(oldest);
    }
    this.#submissions.set(
      key,
      Object.freeze({
        providerId: input.providerId,
        submissionId: input.submissionId,
        providerMessageId: input.providerMessageId,
        recordedAt: this.#now().toISOString(),
      }),
    );
  }

  /** Records one informational `deliver_sm` outcome from `SmppSession.onReceipt`. */
  recordReceipt(record: SmppReceiptRecord): SmppReceiptDiagnosticEntry {
    if (record.trust !== 'informational_only') {
      throw new Error('Only informational_only SMPP receipts may be stored in diagnostics');
    }
    const recordedAt = this.#now().toISOString();
    if (record.outcome === 'refused') {
      const entry = Object.freeze({
        sequence: ++this.#seq,
        recordedAt,
        trust: 'informational_only' as const,
        providerId: record.session,
        correlationStatus: 'refused' as const,
        matchedSubmissionId: null,
        duplicateCount: 0,
        refusalReason: record.reason,
      });
      this.#append(entry);
      return entry;
    }

    const r = record.receipt;
    if (r.trust !== 'informational_only') {
      throw new Error('Only informational_only receipt payloads are accepted');
    }
    const dedupeKey = [
      record.session,
      r.providerMessageId,
      r.stat,
      r.doneDate ?? '',
      r.errorCode ?? '',
    ].join('|');
    const existing = this.#seenReceipts.get(dedupeKey);
    if (existing) {
      const entry = Object.freeze({
        sequence: ++this.#seq,
        recordedAt,
        trust: 'informational_only' as const,
        providerId: record.session,
        correlationStatus: 'duplicate_observed' as const,
        matchedSubmissionId: existing.matchedSubmissionId,
        duplicateCount: existing.duplicateCount + 1,
        providerMessageId: r.providerMessageId,
        stat: r.stat,
        observedKind: r.observedKind,
        ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
        ...(r.submitted !== undefined ? { submitted: r.submitted } : {}),
        ...(r.delivered !== undefined ? { delivered: r.delivered } : {}),
        ...(r.submitDate !== undefined ? { submitDate: r.submitDate } : {}),
        ...(r.doneDate !== undefined ? { doneDate: r.doneDate } : {}),
      });
      this.#seenReceipts.set(dedupeKey, entry);
      this.#append(entry);
      return entry;
    }

    const matched = this.#submissions.get(submissionKey(record.session, r.providerMessageId));
    const entry = Object.freeze({
      sequence: ++this.#seq,
      recordedAt,
      trust: 'informational_only' as const,
      providerId: record.session,
      correlationStatus: matched ? ('matched' as const) : ('unmatched' as const),
      matchedSubmissionId: matched?.submissionId ?? null,
      duplicateCount: 0,
      providerMessageId: r.providerMessageId,
      stat: r.stat,
      observedKind: r.observedKind,
      ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
      ...(r.submitted !== undefined ? { submitted: r.submitted } : {}),
      ...(r.delivered !== undefined ? { delivered: r.delivered } : {}),
      ...(r.submitDate !== undefined ? { submitDate: r.submitDate } : {}),
      ...(r.doneDate !== undefined ? { doneDate: r.doneDate } : {}),
    });
    if (this.#seenReceipts.size >= this.#maxEntries) {
      const oldest = this.#seenReceipts.keys().next().value;
      if (oldest !== undefined) this.#seenReceipts.delete(oldest);
    }
    this.#seenReceipts.set(dedupeKey, entry);
    this.#append(entry);
    return entry;
  }

  entries(): readonly SmppReceiptDiagnosticEntry[] {
    return [...this.#entries];
  }

  #append(entry: SmppReceiptDiagnosticEntry): void {
    if (this.#entries.length >= this.#maxEntries) {
      this.#entries.shift();
    }
    this.#entries.push(entry);
    try {
      this.#onPersist?.(entry);
    } catch {
      // Diagnostic persistence failure never crashes or blocks the SMPP session.
    }
  }
}

function submissionKey(providerId: string, providerMessageId: string): string {
  return `${providerId}\n${providerMessageId}`;
}

export function createDiagnosticReceiptHandler(
  store: SmppReceiptDiagnosticStore,
): (record: SmppReceiptRecord) => void {
  return (record: SmppReceiptRecord) => {
    store.recordReceipt(record);
  };
}
