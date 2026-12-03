/**
 * SMS Release 1, Wave 1 (W1-5) — the vendor-neutral signed HTTP receipt verifier and parser.
 *
 * These are the bodies of an adapter's `verifyWebhook` and `parseWebhook` (the Phase 5.0
 * `ProviderAdapter` hooks), with exactly their contract types: `RawWebhookRequest` →
 * `WebhookVerification`, then `VerifiedWebhook` → `ParsedWebhookRequest`. The existing ingress
 * calls them; its key check, size limit, rate limits, deduplication (`webhook_events`) and the
 * `acc_delivery` writer are untouched. There is no route, no store and no second trusted
 * pathway here (owner authorisation B-1, 27-Nov-2026).
 *
 * Verification, over the exact raw bytes, never a re-serialised body:
 *   signed content = `<timestamp header value><separator><raw body>`
 *   signature      = HMAC(algorithm, key, signed content), hex or base64, after an optional prefix
 * compared in constant time against each configured key (current, then previous during a
 * rotation). The signature is checked before the timestamp's freshness, so a forged request is
 * always `bad_signature`, never a clock hint. The body is not parsed during verification.
 *
 * Parsing is pure. Every element must carry ACC's client reference (the attempt id, a UUID):
 * a provider message id alone does not bind a receipt to an attempt (H-1), so such an element
 * is `missing_reference` and never reaches the delivery writer.
 *
 * Keys are resolved by the caller (`SecretsPort`) from `profile.signature.keyRefs`. Nothing
 * here logs, opens a connection or reads the clock except `receivedAt`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  WEBHOOK_MAX_EVENTS_PER_REQUEST,
  type MalformedWebhookElementReason,
  type NormalizedDeliveryEvent,
  type ParsedWebhookElement,
  type ParsedWebhookRequest,
  type RawWebhookRequest,
  type VerifiedWebhook,
  type WebhookVerification,
} from '@acc/contracts';

import { canonicalJson } from '../simulator-webhook';
import type { HttpReceiptAlgorithm, HttpReceiptProfile } from './profile';

/** Keys shorter than this are refused as configuration, before any request is judged. */
export const HTTP_RECEIPT_MIN_KEY_BYTES = 32;

/** The signing key material is missing or too weak: a configuration fault, never a verdict. */
export class HttpReceiptKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HttpReceiptKeyError';
  }
}

const ENCODER = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^[0-9]{1,13}$/;
const HEX = /^[0-9a-f]+$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const DIGEST_BYTES: Readonly<Record<HttpReceiptAlgorithm, number>> = {
  'hmac-sha256': 32,
  'hmac-sha512': 64,
};
const NODE_DIGEST: Readonly<Record<HttpReceiptAlgorithm, string>> = {
  'hmac-sha256': 'sha256',
  'hmac-sha512': 'sha512',
};

/** One header's single value; `undefined` when absent, `null` when repeated (ambiguous). */
function singleHeader(
  headers: RawWebhookRequest['headers'],
  name: string,
): string | null | undefined {
  let found: string | readonly string[] | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || value === undefined) continue;
    if (found !== undefined) return null;
    found = value;
  }
  if (found === undefined) return undefined;
  if (typeof found === 'string') return found;
  return found.length === 1 ? found[0] : null;
}

/** The raw signature bytes the provider computes (exported for fixtures and the fake provider). */
export function computeHttpReceiptSignature(
  algorithm: HttpReceiptAlgorithm,
  key: Uint8Array,
  timestamp: string,
  separator: string,
  rawBody: Uint8Array,
): Buffer {
  return createHmac(NODE_DIGEST[algorithm], key)
    .update(ENCODER.encode(`${timestamp}${separator}`))
    .update(rawBody)
    .digest();
}

