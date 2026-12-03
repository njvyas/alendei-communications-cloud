import { parseSmppDeliveryReceipt } from './dlr-text';
import { createDiagnosticReceiptHandler, SmppReceiptDiagnosticStore } from './receipt-diagnostics';
import type { SmppReceiptRecord } from './session';

describe('SmppReceiptDiagnosticStore (D-6 informational-only receipt persistence)', () => {
  const PROVIDER = '01900000-0000-7000-8000-0000000000a1';

  it('correlates deliver_sm receipts (including hex/decimal conversion) without keeping PII or content', () => {
    const persisted: unknown[] = [];
    const store = new SmppReceiptDiagnosticStore({
      now: () => new Date('2026-12-03T10:00:00.000Z'),
      onPersist: (entry) => persisted.push(entry),
    });
    const handler = createDiagnosticReceiptHandler(store);

    // submit_sm_resp returned decimal '16909060' (hex '01020304')
    store.recordAcceptedSubmission({
      providerId: PROVIDER,
      submissionId: '01900000-0000-7000-8000-000000000001',
      providerMessageId: '16909060',
    });

    const parsed = parseSmppDeliveryReceipt(
      {
        esmClass: 0x04,
        shortMessage: Buffer.from(
          'id:01020304 sub:001 dlvrd:001 submit date:2612031000 done date:2612031001 stat:DELIVRD err:000 text:+919800000123 secret text',
        ),
        messageState: 2,
      },
      { messageIdFormat: 'hex_to_decimal' },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const record: SmppReceiptRecord = {
      session: PROVIDER,
      trust: 'informational_only',
      outcome: 'parsed',
      receipt: parsed.receipt,
    };
    handler(record);
    // Duplicate receipt
    handler(record);

    const entries = store.entries();
    expect(entries).toHaveLength(2);
    expect(persisted).toHaveLength(2);

    expect(entries[0]).toMatchObject({
      trust: 'informational_only',
      correlationStatus: 'matched',
      matchedSubmissionId: '01900000-0000-7000-8000-000000000001',
      providerMessageId: '16909060',
      stat: 'DELIVRD',
      observedKind: 'delivered',
      duplicateCount: 0,
    });
    expect(entries[1]).toMatchObject({
      trust: 'informational_only',
      correlationStatus: 'duplicate_observed',
      matchedSubmissionId: '01900000-0000-7000-8000-000000000001',
      duplicateCount: 1,
    });

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('9800000123');
    expect(serialized).not.toContain('secret text');
    expect(entries[0]).not.toHaveProperty('kind');
  });

  it('tracks unmatched and refused receipts separately and enforces bounded size', () => {
    const store = new SmppReceiptDiagnosticStore({ maxEntries: 2 });
    store.recordReceipt({
      session: PROVIDER,
      trust: 'informational_only',
      outcome: 'parsed',
      receipt: {
        trust: 'informational_only',
        providerMessageId: 'unknown-msg-id',
        stat: 'UNDELIV',
        observedKind: 'undelivered',
        errorCode: '027',
      },
    });
    store.recordReceipt({
      session: PROVIDER,
      trust: 'informational_only',
      outcome: 'refused',
      reason: 'inconsistent',
    });
    store.recordReceipt({
      session: PROVIDER,
      trust: 'informational_only',
      outcome: 'refused',
      reason: 'missing_id',
    });

    const entries = store.entries();
    expect(entries).toHaveLength(2);
    expect(entries[0]!.refusalReason).toBe('inconsistent');
    expect(entries[1]!.refusalReason).toBe('missing_id');
  });
});
