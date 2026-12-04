/**
 * SMS Release 1 Wave 1 (W1-6) — the ACC-owned SMPP transport boundary.
 *
 * This is the ONLY production file that imports the SMPP library (`@semyonf/smpp` 1.8.0, owner
 * decision D-3, 27-Nov-2026) and the only place a socket is opened (owner authorisation B-1:
 * network operations confined to `provider-adapters/smpp/`). The library is used as a PDU
 * codec, framer and socket holder only. ACC keeps, outside this file: encoding, segmentation
 * and DLT planning (`submit-plan.ts`), the send window, rate limiting, throttling,
 * reconnect/backoff and keepalive scheduling (`session.ts`), and receipt correlation.
 *
 * Rules enforced here:
 *  - `short_message` and `message_payload` are passed as pre-encoded bytes with an explicit
 *    `data_coding`; the library's own text encoding and detection are never used.
 *  - TLS verifies the server certificate (`rejectUnauthorized: true`; the library's default is
 *    false), against the profile's host name.
 *  - The library's debug logging, automatic enquire_link scheduling and response timeout are
 *    off; ACC runs its own timers. Incoming enquire_link and unbind are answered automatically.
 *  - Vendor TLV tags are registered in the library's PROCESS-WIDE table under ACC-owned names,
 *    as raw octet strings; a tag already defined there by anyone else, or with another type, is
 *    refused (`registerSmppVendorTlvs`).
 *  - A request either was not sent (`not_sent`), got a response, or has an unknown outcome
 *    (`unknown`: timeout, closed session, write error). Nothing here ever resends.
 *  - Errors and events carry codes only: never a PDU, password, recipient or message bytes.
 */
import * as smpp from '@semyonf/smpp';

import { encodeGsm7Unpacked } from './gsm7';
import type { SmppBindMode, SmppTransport } from './profile';
import { SMPP_TLV, type SmppSubmitSm, type SmppTlv } from './submit-plan';

/** SMPP v3.4 interface_version (§5.2.4). */
export const SMPP_INTERFACE_VERSION = 0x34;

export interface SmppTransportTarget {
  readonly host: string;
  readonly port: number;
  readonly transport: SmppTransport;
  readonly connectTimeoutMs: number;
}

export interface SmppBindRequest {
  readonly mode: SmppBindMode;
  readonly systemId: string;
  /** The revealed bind password. Placed in the bind PDU only; never kept. */
  readonly password: string;
  readonly systemType: string;
}

export type SmppUnknownReason = 'response_timeout' | 'session_closed' | 'write_error';

export type SmppRequestOutcome =
  | { readonly kind: 'response'; readonly commandStatus: number; readonly messageId?: string }
  | { readonly kind: 'not_sent' }
  | { readonly kind: 'unknown'; readonly reason: SmppUnknownReason };

/** The fields of an inbound deliver_sm that ACC reads. Content is never kept beyond parsing. */
export interface SmppInboundDeliverSm {
  readonly esmClass: number;
  readonly shortMessage: Uint8Array;
  readonly receiptedMessageId?: string;
  readonly messageState?: number;
}

export interface SmppConnectionHandlers {
  /** Returns the command_status to answer the deliver_sm with. Must not throw. */
  readonly onDeliverSm: (pdu: SmppInboundDeliverSm) => number;
  readonly onClose: () => void;
  /** A protocol or listener fault, by code only. */
  readonly onFault: (code: string) => void;
}

export interface SmppConnection {
  bind(request: SmppBindRequest, timeoutMs: number): Promise<SmppRequestOutcome>;
  submitSm(part: SmppSubmitSm, timeoutMs: number): Promise<SmppRequestOutcome>;
  enquireLink(timeoutMs: number): Promise<SmppRequestOutcome>;
  /** Sends unbind and waits up to `timeoutMs` for its response, then closes. */
  unbind(timeoutMs: number): Promise<void>;
  destroy(): void;
  readonly closed: boolean;
}

export interface SmppConnector {
  /** Opens the connection; rejects with `SmppConnectError` (a code, nothing else). */
  connect(target: SmppTransportTarget, handlers: SmppConnectionHandlers): Promise<SmppConnection>;
}

