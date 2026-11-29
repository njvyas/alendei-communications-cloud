/**
 * SMS Release 1, Wave 1 (W1-2) — the submission planner: one normalised SMS submission and a
 * validated SMPP profile in, the exact submit_sm field sets out. Pure: no socket, no clock,
 * no randomness (the concatenation reference number is an input).
 *
 * Segmentation is the contracts segmenter's (`calculateSmsSegments`, Phase 4.1). The planner
 * splits with the same packing rules — a GSM-7 escape pair or a UTF-16 surrogate pair never
 * straddles a boundary — and refuses unless its part count equals both the segmenter's count
 * and the count the dispatcher priced (`submission.sms.segments`), so what is sent is what was
 * billed.
 *
 * The DLT identifiers come only from the approved template's metadata on the submission
 * (`submission.sms.dlt`), never from the client; the sender is the template's DLT header. The
 * vendor TLV tags that carry them are profile configuration.
 *
 * The result never contains the bind credential. It does contain the recipient and the
 * message bytes, so it must never be logged; `describeSmppSubmitPlan` gives a safe summary.
 */
import {
  calculateSmsSegments,
  SMS_CONSTRAINTS,
  validateDltMetadata,
  type ProviderFailureCategory,
  type ProviderSubmission,
} from '@acc/contracts';

import { encodeGsm7Unpacked, encodeUcs2, gsm7Septets } from './gsm7';
import { SMPP_TON, type SmppProfile, type SmppTlvStringFormat } from './profile';

/** Standard SMPP v3.4 TLV tags the planner uses (§5.3.2). */
export const SMPP_TLV = {
  SAR_MSG_REF_NUM: 0x020c,
  SAR_TOTAL_SEGMENTS: 0x020e,
  SAR_SEGMENT_SEQNUM: 0x020f,
  MESSAGE_PAYLOAD: 0x0424,
} as const;

/** data_coding values used (SMPP v3.4 §5.2.19). */
export const SMPP_DATA_CODING = { SMSC_DEFAULT: 0x00, UCS2: 0x08 } as const;

/** esm_class UDH indicator (§5.2.12). */
export const SMPP_ESM_CLASS_UDHI = 0x40;

/** The largest short_message SMPP v3.4 allows (§5.2.21). */
export const SMPP_SHORT_MESSAGE_MAX_OCTETS = 254;

export interface SmppTlv {
  readonly tag: number;
  readonly value: Uint8Array;
}

/** One submit_sm, field for field (SMPP v3.4 §4.4.1). */
export interface SmppSubmitSm {
  readonly serviceType: string;
  readonly sourceAddrTon: number;
  readonly sourceAddrNpi: number;
  readonly sourceAddr: string;
  readonly destAddrTon: number;
  readonly destAddrNpi: number;
  readonly destinationAddr: string;
  readonly esmClass: number;
  readonly protocolId: number;
  readonly priorityFlag: number;
  readonly scheduleDeliveryTime: string;
  readonly validityPeriod: string;
  readonly registeredDelivery: number;
  readonly replaceIfPresentFlag: number;
  readonly dataCoding: number;
  readonly smDefaultMsgId: number;
  readonly shortMessage: Uint8Array;
  readonly tlvs: readonly SmppTlv[];
}

export interface SmppSubmitPlan {
  readonly ok: true;
  readonly encoding: 'GSM-7' | 'UCS-2';
  /** Billed segments (the contracts count); equals `parts.length` except in message_payload mode. */
  readonly segments: number;
  readonly parts: readonly SmppSubmitSm[];
}

/** A refusal decided locally, before anything is sent (origin `local`). */
export interface SmppSubmitPlanRefusal {
  readonly ok: false;
  readonly category: Extract<
    ProviderFailureCategory,
    'CONFIGURATION_ERROR' | 'INVALID_REQUEST' | 'INVALID_RECIPIENT' | 'UNSUPPORTED_CONTENT'
  >;
  /** Safe to log: names the problem, never echoes the recipient, text or identifiers. */
  readonly message: string;
}

export interface SmppSubmitPlanInput {
  readonly profile: SmppProfile;
  readonly submission: ProviderSubmission;
  /**
   * The concatenation reference for a multipart message: 0–255 for `udh`, 0–65535 for `sar`.
   * The session owns the counter; ignored for a single part.
   */
  readonly referenceNumber: number;
}

