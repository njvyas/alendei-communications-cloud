import type { NormalizedDeliveryEvent } from '@acc/contracts';

import { normaliseId, parseSmppDeliveryReceipt, type SmppInformationalReceipt } from './dlr-text';

/** W1-4: deliver_sm receipt parsing — informational only (D-6). */
const bytes = (s: string) => Uint8Array.from(Buffer.from(s, 'latin1'));
const RECEIPT =
  'id:1a2b3c sub:001 dlvrd:001 submit date:2611271030 done date:2611271031 stat:DELIVRD err:000 text:Your OTP is 123456';
const AS_IS = { messageIdFormat: 'as_is' } as const;

const parse = (text: string, extra: object = {}, options: object = AS_IS) =>
  parseSmppDeliveryReceipt(
    { esmClass: 0x04, shortMessage: bytes(text), ...extra },
    options as never,
  );

describe('parseSmppDeliveryReceipt (W1-4)', () => {
  it('parses a standard receipt and drops the content excerpt', () => {
    const r = parse(RECEIPT);
    expect(r).toEqual({
      ok: true,
      receipt: {
        trust: 'informational_only',
        providerMessageId: '1a2b3c',
        stat: 'DELIVRD',
        observedKind: 'delivered',
        errorCode: '000',
        submitted: 1,
        delivered: 1,
        submitDate: '2026-11-27T10:30:00.000Z',
        doneDate: '2026-11-27T10:31:00.000Z',
      },
    });
    expect(JSON.stringify(r)).not.toContain('OTP');
    expect(JSON.stringify(r)).not.toContain('123456');
  });

  it('cannot be used as a trusted delivery event (no kind field; informational marker)', () => {
    const r = parse(RECEIPT);
    if (!r.ok) throw new Error('expected ok');
    const receipt: SmppInformationalReceipt = r.receipt;
    // @ts-expect-error an informational receipt is not a NormalizedDeliveryEvent (D-6).
    const event: NormalizedDeliveryEvent = receipt;
    expect(event).not.toHaveProperty('kind');
    expect(receipt.trust).toBe('informational_only');
  });

  it('applies the SMSC date offset (IST receipts to UTC) and accepts seconds', () => {
    const r = parse(
      'id:9 stat:UNDELIV err:034 done date:261127103045',
      {},
      { ...AS_IS, dateUtcOffsetMinutes: 330 },
    );
    expect(r).toMatchObject({
      ok: true,
      receipt: {
        doneDate: '2026-11-27T05:00:45.000Z',
        observedKind: 'undelivered',
        errorCode: '034',
      },
    });
  });

  it('prefers the TLVs and refuses a disagreement with the text', () => {
    expect(parse('stat:DELIVRD', { receiptedMessageId: 'abc' })).toMatchObject({
      ok: true,
      receipt: { providerMessageId: 'abc' },
    });
    expect(parse('id:abc', { messageState: 5 })).toMatchObject({
      ok: true,
      receipt: { stat: 'UNDELIV' },
    });
    expect(parse('id:abc stat:DELIVRD', { receiptedMessageId: 'abd' })).toEqual({
      ok: false,
      reason: 'inconsistent',
    });
    expect(parse('id:abc stat:DELIVRD', { messageState: 5 })).toEqual({
      ok: false,
      reason: 'inconsistent',
    });
    expect(parse('id:abc', { messageState: 99 })).toEqual({ ok: false, reason: 'invalid_field' });
  });

  it('normalises the receipt id into the submit_sm_resp form', () => {
    expect(parse('id:FF stat:DELIVRD', {}, { messageIdFormat: 'hex_to_decimal' })).toMatchObject({
      receipt: { providerMessageId: '255' },
    });
    expect(parse('id:255 stat:DELIVRD', {}, { messageIdFormat: 'decimal_to_hex' })).toMatchObject({
      receipt: { providerMessageId: 'ff' },
    });
    // TLV hex and text decimal of the same id agree after normalisation.
    expect(normaliseId('xyz', 'hex_to_decimal')).toBeNull();
    expect(normaliseId('18446744073709551616', 'decimal_to_hex')).toBeNull();
    expect(parse('id:xyz stat:DELIVRD', {}, { messageIdFormat: 'hex_to_decimal' })).toEqual({
      ok: false,
      reason: 'invalid_field',
    });
  });

  it.each([
    ['a non-receipt esm_class', { esmClass: 0x00 }, 'not_a_receipt'],
    ['an intermediate notification', { esmClass: 0x20 }, 'not_a_receipt'],
  ])('refuses %s', (_n, patch, reason) => {
    expect(parseSmppDeliveryReceipt({ shortMessage: bytes(RECEIPT), ...patch }, AS_IS)).toEqual({
      ok: false,
      reason,
    });
  });

  it('accepts other esm_class bits around the receipt type', () => {
    expect(
      parseSmppDeliveryReceipt({ esmClass: 0x44, shortMessage: bytes(RECEIPT) }, AS_IS).ok,
    ).toBe(true);
  });

  it.each([
    ['stat:DELIVRD', 'missing_id'],
    ['id:abc', 'missing_stat'],
    ['id:a/b stat:DELIVRD', 'invalid_field'],
    ['id:abc stat:DELIVRD sub:1234', 'invalid_field'],
    ['id:abc stat:DELIVRD done date:2613011200', 'invalid_field'],
    ['id:abc stat:DELIVRD done date:26112710', 'invalid_field'],
    ['id:abc stat:DELIV-RD', 'invalid_field'],
    ['id:abc id:abd stat:DELIVRD', 'inconsistent'],
  ])('refuses %j as %s', (text, reason) => {
    expect(parse(text)).toEqual({ ok: false, reason });
  });

  it('refuses binary or oversized text', () => {
    expect(
      parseSmppDeliveryReceipt(
        { esmClass: 4, shortMessage: Uint8Array.of(0x69, 0x64, 0x3a, 0x00) },
        AS_IS,
      ),
    ).toEqual({ ok: false, reason: 'not_text' });
    expect(parse('id:a stat:DELIVRD ' + 'x'.repeat(300))).toEqual({
      ok: false,
      reason: 'invalid_field',
    });
  });

  it('ignores fields that appear only inside the text excerpt', () => {
    const r = parse('id:abc stat:UNDELIV text:id:zzz stat:DELIVRD');
    expect(r).toMatchObject({ ok: true, receipt: { providerMessageId: 'abc', stat: 'UNDELIV' } });
  });

  it('refuses an out-of-range date offset as a programming error', () => {
    expect(() => parse(RECEIPT, {}, { ...AS_IS, dateUtcOffsetMinutes: 900 })).toThrow(RangeError);
  });
});
