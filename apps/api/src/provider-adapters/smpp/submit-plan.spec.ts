import { calculateSmsSegments, type ProviderSubmission } from '@acc/contracts';

import { validateSmppProfile, type SmppProfile } from './profile';
import {
  describeSmppSubmitPlan,
  planSmppSubmission,
  SMPP_TLV,
  splitGsm7,
  splitUcs2,
  type SmppSubmitPlan,
  type SmppSubmitPlanRefusal,
} from './submit-plan';

/** W1-2: the submission planner. Synthetic recipients and identifiers only. */
const RECIPIENT = '+919000000001';
const DLT = {
  entityId: '1101000000000000001',
  templateId: '1107000000000000001',
  headerId: 'ACCTST',
};

function profile(patch: object = {}): SmppProfile {
  const r = validateSmppProfile({
    host: 'smsc.test.invalid',
    port: 2775,
    systemId: 'acctest',
    credentialRef: 'env:SMPP_TEST_BIND_REF',
    dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
    ...patch,
  });
  if (!r.profile) throw new Error(r.errors.join('; '));
  return r.profile;
}

function submission(text: string, patch: Partial<ProviderSubmission> = {}): ProviderSubmission {
  const a = calculateSmsSegments(text);
  return {
    submissionId: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    correlationId: 'corr-1',
    channel: 'sms',
    recipient: RECIPIENT,
    content: { text },
    sms: { dlt: DLT, encoding: a.encoding, segments: a.segmentCount },
    ...patch,
  };
}

const plan = (p: SmppProfile, s: ProviderSubmission, referenceNumber = 7) => {
  const r = planSmppSubmission({ profile: p, submission: s, referenceNumber });
  if (!r.ok) throw new Error(`refused: ${r.message}`);
  return r;
};
const refusal = (p: SmppProfile, s: ProviderSubmission, referenceNumber = 7) =>
  planSmppSubmission({ profile: p, submission: s, referenceNumber }) as SmppSubmitPlanRefusal;

const ascii = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const tlv = (plan: SmppSubmitPlan, i: number, tag: number) =>
  plan.parts[i]!.tlvs.find((t) => t.tag === tag)?.value;