export class SmppConnectError extends Error {
  constructor(readonly code: string) {
    super(`SMPP connection failed (${code})`);
    this.name = 'SmppConnectError';
  }
}

export class SmppTlvRegistryConflict extends Error {
  constructor(tag: number, reason: string) {
    super(`SMPP TLV tag 0x${tag.toString(16).padStart(4, '0')} ${reason}`);
    this.name = 'SmppTlvRegistryConflict';
  }
}

interface LibraryTlv {
  readonly id: number;
  readonly tag?: string;
  readonly type: unknown;
}

const libraryTlvs = smpp.tlvs as unknown as Record<string, LibraryTlv>;
const libraryTlvsById = smpp.tlvsById as unknown as Record<number, LibraryTlv>;
const OCTETS = (
  smpp.types as unknown as { tlv: { buffer: unknown; int8: unknown; int16: unknown } }
).tlv;

/** The ACC-owned library name of a vendor TLV tag. */
export const vendorTlvName = (tag: number): string =>
  `acc_vendor_${tag.toString(16).padStart(4, '0')}`;

/** The standard TLVs ACC sends, with the library name and value type each must have. */
const STANDARD_TLVS: ReadonlyMap<number, { readonly name: string; readonly type: unknown }> =
  new Map([
    [SMPP_TLV.SAR_MSG_REF_NUM, { name: 'sar_msg_ref_num', type: OCTETS.int16 }],
    [SMPP_TLV.SAR_TOTAL_SEGMENTS, { name: 'sar_total_segments', type: OCTETS.int8 }],
    [SMPP_TLV.SAR_SEGMENT_SEQNUM, { name: 'sar_segment_seqnum', type: OCTETS.int8 }],
    [SMPP_TLV.MESSAGE_PAYLOAD, { name: 'message_payload', type: OCTETS.buffer }],
  ]);

/** Checks once that the library defines the standard TLVs as ACC encodes them. */
export function assertSmppStandardTlvs(): void {
  for (const [id, want] of STANDARD_TLVS) {
    const have = libraryTlvsById[id];
    if (!have || libraryTlvs[want.name] !== have || have.type !== want.type) {
      throw new SmppTlvRegistryConflict(id, 'is not defined by the SMPP library as expected');
    }
  }
}

/**
 * Registers vendor TLV tags in the library's process-wide table, as raw octet strings under an
 * ACC-owned name. Idempotent for tags ACC registered; refuses a tag the library or anyone else
 * defined, or one whose definition has changed since ACC registered it.
 */
export function registerSmppVendorTlvs(tags: readonly number[]): void {
  assertSmppStandardTlvs();
  // Check every tag before registering any, so a refusal leaves the table unchanged.
  for (const tag of tags) {
    if (!Number.isInteger(tag) || tag < 0x1400 || tag > 0x3fff) {
      throw new SmppTlvRegistryConflict(tag, 'is outside the vendor range 0x1400-0x3FFF');
    }
    const existing = libraryTlvsById[tag];
    if (!existing) {
      if (vendorTlvName(tag) in libraryTlvs) {
        throw new SmppTlvRegistryConflict(tag, 'has its ACC name taken by another definition');
      }
      continue;
    }
    if (existing.tag !== vendorTlvName(tag) || existing.type !== OCTETS.buffer) {
      throw new SmppTlvRegistryConflict(tag, 'is already defined in the process-wide TLV table');
    }
  }
  for (const tag of tags) {
    if (!libraryTlvsById[tag]) smpp.addTLV(vendorTlvName(tag), { id: tag, type: OCTETS.buffer });
  }
}

/** The library fields of one planned submit_sm, with every TLV mapped to its library name. */
function submitSmFields(part: SmppSubmitSm): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    service_type: part.serviceType,
    source_addr_ton: part.sourceAddrTon,
    source_addr_npi: part.sourceAddrNpi,
    source_addr: part.sourceAddr,
    dest_addr_ton: part.destAddrTon,
    dest_addr_npi: part.destAddrNpi,
    destination_addr: part.destinationAddr,
    esm_class: part.esmClass,
    protocol_id: part.protocolId,
    priority_flag: part.priorityFlag,
    schedule_delivery_time: part.scheduleDeliveryTime,
    validity_period: part.validityPeriod,
    registered_delivery: part.registeredDelivery,
    replace_if_present_flag: part.replaceIfPresentFlag,
    // Explicit, always: the library would otherwise detect an encoding itself.
    data_coding: part.dataCoding,
    sm_default_msg_id: part.smDefaultMsgId,
    short_message: Buffer.from(part.shortMessage),
  };
  for (const tlv of part.tlvs) fields[tlvName(tlv)] = tlvValue(tlv);
  return fields;
}

