/**
 * SMS Release 1, Wave 1 (W1-1) — the generic SMPP v3.4 connection profile and its validator.
 *
 * A profile describes HOW to talk to one SMSC: where it is, the bind, the session timing, the
 * address and concatenation conventions and which vendor-range TLV tags carry the Indian DLT
 * identifiers. It is vendor-neutral configuration: nothing here names a vendor, and every
 * vendor difference is a value in the profile, never a code path (owner authorisation B-1,
 * 27-Nov-2026).
 *
 * It carries no secret: the bind password is a `credentialRef`, a `<backend>:<locator>`
 * REFERENCE that the secrets module resolves when the session binds (owner authorisation
 * 27-Nov-2026, item 4; ADR-017). The validator refuses every key it does not know, so a
 * password cannot be stored under any name. Error messages name the offending field and never
 * echo its value (M2-AR-2 redaction).
 *
 * Wave 1 keeps profiles in memory only: there is no table and no migration (owner decision
 * D-2, 26-Nov-2026). Nothing here opens a connection.
 */

/**
 * The `<backend>:<locator>` reference grammar. Provider code does not import the secrets
 * module, so the grammar is repeated here; a spec asserts it equals the secrets module's
 * `PROVIDER_CREDENTIAL_REFERENCE`, which is what resolution enforces.
 */
export const SMPP_CREDENTIAL_REFERENCE = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9_./-]{1,200}$/;

/** SMPP type-of-number values (SMPP v3.4 §5.2.5). */
export const SMPP_TON = {
  UNKNOWN: 0,
  INTERNATIONAL: 1,
  NATIONAL: 2,
  NETWORK_SPECIFIC: 3,
  SUBSCRIBER_NUMBER: 4,
  ALPHANUMERIC: 5,
  ABBREVIATED: 6,
} as const;

/** SMPP numbering-plan-indicator values (SMPP v3.4 §5.2.6). */
export const SMPP_NPI = {
  UNKNOWN: 0,
  ISDN: 1,
  DATA: 3,
  TELEX: 4,
  LAND_MOBILE: 6,
  NATIONAL: 8,
  PRIVATE: 9,
  ERMES: 10,
  INTERNET: 14,
  WAP: 18,
} as const;

const TON_VALUES: readonly number[] = Object.values(SMPP_TON);
const NPI_VALUES: readonly number[] = Object.values(SMPP_NPI);

/** The vendor-specific TLV tag range of SMPP v3.4 (§5.3.2): 0x1400–0x3FFF. */
export const SMPP_VENDOR_TLV_MIN = 0x1400;
export const SMPP_VENDOR_TLV_MAX = 0x3fff;

export const SMPP_BIND_MODES = ['transceiver', 'transmitter'] as const;
export type SmppBindMode = (typeof SMPP_BIND_MODES)[number];

export const SMPP_TRANSPORTS = ['tls', 'tcp'] as const;
export type SmppTransport = (typeof SMPP_TRANSPORTS)[number];

/**
 * How a multipart message is joined. `udh`: an 8-bit-reference concatenation header in the
 * short message (esm_class UDHI); `sar`: the sar_* TLVs; `message_payload`: one submit_sm whose
 * whole text rides in the message_payload TLV and the SMSC splits it.
 */
export const SMPP_CONCATENATION_MODES = ['udh', 'sar', 'message_payload'] as const;
export type SmppConcatenationMode = (typeof SMPP_CONCATENATION_MODES)[number];

/** How a vendor TLV string value is encoded: plain octets, or NUL-terminated (C-Octet String). */
export const SMPP_TLV_STRING_FORMATS = ['octet', 'c_octet'] as const;
export type SmppTlvStringFormat = (typeof SMPP_TLV_STRING_FORMATS)[number];

/** How a receipt's message id relates to the submit_sm_resp message id. */
export const SMPP_RECEIPT_ID_FORMATS = ['as_is', 'hex_to_decimal', 'decimal_to_hex'] as const;
export type SmppReceiptIdFormat = (typeof SMPP_RECEIPT_ID_FORMATS)[number];

