/**
 * SMS Release 1, Wave 1 (W1-4) — the deliver_sm delivery-receipt parser. INFORMATIONAL ONLY.
 *
 * Owner decision D-6 (26-Nov-2026) and authorisation B-1 (27-Nov-2026): an SMPP deliver_sm
 * receipt cannot independently change trusted delivery status or billing evidence. Trusted
 * receipts arrive only through the authenticated HTTP ingress (`verifyWebhook` →
 * `parseWebhook` → the delivery writer); deliver_sm over TLS or a VPN is not D-5-compliant on
 * its own, and a provider message id alone does not satisfy H-1.
 *
 * So the result here is deliberately NOT a `NormalizedDeliveryEvent`: it has no `kind` field
 * (only `observedKind`) and carries the literal `trust: 'informational_only'`, so it cannot be
 * passed where the delivery writer's input is expected without an explicit, reviewable
 * conversion. Its uses are operator diagnostics, metrics and reconciliation hints.
 *
 * Input is the receipt's raw fields; the receipt `text:` excerpt (message content) is
 * discarded and never returned. Nothing here touches the network or the clock.
 *
 * Receipt text format (SMPP v3.4 Appendix B, de-facto, vendors vary):
 *   `id:<id> sub:<nnn> dlvrd:<nnn> submit date:<YYMMDDhhmm[ss]> done date:<YYMMDDhhmm[ss]>
 *    stat:<STATE> err:<nnn> text:<excerpt>`
 * The receipted_message_id (0x001E) and message_state (0x0427) TLVs, when present, are
 * preferred; a disagreement with the text is refused rather than guessed.
 */
import type { NormalizedDeliveryEventKind } from '@acc/contracts';

import type { SmppReceiptIdFormat } from './profile';
import { SMPP_MESSAGE_STATE, smppReceiptKind } from './status-map';

/** esm_class message-type bits (§5.2.12): xx0001xx is an SMSC delivery receipt. */
export const SMPP_ESM_CLASS_TYPE_MASK = 0x3c;
export const SMPP_ESM_CLASS_DELIVERY_RECEIPT = 0x04;

export interface SmppDeliverSmReceiptInput {
  readonly esmClass: number;
  readonly shortMessage: Uint8Array;
  readonly receiptedMessageId?: string;
  readonly messageState?: number;
}

export interface SmppReceiptParseOptions {
  readonly messageIdFormat: SmppReceiptIdFormat;
  /** Offset of the SMSC's receipt dates from UTC, in minutes (IST is 330). Default 0. */
  readonly dateUtcOffsetMinutes?: number;
}

export interface SmppInformationalReceipt {
  /** Never trusted delivery evidence (D-6). */
  readonly trust: 'informational_only';
  /** In the submit_sm_resp form, after `messageIdFormat` (hex is lower-case). */
  readonly providerMessageId: string;
  readonly stat: string;
  readonly observedKind: NormalizedDeliveryEventKind;
  readonly errorCode?: string;
  readonly submitted?: number;
  readonly delivered?: number;
  readonly submitDate?: string;
  readonly doneDate?: string;
}

export const SMPP_RECEIPT_REFUSALS = [
  'not_a_receipt',
  'not_text',
  'missing_id',
  'missing_stat',
  'invalid_field',
  'inconsistent',
] as const;
export type SmppReceiptRefusal = (typeof SMPP_RECEIPT_REFUSALS)[number];

export type SmppReceiptParseResult =
  | { readonly ok: true; readonly receipt: SmppInformationalReceipt }
  | { readonly ok: false; readonly reason: SmppReceiptRefusal };

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const STAT = /^[A-Za-z]{1,16}$/;
const ERR = /^[A-Za-z0-9]{1,16}$/;
const COUNT = /^[0-9]{1,3}$/;
const DATE = /^([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})?$/;
const FIELD = /(?:^|\s)(id|sub|dlvrd|submit date|done date|stat|err):(\S*)/gi;
const MAX_TEXT_OCTETS = 254;