describe('planSmppSubmission (W1-2)', () => {
  it('plans a single GSM-7 part with the DLT sender, international destination and DLT TLVs', () => {
    const r = plan(profile(), submission('Your OTP is 123456'));
    expect(r.segments).toBe(1);
    expect(r.parts).toHaveLength(1);
    const p = r.parts[0]!;
    expect(p).toMatchObject({
      sourceAddrTon: 5,
      sourceAddrNpi: 0,
      sourceAddr: 'ACCTST',
      destAddrTon: 1,
      destAddrNpi: 1,
      destinationAddr: '919000000001',
      esmClass: 0,
      dataCoding: 0,
      registeredDelivery: 1,
    });
    expect(ascii(p.shortMessage)).toBe('Your OTP is 123456');
    expect(p.tlvs.map((t) => [t.tag, ascii(t.value)])).toEqual([
      [0x1400, DLT.entityId],
      [0x1401, DLT.templateId],
    ]);
  });

  it('keeps the + when the destination TON is not international', () => {
    const r = plan(profile({ destinationAddress: { ton: 0, npi: 1 } }), submission('Hi'));
    expect(r.parts[0]!.destinationAddr).toBe(RECIPIENT);
  });

  it('encodes C-Octet TLV values with a trailing NUL, and adds the tm chain and the client reference', () => {
    const p = profile({
      dlt: {
        entityIdTag: 0x1400,
        templateIdTag: 0x1401,
        tmChain: { tag: 0x1402, value: '11,22' },
        valueFormat: 'c_octet',
      },
      clientReferenceTlvTag: 0x1500,
    });
    const s = submission('Hi');
    const r = plan(p, s);
    expect(r.parts[0]!.tlvs.map((t) => [t.tag, ascii(t.value)])).toEqual([
      [0x1400, `${DLT.entityId}\0`],
      [0x1401, `${DLT.templateId}\0`],
      [0x1402, '11,22\0'],
      [0x1500, `${s.submissionId}\0`],
    ]);
  });

  it('plans 160 GSM-7 septets as one part and 161 as two UDH parts of 153 + 8', () => {
    expect(plan(profile(), submission('a'.repeat(160))).parts).toHaveLength(1);
    const r = plan(profile(), submission('a'.repeat(161)), 42);
    expect(r.segments).toBe(2);
    expect(r.parts.map((p) => p.esmClass)).toEqual([0x40, 0x40]);
    expect([...r.parts[0]!.shortMessage.slice(0, 6)]).toEqual([5, 0, 3, 42, 2, 1]);
    expect([...r.parts[1]!.shortMessage.slice(0, 6)]).toEqual([5, 0, 3, 42, 2, 2]);
    expect(r.parts.map((p) => p.shortMessage.length - 6)).toEqual([153, 8]);
  });

  it('never splits a GSM-7 escape pair across parts, agreeing with the contracts count', () => {
    const text = 'a'.repeat(152) + '€' + 'b'.repeat(10);
    const r = plan(profile(), submission(text));
    expect(r.segments).toBe(calculateSmsSegments(text).segmentCount);
    expect(splitGsm7(text)[0]).toBe('a'.repeat(152));
    expect(r.parts[1]!.shortMessage[6]).toBe(0x1b);
  });

  it('plans UCS-2 at 70 / 67 units and never splits a surrogate pair', () => {
    expect(plan(profile(), submission('अ'.repeat(70))).parts).toHaveLength(1);
    const text = 'अ'.repeat(66) + '😀' + 'अ'.repeat(5);
    const r = plan(profile(), submission(text));
    expect(r.encoding).toBe('UCS-2');
    expect(r.parts.every((p) => p.dataCoding === 8)).toBe(true);
    expect(splitUcs2(text)).toEqual(['अ'.repeat(66), '😀' + 'अ'.repeat(5)]);
    expect(r.parts.map((p) => p.shortMessage.length - 6)).toEqual([132, 14]);
  });

  it('carries exactly the septets the segmenter counted, across all UDH parts', () => {
    const text = 'Hello € world [x] '.repeat(20);
    const r = plan(profile(), submission(text));
    const units = Buffer.concat(r.parts.map((p) => Buffer.from(p.shortMessage.slice(6))));
    const septets = calculateSmsSegments(text).totalUnits;
    expect(units.length).toBe(septets);
  });

  it('uses sar TLVs, not a UDH, in sar mode', () => {
    const r = plan(profile({ concatenation: 'sar' }), submission('a'.repeat(400)), 0x1234);
    expect(r.parts).toHaveLength(3);
    r.parts.forEach((p, i) => {
      expect(p.esmClass).toBe(0);
      expect(p.shortMessage.length).toBe(i < 2 ? 153 : 94);
      expect([...tlv(r, i, SMPP_TLV.SAR_MSG_REF_NUM)!]).toEqual([0x12, 0x34]);
      expect([...tlv(r, i, SMPP_TLV.SAR_TOTAL_SEGMENTS)!]).toEqual([3]);
      expect([...tlv(r, i, SMPP_TLV.SAR_SEGMENT_SEQNUM)!]).toEqual([i + 1]);
    });
  });

  it('sends one submit_sm with message_payload in message_payload mode, still billing the contracts count', () => {
    const r = plan(profile({ concatenation: 'message_payload' }), submission('a'.repeat(400)));
    expect(r.segments).toBe(3);
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]!.shortMessage.length).toBe(0);
    expect(tlv(r, 0, SMPP_TLV.MESSAGE_PAYLOAD)!.length).toBe(400);
    // A single-part message also rides in message_payload in that mode.
    const one = plan(profile({ concatenation: 'message_payload' }), submission('short'));
    expect(ascii(tlv(one, 0, SMPP_TLV.MESSAGE_PAYLOAD)!)).toBe('short');
  });

  it.each<[string, (s: ProviderSubmission) => ProviderSubmission, string]>([
    ['another channel', (s) => ({ ...s, channel: 'whatsapp' }), 'CONFIGURATION_ERROR'],
    ['no sms metadata', ({ sms: _sms, ...s }) => s, 'INVALID_REQUEST'],
    [
      'invalid DLT',
      (s) => ({ ...s, sms: { ...s.sms!, dlt: { ...DLT, templateId: 'x' } } }),
      'INVALID_REQUEST',
    ],
    [
      'no DLT header',
      (s) => ({
        ...s,
        sms: { ...s.sms!, dlt: { entityId: DLT.entityId, templateId: DLT.templateId } },
      }),
      'INVALID_REQUEST',
    ],
    ['a non-E.164 recipient', (s) => ({ ...s, recipient: '0919000' }), 'INVALID_RECIPIENT'],
    [
      'a recipient with leading or trailing whitespace',
      (s) => ({ ...s, recipient: ` ${RECIPIENT} ` }),
      'INVALID_RECIPIENT',
    ],
    [
      'a priced segment count that differs',
      (s) => ({ ...s, sms: { ...s.sms!, segments: 2 } }),
      'CONFIGURATION_ERROR',
    ],
    [
      'a priced encoding that differs',
      (s) => ({ ...s, sms: { ...s.sms!, encoding: 'UCS-2' } }),
      'CONFIGURATION_ERROR',
    ],
    [
      'empty text',
      (s) => ({ ...s, content: { text: '' }, sms: { ...s.sms!, segments: 0 } }),
      'INVALID_REQUEST',
    ],
  ])('refuses %s locally, before anything is sent', (_name, mutate, category) => {
    const r = refusal(profile(), mutate(submission('Hello')));
    expect(r.ok).toBe(false);
    expect(r.category).toBe(category);
    expect(r.message).not.toContain(RECIPIENT);
  });

  it('refuses more segments than the ceiling', () => {
    const s = submission('a'.repeat(400));
    expect(refusal(profile(), { ...s, sms: { ...s.sms!, maxSegments: 2 } }).category).toBe(
      'UNSUPPORTED_CONTENT',
    );
  });

  it('refuses an out-of-range concatenation reference for a multipart message only', () => {
    expect(refusal(profile(), submission('a'.repeat(200)), 256).category).toBe(
      'CONFIGURATION_ERROR',
    );
    expect(refusal(profile({ concatenation: 'sar' }), submission('a'.repeat(200)), 65_536).ok).toBe(
      false,
    );
    expect(plan(profile(), submission('short'), 9999).parts).toHaveLength(1);
  });

  it('describes a plan without the recipient, the text or the DLT identifiers', () => {
    const r = plan(profile(), submission('secret content 42'));
    const line = describeSmppSubmitPlan(r);
    expect(line).toBe('encoding=GSM-7 segments=1 parts=1 data_coding=0 esm_class=0');
    for (const s of ['919000000001', 'secret', DLT.entityId, DLT.templateId])
      expect(line).not.toContain(s);
  });
});