export interface SmppAddressProfile {
  readonly ton: number;
  readonly npi: number;
}

/** The vendor TLV tags carrying the DLT identifiers (values come from the approved template). */
export interface SmppDltTlvProfile {
  readonly entityIdTag: number;
  readonly templateIdTag: number;
  /** The registered telemarketer chain, when the SMSC requires it on every submit_sm. */
  readonly tmChain?: { readonly tag: number; readonly value: string };
  readonly valueFormat: SmppTlvStringFormat;
}

export interface SmppReconnectProfile {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
}

export interface SmppProfile {
  readonly host: string;
  readonly port: number;
  readonly transport: SmppTransport;
  readonly bindMode: SmppBindMode;
  /** The bind system_id: an account identifier, never logged in full. */
  readonly systemId: string;
  /** The `<backend>:<locator>` reference of the bind password; never the password itself. */
  readonly credentialRef: string;
  readonly systemType: string;
  readonly windowSize: number;
  readonly enquireLinkIntervalSeconds: number;
  readonly responseTimeoutMs: number;
  readonly reconnect: SmppReconnectProfile;
  readonly throughputPerSecond: number;
  readonly sourceAddress: SmppAddressProfile;
  readonly destinationAddress: SmppAddressProfile;
  readonly concatenation: SmppConcatenationMode;
  /** registered_delivery requested on submit_sm (0 none, 1 final receipt, 2 failure only). */
  readonly registeredDelivery: 0 | 1 | 2;
  readonly dlt: SmppDltTlvProfile;
  /**
   * An optional vendor TLV that carries ACC's client reference (the attempt id) so the
   * provider can echo it on its authenticated HTTP receipt (H-1). Absent = not sent.
   */
  readonly clientReferenceTlvTag?: number;
  readonly receiptMessageIdFormat: SmppReceiptIdFormat;
  /**
   * Vendor overrides of the command_status → failure-category map, keyed by the status as
   * `0x` + 8 hex digits. Only the vendor-specific range 0x00000400–0x000004FF may be
   * overridden; the standard SMPP codes are fixed.
   */
  readonly commandStatusOverrides: Readonly<Record<string, SmppOverridableCategory>>;
}

/** The categories a vendor command_status override may select. */
export const SMPP_OVERRIDABLE_CATEGORIES = [
  'PROVIDER_ERROR',
  'RATE_LIMITED',
  'AUTH_ERROR',
  'INVALID_REQUEST',
  'INVALID_RECIPIENT',
  'UNSUPPORTED_CONTENT',
  'UNKNOWN',
] as const;
export type SmppOverridableCategory = (typeof SMPP_OVERRIDABLE_CATEGORIES)[number];

export const SMPP_VENDOR_STATUS_MIN = 0x400;
export const SMPP_VENDOR_STATUS_MAX = 0x4ff;

/** Defaults applied to an omitted optional field. */
export const SMPP_PROFILE_DEFAULTS = {
  transport: 'tls',
  bindMode: 'transceiver',
  systemType: '',
  windowSize: 10,
  enquireLinkIntervalSeconds: 30,
  responseTimeoutMs: 10_000,
  reconnect: { initialDelayMs: 1_000, maxDelayMs: 60_000 },
  throughputPerSecond: 10,
  sourceAddress: { ton: SMPP_TON.ALPHANUMERIC, npi: SMPP_NPI.UNKNOWN },
  destinationAddress: { ton: SMPP_TON.INTERNATIONAL, npi: SMPP_NPI.ISDN },
  concatenation: 'udh',
  registeredDelivery: 1,
  receiptMessageIdFormat: 'as_is',
} as const;

/** Inclusive bounds for the numeric settings. */
export const SMPP_PROFILE_LIMITS = {
  windowSize: [1, 100],
  enquireLinkIntervalSeconds: [10, 300],
  responseTimeoutMs: [1_000, 60_000],
  reconnectInitialDelayMs: [100, 60_000],
  reconnectMaxDelayMs: [1_000, 600_000],
  throughputPerSecond: [1, 1_000],
} as const;