/** E.164 digits with an optional leading `+`: 6 to 15 digits, no leading zero. */
const RECIPIENT = /^\+?[1-9][0-9]{5,14}$/;

const ASCII = new TextEncoder();

export function planSmppSubmission(
  input: SmppSubmitPlanInput,
): SmppSubmitPlan | SmppSubmitPlanRefusal {
  const { profile, submission, referenceNumber } = input;
  const refuse = (
    category: SmppSubmitPlanRefusal['category'],
    message: string,
  ): SmppSubmitPlanRefusal => ({ ok: false, category, message });

  if (submission.channel !== 'sms') {
    return refuse('CONFIGURATION_ERROR', 'The SMPP adapter serves the sms channel only');
  }
  const sms = submission.sms;
  if (!sms) {
    return refuse(
      'INVALID_REQUEST',
      'An SMS submission must carry its DLT metadata and segment count',
    );
  }
  if (!validateDltMetadata(sms.dlt).valid) {
    return refuse('INVALID_REQUEST', 'The DLT metadata is invalid');
  }
  if (sms.dlt.headerId === undefined) {
    return refuse('INVALID_REQUEST', 'The DLT header (sender) is required for SMPP submission');
  }
  if (!RECIPIENT.test(submission.recipient)) {
    return refuse('INVALID_RECIPIENT', 'The recipient is not an E.164 number');
  }

  const text = submission.content.text;
  const analysis = calculateSmsSegments(text);
  if (analysis.segmentCount === 0) return refuse('INVALID_REQUEST', 'The message text is empty');
  if (analysis.encoding !== sms.encoding || analysis.segmentCount !== sms.segments) {
    return refuse(
      'CONFIGURATION_ERROR',
      'The rendered text does not match the encoding or segment count computed at dispatch',
    );
  }
  const ceiling = sms.maxSegments ?? SMS_CONSTRAINTS.DEFAULT_MAX_SEGMENTS;
  if (analysis.segmentCount > ceiling) {
    return refuse('UNSUPPORTED_CONTENT', 'The message needs more segments than its ceiling allows');
  }

  const gsm = analysis.encoding === 'GSM-7';
  const dataCoding = gsm ? SMPP_DATA_CODING.SMSC_DEFAULT : SMPP_DATA_CODING.UCS2;
  const encode = gsm ? encodeGsm7Unpacked : encodeUcs2;
  const multipart = analysis.segmentCount > 1;
  const mode = profile.concatenation;

  if (multipart && mode === 'udh' && !isIntIn(referenceNumber, 0, 0xff)) {
    return refuse('CONFIGURATION_ERROR', 'The UDH reference number must be 0 to 255');
  }
  if (multipart && mode === 'sar' && !isIntIn(referenceNumber, 0, 0xffff)) {
    return refuse('CONFIGURATION_ERROR', 'The SAR reference number must be 0 to 65535');
  }

  const base = {
    serviceType: '',
    sourceAddrTon: profile.sourceAddress.ton,
    sourceAddrNpi: profile.sourceAddress.npi,
    sourceAddr: sms.dlt.headerId,
    destAddrTon: profile.destinationAddress.ton,
    destAddrNpi: profile.destinationAddress.npi,
    destinationAddr:
      profile.destinationAddress.ton === SMPP_TON.INTERNATIONAL
        ? submission.recipient.replace(/^\+/, '')
        : submission.recipient,
    protocolId: 0,
    priorityFlag: 0,
    scheduleDeliveryTime: '',
    validityPeriod: '',
    registeredDelivery: profile.registeredDelivery,
    replaceIfPresentFlag: 0,
    dataCoding,
    smDefaultMsgId: 0,
  };

  const commonTlvs: SmppTlv[] = [
    { tag: profile.dlt.entityIdTag, value: tlvString(sms.dlt.entityId, profile.dlt.valueFormat) },
    {
      tag: profile.dlt.templateIdTag,
      value: tlvString(sms.dlt.templateId, profile.dlt.valueFormat),
    },
  ];
  if (profile.dlt.tmChain) {
    commonTlvs.push({
      tag: profile.dlt.tmChain.tag,
      value: tlvString(profile.dlt.tmChain.value, profile.dlt.valueFormat),
    });
  }
  if (profile.clientReferenceTlvTag !== undefined) {
    // The attempt id (`submissionId`, OD-8), for the provider to echo on its signed HTTP receipt (H-1).
    commonTlvs.push({
      tag: profile.clientReferenceTlvTag,
      value: tlvString(submission.submissionId, profile.dlt.valueFormat),
    });
  }

  if (!multipart || mode === 'message_payload') {
    const payload = encode(text);
    const inShortMessage =
      !multipart && payload.length <= SMPP_SHORT_MESSAGE_MAX_OCTETS && mode !== 'message_payload';
    const part: SmppSubmitSm = {
      ...base,
      esmClass: 0,
      shortMessage: inShortMessage ? payload : new Uint8Array(0),
      tlvs: inShortMessage
        ? commonTlvs
        : [...commonTlvs, { tag: SMPP_TLV.MESSAGE_PAYLOAD, value: payload }],
    };
    return {
      ok: true,
      encoding: analysis.encoding,
      segments: analysis.segmentCount,
      parts: [part],
    };
  }

  const chunks = gsm ? splitGsm7(text) : splitUcs2(text);
  if (chunks.length !== analysis.segmentCount) {
    return refuse(
      'CONFIGURATION_ERROR',
      'The planner and the segmenter disagree on the part count',
    );
  }
  const total = chunks.length;
  const parts = chunks.map((chunk, index): SmppSubmitSm => {
    const body = encode(chunk);
    const seq = index + 1;
    if (mode === 'udh') {
      // IEI 0x00: concatenated short message, 8-bit reference (3GPP TS 23.040 §9.2.3.24.1).
      const udh = Uint8Array.of(0x05, 0x00, 0x03, referenceNumber, total, seq);
      return {
        ...base,
        esmClass: SMPP_ESM_CLASS_UDHI,
        shortMessage: concat(udh, body),
        tlvs: commonTlvs,
      };
    }
    return {
      ...base,
      esmClass: 0,
      shortMessage: body,
      tlvs: [
        ...commonTlvs,
        {
          tag: SMPP_TLV.SAR_MSG_REF_NUM,
          value: Uint8Array.of(referenceNumber >> 8, referenceNumber & 0xff),
        },
        { tag: SMPP_TLV.SAR_TOTAL_SEGMENTS, value: Uint8Array.of(total) },
        { tag: SMPP_TLV.SAR_SEGMENT_SEQNUM, value: Uint8Array.of(seq) },
      ],
    };
  });
  return { ok: true, encoding: analysis.encoding, segments: total, parts };
}

