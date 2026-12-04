/**
 * SMS Release 1, Wave 1 (W1-5) — the vendor-neutral signed HTTP receipt profile and validator.
 *
 * A provider that submits over SMPP must deliver its TRUSTED receipts as authenticated HTTP
 * callbacks (owner decisions D-5 / OD-B2-2, D-6, H-1). This profile describes one such callback
 * format entirely as data — the HMAC scheme over the exact raw bytes, the timestamp and replay
 * window, where the events sit in the JSON body, which fields carry what, and how provider
 * status words map onto ACC's delivery kinds — so no vendor needs code of its own (B-1).
 *
 * The receipt pathway is the existing Phase 5.0 ingress: an adapter's `verifyWebhook` and
 * `parseWebhook` delegate to `http-receipt.ts`, and the ingress, deduplication and delivery
 * writer are unchanged. This module creates no route and no second trusted pathway.
 *
 * No secret lives here: the signing keys are secrets REFERENCES (one, or two during rotation),
 * resolved by the caller. Errors name fields, never values.
 */
import {
  WEBHOOK_REPLAY_WINDOW_SECONDS,
  type ChannelCode,
  type NormalizedDeliveryEventKind,
} from '@acc/contracts';

export const HTTP_RECEIPT_ALGORITHMS = ['hmac-sha256', 'hmac-sha512'] as const;
export type HttpReceiptAlgorithm = (typeof HTTP_RECEIPT_ALGORITHMS)[number];

export const HTTP_RECEIPT_SIGNATURE_ENCODINGS = ['hex', 'base64'] as const;
export type HttpReceiptSignatureEncoding = (typeof HTTP_RECEIPT_SIGNATURE_ENCODINGS)[number];

export const HTTP_RECEIPT_TIMESTAMP_UNITS = ['seconds', 'milliseconds'] as const;
export type HttpReceiptTimestampUnit = (typeof HTTP_RECEIPT_TIMESTAMP_UNITS)[number];

/** What joins the timestamp and the raw body in the signed content: `<t><sep><body>`. */
export const HTTP_RECEIPT_SEPARATORS = ['.', ':', ''] as const;
export type HttpReceiptSeparator = (typeof HTTP_RECEIPT_SEPARATORS)[number];

export const HTTP_RECEIPT_OCCURRED_AT_FORMATS = [
  'iso8601',
  'unix_seconds',
  'unix_milliseconds',
] as const;
export type HttpReceiptOccurredAtFormat = (typeof HTTP_RECEIPT_OCCURRED_AT_FORMATS)[number];

export interface HttpReceiptSignatureProfile {
  readonly algorithm: HttpReceiptAlgorithm;
  /** Lower-case header carrying the signature. */
  readonly header: string;
  readonly encoding: HttpReceiptSignatureEncoding;
  /** A literal before the encoded signature (e.g. `sha256=`); empty for none. */
  readonly prefix: string;
  /** Lower-case header carrying the signing timestamp; always signed (replay protection). */
  readonly timestampHeader: string;
  readonly timestampUnit: HttpReceiptTimestampUnit;
  readonly separator: HttpReceiptSeparator;
  /** Allowed skew either side of the receive time; at most the platform window (300 s). */
  readonly replayWindowSeconds: number;
  /** Secrets references for the signing key: the current one, then an optional previous one. */
  readonly keyRefs: readonly string[];
}

export type HttpReceiptEnvelope =
  | { readonly mode: 'object' }
  | { readonly mode: 'array' }
  | { readonly mode: 'field'; readonly path: string };

export interface HttpReceiptFieldPaths {
  /** Required: ACC's client reference echoed by the provider (the attempt id, H-1). */
  readonly clientReference: string;
  readonly status: string;
  readonly providerMessageId?: string;
  readonly eventId?: string;
  readonly occurredAt?: string;
  readonly errorCode?: string;
}

export interface HttpReceiptProfile {
  readonly signature: HttpReceiptSignatureProfile;
  readonly envelope: HttpReceiptEnvelope;
  readonly fields: HttpReceiptFieldPaths;
  readonly occurredAtFormat: HttpReceiptOccurredAtFormat;
  /** Provider status word (upper-cased) → delivery kind. Unmapped words are informational. */
  readonly statusMap: Readonly<Record<string, NormalizedDeliveryEventKind>>;
}

export const HTTP_RECEIPT_LIMITS = {
  MAX_PATH_DEPTH: 5,
  MAX_STATUS_MAP_ENTRIES: 64,
  MAX_KEY_REFS: 2,
} as const;

/** Lower-case HTTP header token, not in ACC's own `x-acc-` namespace. */
const HEADER = /^(?!x-acc-)[a-z0-9][a-z0-9-]{0,63}$/;
const PATH_SEGMENT = /^[A-Za-z0-9_]{1,64}$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const PREFIX = /^[\x21-\x7e]{0,16}$/;
const STATUS_WORD = /^[A-Za-z0-9_.-]{1,64}$/;
const KEY_REF = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,199}$/;