const PROFILE_KEYS = new Set([
  'host',
  'port',
  'transport',
  'bindMode',
  'systemId',
  'credentialRef',
  'systemType',
  'windowSize',
  'enquireLinkIntervalSeconds',
  'responseTimeoutMs',
  'reconnect',
  'throughputPerSecond',
  'sourceAddress',
  'destinationAddress',
  'concatenation',
  'registeredDelivery',
  'dlt',
  'clientReferenceTlvTag',
  'receiptMessageIdFormat',
  'commandStatusOverrides',
]);

/** A DNS host name (RFC 1123 labels) or an IPv4 literal; no scheme, path, port or userinfo. */
const HOSTNAME =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/** A bracket-free IPv6 literal (hex groups and colons only). */
const IPV6 = /^(?=.{2,39}$)[0-9A-Fa-f:]*:[0-9A-Fa-f:]*$/;
/** A label that `inet_aton` / WHATWG URL parsing reads as a number (decimal, octal or hex). */
const NUMERIC_LABEL = /^(?:[0-9]+|0[xX][0-9A-Fa-f]*)$/;
/** One canonical IPv4 octet: 0..255 in decimal, no leading zero. */
const CANONICAL_OCTET = /^(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])$/;

/**
 * P0-REV-03: the host must be a DNS name, a CANONICAL dotted-quad IPv4 literal, or a parseable
 * IPv6 literal without a zone identifier. A host whose last label is numeric is an IPv4 literal
 * to the resolver (`127.1`, `2130706433`, `0x7f.0.0.1`, `0177.0.0.1` all reach loopback), so it
 * must be four canonical decimal octets; anything else is refused before any lookup happens.
 */
export function isPermittedSmppHostSyntax(host: string): boolean {
  if (HOSTNAME.test(host)) {
    const labels = host.split('.');
    if (!NUMERIC_LABEL.test(labels[labels.length - 1]!)) return true;
    return labels.length === 4 && labels.every((label) => CANONICAL_OCTET.test(label));
  }
  // IPV6 already excludes '%' (zone identifiers), brackets and embedded dotted quads.
  return IPV6.test(host) && isStrictIpv6(host);
}

const HEX_GROUP = /^[0-9A-Fa-f]{1,4}$/;

/**
 * A pure RFC 4291 text-form check (hex groups only): eight groups, or fewer with exactly one
 * `::`. Kept free of `node:net`: provider-adapter production code opens no sockets and imports
 * no socket module (scope-creep guard B-1).
 */
function isStrictIpv6(host: string): boolean {
  const halves = host.split('::');
  if (halves.length > 2) return false;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const all = [...head, ...tail];
  if (!all.every((g) => HEX_GROUP.test(g))) return false;
  return halves.length === 2 ? all.length <= 7 : all.length === 8;
}

/** SMPP C-Octet strings are printable ASCII. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const TM_CHAIN = /^[0-9]{1,30}(?:,[0-9]{1,30}){0,9}$/;
const STATUS_KEY = /^0x[0-9a-f]{8}$/;

export interface SmppProfileValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  /** The profile with defaults applied; present only when valid. */
  readonly profile?: SmppProfile;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * Validates an SMPP profile and applies defaults. Strict: unknown keys are refused, so no
 * password can be stored under another name. Errors name fields, never values.
 */
