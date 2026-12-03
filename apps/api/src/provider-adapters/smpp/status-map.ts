/**
 * SMS Release 1, Wave 1 (W1-3) — SMPP status and error maps.
 *
 * 1. `command_status` of a response PDU (submit_sm_resp, bind_*_resp, generic_nack) → the
 *    normalised failure taxonomy (`PROVIDER_ADAPTER.md` §2). Standard SMPP v3.4 codes (§5.1.3)
 *    are fixed here; only the vendor range 0x400–0x4FF may be mapped by profile
 *    (`commandStatusOverrides`). Anything else is `UNKNOWN`. Every failure built from a
 *    response is origin `provider` — a response was received.
 * 2. Receipt states (the `stat:` word of a deliver_sm receipt text and the `message_state`
 *    TLV) → a delivery kind. These feed only the INFORMATIONAL deliver_sm receipt (owner
 *    decision D-6): they never change trusted delivery status or billing evidence.
 *
 * Messages carry the SMPP code name and number only — never the PDU's other fields.
 */
import {
  RETRYABLE_FAILURE_CATEGORIES,
  type NormalizedDeliveryEventKind,
  type ProviderFailure,
  type ProviderFailureCategory,
} from '@acc/contracts';

import type { SmppProfile } from './profile';

interface StatusEntry {
  readonly name: string;
  readonly category: ProviderFailureCategory;
}

/** SMPP v3.4 §5.1.3 command_status values, by number. */
export const SMPP_COMMAND_STATUS: Readonly<Record<number, StatusEntry>> = Object.freeze({
  0x01: { name: 'ESME_RINVMSGLEN', category: 'INVALID_REQUEST' },
  0x02: { name: 'ESME_RINVCMDLEN', category: 'INVALID_REQUEST' },
  0x03: { name: 'ESME_RINVCMDID', category: 'INVALID_REQUEST' },
  0x04: { name: 'ESME_RINVBNDSTS', category: 'PROVIDER_ERROR' },
  0x05: { name: 'ESME_RALYBND', category: 'PROVIDER_ERROR' },
  0x06: { name: 'ESME_RINVPRTFLG', category: 'INVALID_REQUEST' },
  0x07: { name: 'ESME_RINVREGDLVFLG', category: 'INVALID_REQUEST' },
  0x08: { name: 'ESME_RSYSERR', category: 'PROVIDER_ERROR' },
  0x0a: { name: 'ESME_RINVSRCADR', category: 'INVALID_REQUEST' },
  0x0b: { name: 'ESME_RINVDSTADR', category: 'INVALID_RECIPIENT' },
  0x0c: { name: 'ESME_RINVMSGID', category: 'INVALID_REQUEST' },
  0x0d: { name: 'ESME_RBINDFAIL', category: 'AUTH_ERROR' },
  0x0e: { name: 'ESME_RINVPASWD', category: 'AUTH_ERROR' },
  0x0f: { name: 'ESME_RINVSYSID', category: 'AUTH_ERROR' },
  0x11: { name: 'ESME_RCANCELFAIL', category: 'PROVIDER_ERROR' },
  0x13: { name: 'ESME_RREPLACEFAIL', category: 'PROVIDER_ERROR' },
  0x14: { name: 'ESME_RMSGQFUL', category: 'RATE_LIMITED' },
  0x15: { name: 'ESME_RINVSERTYP', category: 'INVALID_REQUEST' },
  0x33: { name: 'ESME_RINVNUMDESTS', category: 'INVALID_REQUEST' },
  0x34: { name: 'ESME_RINVDLNAME', category: 'INVALID_REQUEST' },
  0x40: { name: 'ESME_RINVDESTFLAG', category: 'INVALID_REQUEST' },
  0x42: { name: 'ESME_RINVSUBREP', category: 'INVALID_REQUEST' },
  0x43: { name: 'ESME_RINVESMCLASS', category: 'INVALID_REQUEST' },
  0x44: { name: 'ESME_RCNTSUBDL', category: 'INVALID_REQUEST' },
  0x45: { name: 'ESME_RSUBMITFAIL', category: 'PROVIDER_ERROR' },
  0x48: { name: 'ESME_RINVSRCTON', category: 'INVALID_REQUEST' },
  0x49: { name: 'ESME_RINVSRCNPI', category: 'INVALID_REQUEST' },
  0x50: { name: 'ESME_RINVDSTTON', category: 'INVALID_RECIPIENT' },
  0x51: { name: 'ESME_RINVDSTNPI', category: 'INVALID_RECIPIENT' },
  0x53: { name: 'ESME_RINVSYSTYP', category: 'AUTH_ERROR' },
  0x54: { name: 'ESME_RINVREPFLAG', category: 'INVALID_REQUEST' },
  0x55: { name: 'ESME_RINVNUMMSGS', category: 'INVALID_REQUEST' },
  0x58: { name: 'ESME_RTHROTTLED', category: 'RATE_LIMITED' },
  0x61: { name: 'ESME_RINVSCHED', category: 'INVALID_REQUEST' },
  0x62: { name: 'ESME_RINVEXPIRY', category: 'INVALID_REQUEST' },
  0x63: { name: 'ESME_RINVDFTMSGID', category: 'INVALID_REQUEST' },
  0x64: { name: 'ESME_RX_T_APPN', category: 'PROVIDER_ERROR' },
  0x65: { name: 'ESME_RX_P_APPN', category: 'INVALID_REQUEST' },
  0x66: { name: 'ESME_RX_R_APPN', category: 'INVALID_REQUEST' },
  0x67: { name: 'ESME_RQUERYFAIL', category: 'PROVIDER_ERROR' },
  0xc0: { name: 'ESME_RINVOPTPARSTREAM', category: 'INVALID_REQUEST' },
  0xc1: { name: 'ESME_ROPTPARNOTALLWD', category: 'INVALID_REQUEST' },
  0xc2: { name: 'ESME_RINVPARLEN', category: 'INVALID_REQUEST' },
  0xc3: { name: 'ESME_RMISSINGOPTPARAM', category: 'INVALID_REQUEST' },
  0xc4: { name: 'ESME_RINVOPTPARAMVAL', category: 'INVALID_REQUEST' },
  0xfe: { name: 'ESME_RDELIVERYFAILURE', category: 'PROVIDER_ERROR' },
  0xff: { name: 'ESME_RUNKNOWNERR', category: 'UNKNOWN' },
});