/** The header value a conforming provider sends (prefix + encoded signature). */
export function signHttpReceipt(
  profile: HttpReceiptProfile,
  key: Uint8Array,
  timestamp: string,
  rawBody: Uint8Array,
): string {
  const sig = profile.signature;
  const raw = computeHttpReceiptSignature(sig.algorithm, key, timestamp, sig.separator, rawBody);
  return `${sig.prefix}${raw.toString(sig.encoding)}`;
}

function assertKeys(keys: readonly Uint8Array[]): void {
  if (keys.length < 1 || keys.length > 2) {
    throw new HttpReceiptKeyError('One or two receipt signing keys are required');
  }
  if (keys.some((k) => k.length < HTTP_RECEIPT_MIN_KEY_BYTES)) {
    throw new HttpReceiptKeyError(
      `Receipt signing keys must be at least ${HTTP_RECEIPT_MIN_KEY_BYTES} bytes`,
    );
  }
}

/**
 * `verifyWebhook` for a profile-described provider. `keys`: the resolved signing keys, current
 * first. Order of refusals: missing signature → malformed headers → bad signature → stale.
 */
export function verifyHttpReceipt(
  profile: HttpReceiptProfile,
  keys: readonly Uint8Array[],
  request: RawWebhookRequest,
): WebhookVerification {
  assertKeys(keys);
  const sig = profile.signature;

  const signatureHeader = singleHeader(request.headers, sig.header);
  if (signatureHeader === undefined) return { verified: false, reason: 'missing_signature' };
  const timestampHeader = singleHeader(request.headers, sig.timestampHeader);
  if (timestampHeader === undefined) return { verified: false, reason: 'missing_signature' };
  if (signatureHeader === null || timestampHeader === null) {
    return { verified: false, reason: 'malformed' };
  }

  const timestamp = timestampHeader.trim();
  if (!TIMESTAMP.test(timestamp)) return { verified: false, reason: 'malformed' };

  const value = signatureHeader.trim();
  if (!value.startsWith(sig.prefix)) return { verified: false, reason: 'malformed' };
  const encoded = value.slice(sig.prefix.length);
  const expectedLength = DIGEST_BYTES[sig.algorithm];
  if (sig.encoding === 'hex' ? !HEX.test(encoded) : !BASE64.test(encoded)) {
    return { verified: false, reason: 'malformed' };
  }
  const given = Buffer.from(encoded, sig.encoding);
  if (given.length !== expectedLength) return { verified: false, reason: 'malformed' };

  // Every key is tried, so the time taken does not reveal which one matched.
  let matched = false;
  for (const key of keys) {
    const expected = computeHttpReceiptSignature(
      sig.algorithm,
      key,
      timestamp,
      sig.separator,
      request.rawBody,
    );
    if (timingSafeEqual(expected, given)) matched = true;
  }
  if (!matched) return { verified: false, reason: 'bad_signature' };

  const millis = sig.timestampUnit === 'seconds' ? Number(timestamp) * 1000 : Number(timestamp);
  const signedAt = new Date(millis);
  if (Number.isNaN(signedAt.getTime())) return { verified: false, reason: 'malformed' };
  const skewSeconds = Math.abs(request.receivedAt.getTime() - millis) / 1000;
  if (skewSeconds > sig.replayWindowSeconds) return { verified: false, reason: 'stale_timestamp' };
  return { verified: true, signatureTimestamp: signedAt };
}