function tlvName(tlv: SmppTlv): string {
  const standard = STANDARD_TLVS.get(tlv.tag);
  if (standard) return standard.name;
  const registered = libraryTlvsById[tlv.tag];
  if (registered?.tag !== vendorTlvName(tlv.tag)) {
    throw new SmppTlvRegistryConflict(tlv.tag, 'is not registered for ACC');
  }
  return registered.tag;
}

function tlvValue(tlv: SmppTlv): unknown {
  switch (tlv.tag) {
    case SMPP_TLV.SAR_MSG_REF_NUM:
      return Buffer.from(tlv.value).readUInt16BE(0);
    case SMPP_TLV.SAR_TOTAL_SEGMENTS:
    case SMPP_TLV.SAR_SEGMENT_SEQNUM:
      return tlv.value[0];
    default:
      return Buffer.from(tlv.value);
  }
}

type LibraryPdu = smpp.PDU & Record<string, unknown>;

/**
 * The deliver_sm fields ACC reads, from a decoded library PDU. The library always decodes
 * `short_message` to text by its data_coding; the original octets are restored here, so the
 * receipt parser sees exactly what the SMSC sent: GSM-7 (data_coding 0 or 1, the library's
 * GSM 03.38 table, identical to ACC's) is re-encoded with ACC's own encoder, anything else as
 * Latin-1. A receipt that does not survive is handed on empty and refused by the parser.
 */
function inboundDeliverSm(pdu: LibraryPdu): SmppInboundDeliverSm {
  const dataCoding = typeof pdu.data_coding === 'number' ? pdu.data_coding & 0x0f : 0;
  const sm = pdu.short_message as unknown;
  const message =
    sm && typeof sm === 'object' && !Buffer.isBuffer(sm) && 'message' in sm
      ? (sm as { message: unknown }).message
      : sm;
  let bytes: Uint8Array;
  if (Buffer.isBuffer(message)) bytes = message;
  else if (typeof message === 'string') {
    try {
      bytes =
        dataCoding === 0 || dataCoding === 1
          ? encodeGsm7Unpacked(message)
          : Buffer.from(message, 'latin1');
    } catch {
      bytes = new Uint8Array(0);
    }
  } else bytes = new Uint8Array(0);
  const receipted = pdu.receipted_message_id;
  const state = pdu.message_state;
  return {
    esmClass: typeof pdu.esm_class === 'number' ? pdu.esm_class : 0,
    shortMessage: bytes,
    ...(typeof receipted === 'string' && receipted !== '' ? { receiptedMessageId: receipted } : {}),
    ...(typeof state === 'number' ? { messageState: state } : {}),
  };
}

class LibraryConnection implements SmppConnection {
  readonly #session: smpp.Session;
  readonly #pending = new Set<(outcome: SmppRequestOutcome) => void>();
  #closed = false;