export function validateSmppProfile(value: unknown): SmppProfileValidation {
  if (!isPlainObject(value)) return { valid: false, errors: ['smpp profile must be an object'] };
  const v = value;
  const errors: string[] = [];

  for (const key of Object.keys(v)) {
    if (!PROFILE_KEYS.has(key))
      errors.push(`smpp profile field '${safeKey(key)}' is not supported`);
  }

  if (typeof v.host !== 'string' || !isPermittedSmppHostSyntax(v.host)) {
    errors.push('smpp.host must be a host name or IP address, without scheme, port or userinfo');
  }
  if (!isIntIn(v.port, 1, 65_535)) errors.push('smpp.port must be an integer from 1 to 65535');

  const transport = v.transport ?? SMPP_PROFILE_DEFAULTS.transport;
  if (!(SMPP_TRANSPORTS as readonly unknown[]).includes(transport)) {
    errors.push(`smpp.transport must be one of ${SMPP_TRANSPORTS.join(', ')}`);
  }
  const bindMode = v.bindMode ?? SMPP_PROFILE_DEFAULTS.bindMode;
  if (!(SMPP_BIND_MODES as readonly unknown[]).includes(bindMode)) {
    errors.push(`smpp.bindMode must be one of ${SMPP_BIND_MODES.join(', ')}`);
  }

  // SMPP v3.4 §4.1.1: system_id is a C-Octet String of at most 16 octets including the NUL.
  if (
    typeof v.systemId !== 'string' ||
    v.systemId.length < 1 ||
    v.systemId.length > 15 ||
    !PRINTABLE_ASCII.test(v.systemId)
  ) {
    errors.push('smpp.systemId must be 1 to 15 printable ASCII characters');
  }
  if (typeof v.credentialRef !== 'string' || !SMPP_CREDENTIAL_REFERENCE.test(v.credentialRef)) {
    errors.push('smpp.credentialRef must be a <backend>:<locator> reference');
  }
  const systemType = v.systemType ?? SMPP_PROFILE_DEFAULTS.systemType;
  if (
    typeof systemType !== 'string' ||
    systemType.length > 12 ||
    !PRINTABLE_ASCII.test(systemType)
  ) {
    errors.push('smpp.systemType must be at most 12 printable ASCII characters');
  }

  const L = SMPP_PROFILE_LIMITS;
  const windowSize = v.windowSize ?? SMPP_PROFILE_DEFAULTS.windowSize;
  if (!isIntIn(windowSize, ...L.windowSize)) {
    errors.push(`smpp.windowSize must be an integer from ${L.windowSize[0]} to ${L.windowSize[1]}`);
  }
  const enquire = v.enquireLinkIntervalSeconds ?? SMPP_PROFILE_DEFAULTS.enquireLinkIntervalSeconds;
  if (!isIntIn(enquire, ...L.enquireLinkIntervalSeconds)) {
    errors.push(
      `smpp.enquireLinkIntervalSeconds must be an integer from ${L.enquireLinkIntervalSeconds[0]} to ${L.enquireLinkIntervalSeconds[1]}`,
    );
  }
  const responseTimeoutMs = v.responseTimeoutMs ?? SMPP_PROFILE_DEFAULTS.responseTimeoutMs;
  if (!isIntIn(responseTimeoutMs, ...L.responseTimeoutMs)) {
    errors.push(
      `smpp.responseTimeoutMs must be an integer from ${L.responseTimeoutMs[0]} to ${L.responseTimeoutMs[1]}`,
    );
  }
  if (
    isIntIn(enquire, ...L.enquireLinkIntervalSeconds) &&
    isIntIn(responseTimeoutMs, ...L.responseTimeoutMs) &&
    responseTimeoutMs >= enquire * 1000
  ) {
    errors.push('smpp.responseTimeoutMs must be shorter than the enquire_link interval');
  }

  const reconnect = v.reconnect ?? SMPP_PROFILE_DEFAULTS.reconnect;
  if (!isPlainObject(reconnect)) {
    errors.push('smpp.reconnect must be an object');
  } else {
    for (const key of Object.keys(reconnect)) {
      if (key !== 'initialDelayMs' && key !== 'maxDelayMs') {
        errors.push(`smpp.reconnect field '${safeKey(key)}' is not supported`);
      }
    }
    const okInitial = isIntIn(reconnect.initialDelayMs, ...L.reconnectInitialDelayMs);
    const okMax = isIntIn(reconnect.maxDelayMs, ...L.reconnectMaxDelayMs);
    if (!okInitial) {
      errors.push(
        `smpp.reconnect.initialDelayMs must be an integer from ${L.reconnectInitialDelayMs[0]} to ${L.reconnectInitialDelayMs[1]}`,
      );
    }
    if (!okMax) {
      errors.push(
        `smpp.reconnect.maxDelayMs must be an integer from ${L.reconnectMaxDelayMs[0]} to ${L.reconnectMaxDelayMs[1]}`,
      );
    }
    if (
      okInitial &&
      okMax &&
      (reconnect.maxDelayMs as number) < (reconnect.initialDelayMs as number)
    ) {
      errors.push('smpp.reconnect.maxDelayMs must not be below initialDelayMs');
    }
  }

  const throughput = v.throughputPerSecond ?? SMPP_PROFILE_DEFAULTS.throughputPerSecond;
  if (!isIntIn(throughput, ...L.throughputPerSecond)) {
    errors.push(
      `smpp.throughputPerSecond must be an integer from ${L.throughputPerSecond[0]} to ${L.throughputPerSecond[1]}`,
    );
  }

  const sourceAddress = v.sourceAddress ?? SMPP_PROFILE_DEFAULTS.sourceAddress;
  const destinationAddress = v.destinationAddress ?? SMPP_PROFILE_DEFAULTS.destinationAddress;
  validateAddress('smpp.sourceAddress', sourceAddress, errors);
  validateAddress('smpp.destinationAddress', destinationAddress, errors);

  const concatenation = v.concatenation ?? SMPP_PROFILE_DEFAULTS.concatenation;
  if (!(SMPP_CONCATENATION_MODES as readonly unknown[]).includes(concatenation)) {
    errors.push(`smpp.concatenation must be one of ${SMPP_CONCATENATION_MODES.join(', ')}`);
  }
  const registeredDelivery = v.registeredDelivery ?? SMPP_PROFILE_DEFAULTS.registeredDelivery;
  if (registeredDelivery !== 0 && registeredDelivery !== 1 && registeredDelivery !== 2) {
    errors.push('smpp.registeredDelivery must be 0, 1 or 2');
  }

  const usedTags = new Map<number, string>();
  const claimTag = (field: string, tag: unknown) => {
    if (!isIntIn(tag, SMPP_VENDOR_TLV_MIN, SMPP_VENDOR_TLV_MAX)) {
      errors.push(`${field} must be a vendor TLV tag from 0x1400 to 0x3FFF`);
      return;
    }
    const prior = usedTags.get(tag);
    if (prior) errors.push(`${field} repeats the TLV tag of ${prior}`);
    else usedTags.set(tag, field);
  };

  if (!isPlainObject(v.dlt)) {
    errors.push('smpp.dlt must be an object');
  } else {
    const d = v.dlt;
    for (const key of Object.keys(d)) {
      if (!['entityIdTag', 'templateIdTag', 'tmChain', 'valueFormat'].includes(key)) {
        errors.push(`smpp.dlt field '${safeKey(key)}' is not supported`);
      }
    }
    claimTag('smpp.dlt.entityIdTag', d.entityIdTag);
    claimTag('smpp.dlt.templateIdTag', d.templateIdTag);
    if (d.tmChain !== undefined) {
      if (!isPlainObject(d.tmChain)) {
        errors.push('smpp.dlt.tmChain must be an object');
      } else {
        for (const key of Object.keys(d.tmChain)) {
          if (key !== 'tag' && key !== 'value') {
            errors.push(`smpp.dlt.tmChain field '${safeKey(key)}' is not supported`);
          }
        }
        claimTag('smpp.dlt.tmChain.tag', d.tmChain.tag);
        if (typeof d.tmChain.value !== 'string' || !TM_CHAIN.test(d.tmChain.value)) {
          errors.push('smpp.dlt.tmChain.value must be 1 to 10 comma-separated numeric identifiers');
        }
      }
    }
    if (!(SMPP_TLV_STRING_FORMATS as readonly unknown[]).includes(d.valueFormat)) {
      errors.push(`smpp.dlt.valueFormat must be one of ${SMPP_TLV_STRING_FORMATS.join(', ')}`);
    }
  }
  if (v.clientReferenceTlvTag !== undefined) {
    claimTag('smpp.clientReferenceTlvTag', v.clientReferenceTlvTag);
  }

  const receiptFormat = v.receiptMessageIdFormat ?? SMPP_PROFILE_DEFAULTS.receiptMessageIdFormat;
  if (!(SMPP_RECEIPT_ID_FORMATS as readonly unknown[]).includes(receiptFormat)) {
    errors.push(`smpp.receiptMessageIdFormat must be one of ${SMPP_RECEIPT_ID_FORMATS.join(', ')}`);
  }

  const overrides = v.commandStatusOverrides ?? {};
  if (!isPlainObject(overrides)) {
    errors.push('smpp.commandStatusOverrides must be an object');
  } else {
    const keys = Object.keys(overrides);
    if (keys.length > 64) errors.push('smpp.commandStatusOverrides allows at most 64 entries');
    for (const key of keys) {
      const code = STATUS_KEY.test(key) ? Number.parseInt(key.slice(2), 16) : NaN;
      if (!(code >= SMPP_VENDOR_STATUS_MIN && code <= SMPP_VENDOR_STATUS_MAX)) {
        errors.push(
          `smpp.commandStatusOverrides key '${safeKey(key)}' must be a vendor status 0x00000400 to 0x000004ff`,
        );
      }
      if (!(SMPP_OVERRIDABLE_CATEGORIES as readonly unknown[]).includes(overrides[key])) {
        errors.push(
          `smpp.commandStatusOverrides['${safeKey(key)}'] must be one of ${SMPP_OVERRIDABLE_CATEGORIES.join(', ')}`,
        );
      }
    }
  }

  if (errors.length > 0) return { valid: false, errors };

  const d = v.dlt as Record<string, unknown>;
  const tm = d.tmChain as { tag: number; value: string } | undefined;
  const r = reconnect as { initialDelayMs: number; maxDelayMs: number };
  const s = sourceAddress as SmppAddressProfile;
  const t = destinationAddress as SmppAddressProfile;
  const profile: SmppProfile = Object.freeze({
    host: v.host as string,
    port: v.port as number,
    transport: transport as SmppTransport,
    bindMode: bindMode as SmppBindMode,
    systemId: v.systemId as string,
    credentialRef: v.credentialRef as string,
    systemType: systemType as string,
    windowSize: windowSize as number,
    enquireLinkIntervalSeconds: enquire as number,
    responseTimeoutMs: responseTimeoutMs as number,
    reconnect: Object.freeze({ initialDelayMs: r.initialDelayMs, maxDelayMs: r.maxDelayMs }),
    throughputPerSecond: throughput as number,
    sourceAddress: Object.freeze({ ton: s.ton, npi: s.npi }),
    destinationAddress: Object.freeze({ ton: t.ton, npi: t.npi }),
    concatenation: concatenation as SmppConcatenationMode,
    registeredDelivery: registeredDelivery as 0 | 1 | 2,
    dlt: Object.freeze({
      entityIdTag: d.entityIdTag as number,
      templateIdTag: d.templateIdTag as number,
      ...(tm ? { tmChain: Object.freeze({ tag: tm.tag, value: tm.value }) } : {}),
      valueFormat: d.valueFormat as SmppTlvStringFormat,
    }),
    ...(v.clientReferenceTlvTag !== undefined
      ? { clientReferenceTlvTag: v.clientReferenceTlvTag as number }
      : {}),
    receiptMessageIdFormat: receiptFormat as SmppReceiptIdFormat,
    commandStatusOverrides: Object.freeze({
      ...(overrides as Record<string, SmppOverridableCategory>),
    }),
  });
  return { valid: true, errors: [], profile };
}

function validateAddress(field: string, value: unknown, errors: string[]): void {
  if (!isPlainObject(value)) {
    errors.push(`${field} must be an object`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'ton' && key !== 'npi')
      errors.push(`${field} field '${safeKey(key)}' is not supported`);
  }
  if (typeof value.ton !== 'number' || !TON_VALUES.includes(value.ton)) {
    errors.push(`${field}.ton must be an SMPP type-of-number value`);
  }
  if (typeof value.npi !== 'number' || !NPI_VALUES.includes(value.npi)) {
    errors.push(`${field}.npi must be an SMPP numbering-plan value`);
  }
}

/** A key name safe to show: unknown keys are bounded and stripped to a plain charset. */
function safeKey(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_.-]/g, '?');
  return cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned;
}