export const SMPP_ESME_ROK = 0x00000000;

/** `0x` + 8 lower-case hex digits: the form of `providerCode` and of override keys. */
export function formatCommandStatus(status: number): string {
  return `0x${(status >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * The failure for a non-zero command_status in a response. Throws on ESME_ROK: success is
 * not a failure, and a caller that maps it has a bug.
 */
export function smppCommandStatusFailure(
  commandStatus: number,
  pdu: 'submit_sm_resp' | 'bind_resp' | 'generic_nack',
  profile: Pick<SmppProfile, 'commandStatusOverrides'>,
): ProviderFailure {
  if (!Number.isInteger(commandStatus) || commandStatus < 0 || commandStatus > 0xffffffff) {
    throw new RangeError('command_status must be a 32-bit unsigned integer');
  }
  if (commandStatus === SMPP_ESME_ROK) {
    throw new RangeError('ESME_ROK is not a failure');
  }
  const code = formatCommandStatus(commandStatus);
  const standard = SMPP_COMMAND_STATUS[commandStatus];
  let category: ProviderFailureCategory;
  let name: string;
  if (standard) {
    category = standard.category;
    name = standard.name;
  } else if (Object.hasOwn(profile.commandStatusOverrides, code)) {
    category = profile.commandStatusOverrides[code]!;
    name = 'vendor status';
  } else {
    category = 'UNKNOWN';
    name = commandStatus >= 0x400 && commandStatus <= 0x4ff ? 'vendor status' : 'reserved status';
  }
  return {
    category,
    retryable: RETRYABLE_FAILURE_CATEGORIES.includes(category),
    providerCode: code,
    message: `SMPP ${pdu} ${name} (${code})`,
    origin: 'provider',
  };
}

/** A local failure: no response was received (timeout, closed session, unbound). */
export function smppLocalFailure(
  reason: 'response_timeout' | 'session_closed' | 'not_bound' | 'window_full',
): ProviderFailure {
  const category: ProviderFailureCategory =
    reason === 'response_timeout'
      ? 'TIMEOUT'
      : reason === 'window_full'
        ? 'RATE_LIMITED'
        : 'PROVIDER_ERROR';
  return {
    category,
    retryable: RETRYABLE_FAILURE_CATEGORIES.includes(category),
    providerCode: null,
    message: `SMPP ${reason.replace(/_/g, ' ')}`,
    origin: 'local',
  };
}

/** Receipt `stat:` words (SMPP v3.4 Appendix B) → informational delivery kind. */
export const SMPP_RECEIPT_STAT_KINDS: Readonly<Record<string, NormalizedDeliveryEventKind>> =
  Object.freeze({
    DELIVRD: 'delivered',
    UNDELIV: 'undelivered',
    EXPIRED: 'undelivered',
    REJECTD: 'undelivered',
    DELETED: 'undelivered',
    ACCEPTD: 'informational',
    ENROUTE: 'informational',
    UNKNOWN: 'informational',
  });

/** The message_state TLV (0x0427, §5.2.28) → the equivalent `stat:` word. */
export const SMPP_MESSAGE_STATE: Readonly<Record<number, string>> = Object.freeze({
  1: 'ENROUTE',
  2: 'DELIVRD',
  3: 'EXPIRED',
  4: 'DELETED',
  5: 'UNDELIV',
  6: 'ACCEPTD',
  7: 'UNKNOWN',
  8: 'REJECTD',
});

/** The kind of a receipt state word; an unrecognised word is informational. */
export function smppReceiptKind(stat: string): NormalizedDeliveryEventKind {
  return SMPP_RECEIPT_STAT_KINDS[stat.toUpperCase()] ?? 'informational';
}