/** Reads a dot path through own properties only. */
function readPath(source: unknown, path: string): unknown {
  let current: unknown = source;
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** A string, or a safe integer rendered as a string; bounded; otherwise null. */
function scalar(value: unknown, max: number): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || value.length < 1 || value.length > max) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function occurredAt(value: unknown, profile: HttpReceiptProfile): string | null {
  let ms: number;
  if (profile.occurredAtFormat === 'iso8601') {
    if (typeof value !== 'string' || value.length > 64) return null;
    ms = Date.parse(value);
  } else {
    const n = typeof value === 'string' && /^[0-9]{1,13}$/.test(value) ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return null;
    ms = profile.occurredAtFormat === 'unix_seconds' ? n * 1000 : n;
  }
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseElement(element: unknown, profile: HttpReceiptProfile): ParsedWebhookElement {
  const canonicalBytes = ENCODER.encode(canonicalJson(element));
  if (element === null || typeof element !== 'object' || Array.isArray(element)) {
    return { ok: false, reason: 'invalid_field', canonicalBytes };
  }
  const f = profile.fields;
  const rawEventId = f.eventId !== undefined ? readPath(element, f.eventId) : undefined;
  const providerEventId = rawEventId === undefined ? undefined : scalar(rawEventId, 255);
  const malformed = (reason: MalformedWebhookElementReason): ParsedWebhookElement => ({
    ok: false,
    reason,
    canonicalBytes,
    ...(providerEventId ? { providerEventId } : {}),
  });
  if (rawEventId !== undefined && providerEventId === null) return malformed('invalid_field');

  const rawStatus = readPath(element, f.status);
  if (rawStatus === undefined) return malformed('unknown_kind');
  const status = scalar(rawStatus, 64);
  if (status === null) return malformed('invalid_field');

  const rawReference = readPath(element, f.clientReference);
  if (
    rawReference !== undefined &&
    !(typeof rawReference === 'string' && UUID.test(rawReference))
  ) {
    return malformed('invalid_field');
  }

  let providerMessageId: string | undefined;
  if (f.providerMessageId !== undefined) {
    const raw = readPath(element, f.providerMessageId);
    if (raw !== undefined) {
      const v = scalar(raw, 255);
      if (v === null) return malformed('invalid_field');
      providerMessageId = v;
    }
  }
  let occurred: string | undefined;
  if (f.occurredAt !== undefined) {
    const raw = readPath(element, f.occurredAt);
    if (raw !== undefined) {
      const v = occurredAt(raw, profile);
      if (v === null) return malformed('invalid_field');
      occurred = v;
    }
  }
  let errorCode: string | undefined;
  if (f.errorCode !== undefined) {
    const raw = readPath(element, f.errorCode);
    if (raw !== undefined && raw !== null && raw !== '') {
      const v = scalar(raw, 64);
      if (v === null) return malformed('invalid_field');
      errorCode = v;
    }
  }
  // H-1: the echoed client reference is what binds a receipt to an attempt.
  if (rawReference === undefined) return malformed('missing_reference');

  const word = status.toUpperCase();
  const event: NormalizedDeliveryEvent = {
    kind: Object.hasOwn(profile.statusMap, word) ? profile.statusMap[word]! : 'informational',
    providerStatus: word,
    clientReference: (rawReference as string).toLowerCase(),
    ...(providerEventId ? { providerEventId } : {}),
    ...(providerMessageId !== undefined ? { providerMessageId } : {}),
    ...(occurred !== undefined ? { occurredAt: occurred } : {}),
    ...(errorCode !== undefined ? { providerErrorCode: errorCode } : {}),
  };
  return { ok: true, event, canonicalBytes };
}

/** `parseWebhook` for a profile-described provider: per element, or a request-level refusal. */
export function parseHttpReceipt(
  profile: HttpReceiptProfile,
  verified: VerifiedWebhook,
): ParsedWebhookRequest {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(verified.rawBody));
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  let events: unknown;
  switch (profile.envelope.mode) {
    case 'object':
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, reason: 'bad_envelope' };
      }
      events = [body];
      break;
    case 'array':
      events = body;
      break;
    case 'field':
      events = readPath(body, profile.envelope.path);
      break;
  }
  if (!Array.isArray(events) || events.length === 0) return { ok: false, reason: 'bad_envelope' };
  if (events.length > WEBHOOK_MAX_EVENTS_PER_REQUEST) {
    return { ok: false, reason: 'too_many_events' };
  }
  return { ok: true, elements: events.map((e) => parseElement(e, profile)) };
}