  constructor(session: smpp.Session, handlers: SmppConnectionHandlers) {
    this.#session = session;
    session.on('pdu', (pdu: smpp.PDU) => {
      const p = pdu as LibraryPdu;
      if (p.command !== 'deliver_sm') return;
      let status: number;
      try {
        status = handlers.onDeliverSm(inboundDeliverSm(p));
      } catch {
        handlers.onFault('deliver_sm_handler');
        status = smpp.ESME_RSYSERR;
      }
      session.send(pdu.response({ command_status: status }));
    });
    session.on('close', () => {
      this.#closed = true;
      for (const settle of [...this.#pending])
        settle({ kind: 'unknown', reason: 'session_closed' });
      handlers.onClose();
    });
    // Without listeners these would throw from the event loop; reported by code only.
    session.on('error', (e: unknown) => handlers.onFault(errorCode(e)));
    session.on('listener_error', () => handlers.onFault('listener_error'));
  }

  get closed(): boolean {
    return this.#closed;
  }

  #request(
    command: string,
    fields: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<SmppRequestOutcome> {
    if (this.#closed) return Promise.resolve({ kind: 'not_sent' });
    return new Promise((resolve) => {
      let done = false;
      let sending = true;
      const settle = (outcome: SmppRequestOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#pending.delete(settle);
        resolve(outcome);
      };
      const timer = setTimeout(
        () => settle({ kind: 'unknown', reason: 'response_timeout' }),
        Math.max(1, timeoutMs),
      );
      this.#pending.add(settle);
      let sent: boolean;
      try {
        const pdu = new smpp.PDU(command, fields);
        sent = this.#session.send(
          pdu,
          (resp: smpp.PDU) => {
            const r = resp as LibraryPdu;
            const messageId = r.message_id;
            settle({
              kind: 'response',
              commandStatus: Number(r.command_status) >>> 0,
              ...(typeof messageId === 'string' ? { messageId } : {}),
            });
          },
          undefined,
          () => {
            // Synchronous: the socket was not writable and nothing was written (send() returns
            // false). Asynchronous: the write failed after it began, so the outcome is unknown.
            if (!sending) settle({ kind: 'unknown', reason: 'write_error' });
          },
        );
      } catch {
        // Encoding refused before anything was written.
        sent = false;
      }
      sending = false;
      if (!sent) settle({ kind: 'not_sent' });
    });
  }

  bind(request: SmppBindRequest, timeoutMs: number): Promise<SmppRequestOutcome> {
    return this.#request(
      request.mode === 'transceiver' ? 'bind_transceiver' : 'bind_transmitter',
      {
        system_id: request.systemId,
        password: request.password,
        system_type: request.systemType,
        interface_version: SMPP_INTERFACE_VERSION,
        addr_ton: 0,
        addr_npi: 0,
        address_range: '',
      },
      timeoutMs,
    );
  }

  submitSm(part: SmppSubmitSm, timeoutMs: number): Promise<SmppRequestOutcome> {
    let fields: Record<string, unknown>;
    try {
      fields = submitSmFields(part);
    } catch {
      return Promise.resolve({ kind: 'not_sent' });
    }
    return this.#request('submit_sm', fields, timeoutMs);
  }

  enquireLink(timeoutMs: number): Promise<SmppRequestOutcome> {
    return this.#request('enquire_link', {}, timeoutMs);
  }

  async unbind(timeoutMs: number): Promise<void> {
    if (!this.#closed) await this.#request('unbind', {}, timeoutMs);
    this.destroy();
  }

  destroy(): void {
    this.#session.destroy();
  }
}

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'error';
}

/** The production connector: one library client session per connection. */
export const SMPP_LIBRARY_CONNECTOR: SmppConnector = Object.freeze({
  connect(target: SmppTransportTarget, handlers: SmppConnectionHandlers): Promise<SmppConnection> {
    return new Promise<SmppConnection>((resolve, reject) => {
      const tls = target.transport === 'tls';
      let session: smpp.Session;
      try {
        session = smpp.connect({
          host: target.host,
          port: target.port,
          tls,
          ...(tls ? { rejectUnauthorized: true, servername: target.host } : {}),
          connectTimeout: target.connectTimeoutMs,
          debug: false,
          auto_enquire_link_response: true,
          auto_unbind_response: true,
        });
      } catch (e) {
        reject(new SmppConnectError(errorCode(e)));
        return;
      }
      let settled = false;
      const fail = (e: unknown) => {
        if (settled) return;
        settled = true;
        session.destroy();
        reject(new SmppConnectError(errorCode(e)));
      };
      const closedEarly = () => fail({ code: 'ECLOSED' });
      session.once('error', fail);
      session.once('close', closedEarly);
      session.once(tls ? 'secureConnect' : 'connect', () => {
        if (settled) return;
        settled = true;
        session.removeListener('error', fail);
        session.removeListener('close', closedEarly);
        resolve(new LibraryConnection(session, handlers));
      });
    });
  },
});