export interface HttpReceiptProfileValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly profile?: HttpReceiptProfile;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (list as readonly string[]).includes(v);

/** A dot path into the JSON body: 1–5 plain segments, no prototype names. */
export function isValidReceiptPath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  const segments = path.split('.');
  return (
    segments.length >= 1 &&
    segments.length <= HTTP_RECEIPT_LIMITS.MAX_PATH_DEPTH &&
    segments.every((s) => PATH_SEGMENT.test(s) && !FORBIDDEN_SEGMENTS.has(s))
  );
}

/**
 * Validates a receipt profile for a provider on `channel`, applying defaults. Strict: unknown
 * keys are refused at every level.
 */
export function validateHttpReceiptProfile(
  value: unknown,
  channel: ChannelCode,
): HttpReceiptProfileValidation {
  if (!isPlainObject(value))
    return { valid: false, errors: ['http receipt profile must be an object'] };
  const errors: string[] = [];
  const unknownKeys = (field: string, obj: Record<string, unknown>, allowed: readonly string[]) => {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) errors.push(`${field} field '${safeKey(key)}' is not supported`);
    }
  };
  unknownKeys('receipt', value, [
    'signature',
    'envelope',
    'fields',
    'occurredAtFormat',
    'statusMap',
  ]);

  // --- signature
  const s = value.signature;
  if (!isPlainObject(s)) {
    errors.push('receipt.signature must be an object');
  } else {
    unknownKeys('receipt.signature', s, [
      'algorithm',
      'header',
      'encoding',
      'prefix',
      'timestampHeader',
      'timestampUnit',
      'separator',
      'replayWindowSeconds',
      'keyRefs',
    ]);
    if (!oneOf(HTTP_RECEIPT_ALGORITHMS, s.algorithm)) {
      errors.push(
        `receipt.signature.algorithm must be one of ${HTTP_RECEIPT_ALGORITHMS.join(', ')}`,
      );
    }
    if (typeof s.header !== 'string' || !HEADER.test(s.header)) {
      errors.push('receipt.signature.header must be a lower-case header name outside x-acc-');
    }
    if (!oneOf(HTTP_RECEIPT_SIGNATURE_ENCODINGS, s.encoding)) {
      errors.push(
        `receipt.signature.encoding must be one of ${HTTP_RECEIPT_SIGNATURE_ENCODINGS.join(', ')}`,
      );
    }
    if (s.prefix !== undefined && (typeof s.prefix !== 'string' || !PREFIX.test(s.prefix))) {
      errors.push(
        'receipt.signature.prefix must be at most 16 printable characters without spaces',
      );
    }
    if (typeof s.timestampHeader !== 'string' || !HEADER.test(s.timestampHeader)) {
      errors.push(
        'receipt.signature.timestampHeader must be a lower-case header name outside x-acc-',
      );
    } else if (s.timestampHeader === s.header) {
      errors.push('receipt.signature.timestampHeader must differ from the signature header');
    }
    if (s.timestampUnit !== undefined && !oneOf(HTTP_RECEIPT_TIMESTAMP_UNITS, s.timestampUnit)) {
      errors.push(
        `receipt.signature.timestampUnit must be one of ${HTTP_RECEIPT_TIMESTAMP_UNITS.join(', ')}`,
      );
    }
    if (s.separator !== undefined && !oneOf(HTTP_RECEIPT_SEPARATORS, s.separator)) {
      errors.push("receipt.signature.separator must be '.', ':' or empty");
    }
    if (
      s.replayWindowSeconds !== undefined &&
      !(
        typeof s.replayWindowSeconds === 'number' &&
        Number.isInteger(s.replayWindowSeconds) &&
        s.replayWindowSeconds >= 1 &&
        s.replayWindowSeconds <= WEBHOOK_REPLAY_WINDOW_SECONDS
      )
    ) {
      errors.push(
        `receipt.signature.replayWindowSeconds must be an integer from 1 to ${WEBHOOK_REPLAY_WINDOW_SECONDS}`,
      );
    }
    if (
      !Array.isArray(s.keyRefs) ||
      s.keyRefs.length < 1 ||
      s.keyRefs.length > HTTP_RECEIPT_LIMITS.MAX_KEY_REFS ||
      !s.keyRefs.every((r) => typeof r === 'string' && KEY_REF.test(r)) ||
      new Set(s.keyRefs).size !== s.keyRefs.length
    ) {
      errors.push('receipt.signature.keyRefs must be 1 or 2 distinct key references');
    }
  }

  // --- envelope
  const e = value.envelope;
  if (!isPlainObject(e)) {
    errors.push('receipt.envelope must be an object');
  } else if (e.mode === 'object' || e.mode === 'array') {
    unknownKeys('receipt.envelope', e, ['mode']);
  } else if (e.mode === 'field') {
    unknownKeys('receipt.envelope', e, ['mode', 'path']);
    if (!isValidReceiptPath(e.path)) errors.push('receipt.envelope.path must be a valid dot path');
  } else {
    errors.push('receipt.envelope.mode must be one of object, array, field');
  }

  // --- fields
  const f = value.fields;
  if (!isPlainObject(f)) {
    errors.push('receipt.fields must be an object');
  } else {
    const names = [
      'clientReference',
      'status',
      'providerMessageId',
      'eventId',
      'occurredAt',
      'errorCode',
    ];
    unknownKeys('receipt.fields', f, names);
    for (const name of names) {
      const required = name === 'clientReference' || name === 'status';
      if (f[name] === undefined) {
        if (required) errors.push(`receipt.fields.${name} is required`);
        continue;
      }
      if (!isValidReceiptPath(f[name]))
        errors.push(`receipt.fields.${name} must be a valid dot path`);
    }
  }

  const occurredAtFormat = value.occurredAtFormat ?? 'iso8601';
  if (!oneOf(HTTP_RECEIPT_OCCURRED_AT_FORMATS, occurredAtFormat)) {
    errors.push(
      `receipt.occurredAtFormat must be one of ${HTTP_RECEIPT_OCCURRED_AT_FORMATS.join(', ')}`,
    );
  }

  // --- status map
  const statusMap: Record<string, NormalizedDeliveryEventKind> = Object.create(null) as Record<
    string,
    NormalizedDeliveryEventKind
  >;
  const m = value.statusMap;
  if (!isPlainObject(m)) {
    errors.push('receipt.statusMap must be an object');
  } else {
    const keys = Object.keys(m);
    if (keys.length < 1 || keys.length > HTTP_RECEIPT_LIMITS.MAX_STATUS_MAP_ENTRIES) {
      errors.push(
        `receipt.statusMap must have 1 to ${HTTP_RECEIPT_LIMITS.MAX_STATUS_MAP_ENTRIES} entries`,
      );
    }
    for (const key of keys) {
      if (!STATUS_WORD.test(key)) {
        errors.push(`receipt.statusMap key '${safeKey(key)}' is not a valid status word`);
        continue;
      }
      const kind = m[key];
      if (!oneOf(['delivered', 'undelivered', 'read', 'informational'] as const, kind)) {
        errors.push(
          `receipt.statusMap['${safeKey(key)}'] must be delivered, undelivered, read or informational`,
        );
        continue;
      }
      if (kind === 'read' && channel === 'sms') {
        errors.push('receipt.statusMap may not map to read on the sms channel');
      }
      const upper = key.toUpperCase();
      if (upper in statusMap) {
        errors.push(`receipt.statusMap key '${safeKey(key)}' repeats another key ignoring case`);
      }
      statusMap[upper] = kind;
    }
    const kinds = Object.values(statusMap);
    if (!kinds.includes('delivered') && !kinds.includes('undelivered')) {
      errors.push('receipt.statusMap must map at least one status to delivered or undelivered');
    }
  }

  if (errors.length > 0) return { valid: false, errors };

  const sig = s as Record<string, unknown>;
  const env = e as Record<string, unknown>;
  const fl = f as Record<string, string | undefined>;
  const profile: HttpReceiptProfile = Object.freeze({
    signature: Object.freeze({
      algorithm: sig.algorithm as HttpReceiptAlgorithm,
      header: sig.header as string,
      encoding: sig.encoding as HttpReceiptSignatureEncoding,
      prefix: (sig.prefix as string | undefined) ?? '',
      timestampHeader: sig.timestampHeader as string,
      timestampUnit: (sig.timestampUnit as HttpReceiptTimestampUnit | undefined) ?? 'seconds',
      separator: (sig.separator as HttpReceiptSeparator | undefined) ?? '.',
      replayWindowSeconds:
        (sig.replayWindowSeconds as number | undefined) ?? WEBHOOK_REPLAY_WINDOW_SECONDS,
      keyRefs: Object.freeze([...(sig.keyRefs as string[])]),
    }),
    envelope: Object.freeze(
      env.mode === 'field'
        ? { mode: 'field' as const, path: env.path as string }
        : { mode: env.mode as 'object' | 'array' },
    ),
    fields: Object.freeze({
      clientReference: fl.clientReference!,
      status: fl.status!,
      ...(fl.providerMessageId !== undefined ? { providerMessageId: fl.providerMessageId } : {}),
      ...(fl.eventId !== undefined ? { eventId: fl.eventId } : {}),
      ...(fl.occurredAt !== undefined ? { occurredAt: fl.occurredAt } : {}),
      ...(fl.errorCode !== undefined ? { errorCode: fl.errorCode } : {}),
    }),
    occurredAtFormat: occurredAtFormat as HttpReceiptOccurredAtFormat,
    statusMap: Object.freeze(statusMap),
  });
  return { valid: true, errors: [], profile };
}

function safeKey(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_.-]/g, '?');
  return cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned;
}