/** A log-safe summary of a plan: counts and codes only, no recipient, text or identifiers. */
export function describeSmppSubmitPlan(plan: SmppSubmitPlan): string {
  const first = plan.parts[0];
  return `encoding=${plan.encoding} segments=${plan.segments} parts=${plan.parts.length} data_coding=${first?.dataCoding ?? '-'} esm_class=${first?.esmClass ?? '-'}`;
}

/** Splits GSM-7 text into concatenated parts of at most 153 septets, never splitting an escape pair. */
export function splitGsm7(text: string): string[] {
  const max = SMS_CONSTRAINTS.GSM7_CONCAT_MAX_UNITS;
  const parts: string[] = [];
  let current = '';
  let units = 0;
  for (const char of text) {
    const n = gsm7Septets(char)?.length ?? 1;
    if (units + n > max) {
      parts.push(current);
      current = '';
      units = 0;
    }
    current += char;
    units += n;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/** Splits UCS-2 text into parts of at most 67 UTF-16 units, never splitting a surrogate pair. */
export function splitUcs2(text: string): string[] {
  const max = SMS_CONSTRAINTS.UCS2_CONCAT_MAX_UNITS;
  const parts: string[] = [];
  let current = '';
  for (const char of text) {
    if (current.length + char.length > max) {
      parts.push(current);
      current = '';
    }
    current += char;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function tlvString(value: string, format: SmppTlvStringFormat): Uint8Array {
  const bytes = ASCII.encode(value);
  return format === 'c_octet' ? concat(bytes, Uint8Array.of(0)) : bytes;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

const isIntIn = (v: number, min: number, max: number) =>
  Number.isInteger(v) && v >= min && v <= max;