export function parseSmppDeliveryReceipt(
  input: SmppDeliverSmReceiptInput,
  options: SmppReceiptParseOptions,
): SmppReceiptParseResult {
  const refuse = (reason: SmppReceiptRefusal): SmppReceiptParseResult => ({ ok: false, reason });

  if ((input.esmClass & SMPP_ESM_CLASS_TYPE_MASK) !== SMPP_ESM_CLASS_DELIVERY_RECEIPT) {
    return refuse('not_a_receipt');
  }
  if (input.shortMessage.length > MAX_TEXT_OCTETS) return refuse('invalid_field');
  for (const octet of input.shortMessage) {
    if (octet < 0x20 || octet > 0x7e) {
      // Receipt text is printable ASCII; anything else is not a parsable receipt.
      if (octet !== 0x0a && octet !== 0x0d && octet !== 0x09) return refuse('not_text');
    }
  }
  const raw = Buffer.from(input.shortMessage).toString('latin1');
  // Drop the content excerpt before anything else reads the text.
  const textAt = raw.search(/(?:^|\s)text:/i);
  const header = textAt === -1 ? raw : raw.slice(0, textAt);

  const fields = new Map<string, string>();
  for (const m of header.matchAll(FIELD)) {
    const key = m[1]!.toLowerCase();
    if (fields.has(key)) return refuse('inconsistent');
    fields.set(key, m[2]!);
  }

  // Message id: TLV preferred; the text must agree when both are present.
  const textId = fields.get('id');
  const tlvId = input.receiptedMessageId;
  if (textId !== undefined && !ID.test(textId)) return refuse('invalid_field');
  if (tlvId !== undefined && !ID.test(tlvId)) return refuse('invalid_field');
  const rawId = tlvId ?? textId;
  if (rawId === undefined) return refuse('missing_id');
  if (tlvId !== undefined && textId !== undefined) {
    const a = normaliseId(tlvId, options.messageIdFormat);
    const b = normaliseId(textId, options.messageIdFormat);
    if (a === null || b === null) return refuse('invalid_field');
    if (a !== b) return refuse('inconsistent');
  }
  const providerMessageId = normaliseId(rawId, options.messageIdFormat);
  if (providerMessageId === null) return refuse('invalid_field');

  // State: message_state TLV preferred; the text must agree when both are present.
  const textStat = fields.get('stat');
  if (textStat !== undefined && !STAT.test(textStat)) return refuse('invalid_field');
  let stat: string | undefined = textStat?.toUpperCase();
  if (input.messageState !== undefined) {
    const fromTlv = SMPP_MESSAGE_STATE[input.messageState];
    if (fromTlv === undefined) return refuse('invalid_field');
    if (stat !== undefined && stat !== fromTlv) return refuse('inconsistent');
    stat = fromTlv;
  }
  if (stat === undefined) return refuse('missing_stat');

  const err = fields.get('err');
  if (err !== undefined && err !== '' && !ERR.test(err)) return refuse('invalid_field');
  const counts: { submitted?: number; delivered?: number } = {};
  for (const [key, name] of [
    ['sub', 'submitted'],
    ['dlvrd', 'delivered'],
  ] as const) {
    const value = fields.get(key);
    if (value === undefined) continue;
    if (!COUNT.test(value)) return refuse('invalid_field');
    counts[name] = Number(value);
  }
  const offset = options.dateUtcOffsetMinutes ?? 0;
  if (!Number.isInteger(offset) || offset < -720 || offset > 840) {
    throw new RangeError('dateUtcOffsetMinutes must be an integer from -720 to 840');
  }
  const dates: { submitDate?: string; doneDate?: string } = {};
  for (const [key, name] of [
    ['submit date', 'submitDate'],
    ['done date', 'doneDate'],
  ] as const) {
    const value = fields.get(key);
    if (value === undefined) continue;
    const iso = receiptDate(value, offset);
    if (iso === null) return refuse('invalid_field');
    dates[name] = iso;
  }

  return {
    ok: true,
    receipt: {
      trust: 'informational_only',
      providerMessageId,
      stat,
      observedKind: smppReceiptKind(stat),
      ...(err !== undefined && err !== '' ? { errorCode: err } : {}),
      ...counts,
      ...dates,
    },
  };
}

/** The receipt id in the submit_sm_resp form, or null when the conversion does not apply. */
export function normaliseId(id: string, format: SmppReceiptIdFormat): string | null {
  if (format === 'as_is') return id;
  if (format === 'hex_to_decimal') {
    if (!/^[0-9A-Fa-f]{1,16}$/.test(id)) return null;
    return BigInt(`0x${id}`).toString(10);
  }
  if (!/^[0-9]{1,20}$/.test(id)) return null;
  const n = BigInt(id);
  if (n > 0xffffffffffffffffn) return null;
  return n.toString(16);
}

/** `YYMMDDhhmm[ss]` in the SMSC's offset → ISO 8601 UTC; null when not a real date-time. */
function receiptDate(value: string, offsetMinutes: number): string | null {
  const m = DATE.exec(value);
  if (!m) return null;
  const [yy, mo, dd, hh, mi, ss] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '00'].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const year = 2000 + yy;
  const local = Date.UTC(year, mo - 1, dd, hh, mi, ss);
  const check = new Date(local);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== dd ||
    check.getUTCHours() !== hh ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== ss
  ) {
    return null;
  }
  return new Date(local - offsetMinutes * 60_000).toISOString();
}
