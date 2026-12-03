import { createHmac } from 'node:crypto';

import type { RawWebhookRequest } from '@acc/contracts';

import {
  HttpReceiptKeyError,
  parseHttpReceipt,
  signHttpReceipt,
  verifyHttpReceipt,
} from './http-receipt';
import { validateHttpReceiptProfile, type HttpReceiptProfile } from './profile';

/** W1-5: verifier and parser. Synthetic keys and identifiers only. */
const KEY = Buffer.alloc(32, 7);
const OLD_KEY = Buffer.alloc(32, 9);
const NOW = new Date('2026-11-27T10:00:00.000Z');
const T = String(NOW.getTime() / 1000);
const REF = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

function profile(
  patch: Record<string, unknown> = {},
  sig: Record<string, unknown> = {},
): HttpReceiptProfile {
  const r = validateHttpReceiptProfile(
    {
      signature: {
        algorithm: 'hmac-sha256',
        header: 'x-vendor-signature',
        encoding: 'hex',
        timestampHeader: 'x-vendor-timestamp',
        keyRefs: ['receipts/test/current'],
        ...sig,
      },
      envelope: { mode: 'field', path: 'data.events' },
      fields: {
        clientReference: 'meta.ref',
        status: 'status',
        providerMessageId: 'msgid',
        eventId: 'eid',
        occurredAt: 'at',
        errorCode: 'err',
      },
      statusMap: { DELIVRD: 'delivered', UNDELIV: 'undelivered', EXPIRED: 'undelivered' },
      ...patch,
    },
    'sms',
  );
  if (!r.profile) throw new Error(r.errors.join('; '));
  return r.profile;
}

const body = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function request(
  p: HttpReceiptProfile,
  raw: Uint8Array,
  opts: { key?: Buffer; t?: string; headers?: Record<string, string | string[]> } = {},
): RawWebhookRequest {
  const t = opts.t ?? T;
  return {
    headers: {
      'x-vendor-signature': signHttpReceipt(p, opts.key ?? KEY, t, raw),
      'x-vendor-timestamp': t,
      ...opts.headers,
    },
    rawBody: raw,
    receivedAt: NOW,
  };
}

describe('verifyHttpReceipt (W1-5)', () => {
  const p = profile();
  const raw = body({ data: { events: [] } });

  it('verifies HMAC-SHA256 over "<t>.<raw body>"', () => {
    const req = request(p, raw);
    const expected = createHmac('sha256', KEY).update(`${T}.`).update(raw).digest('hex');
    expect(req.headers['x-vendor-signature']).toBe(expected);
    expect(verifyHttpReceipt(p, [KEY], req)).toEqual({ verified: true, signatureTimestamp: NOW });
  });

  it('verifies over the exact bytes: whitespace-only re-serialisation fails', () => {
    const req = request(p, raw);
    const reformatted = new TextEncoder().encode(JSON.stringify({ data: { events: [] } }, null, 1));
    expect(verifyHttpReceipt(p, [KEY], { ...req, rawBody: reformatted })).toEqual({
      verified: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a wrong key, a tampered timestamp or a tampered body as bad_signature', () => {
    expect(verifyHttpReceipt(p, [KEY], request(p, raw, { key: OLD_KEY }))).toEqual({
      verified: false,
      reason: 'bad_signature',
    });
    const req = request(p, raw);
    expect(
      verifyHttpReceipt(p, [KEY], {
        ...req,
        headers: { ...req.headers, 'x-vendor-timestamp': String(Number(T) + 1) },
      }),
    ).toEqual({ verified: false, reason: 'bad_signature' });
    expect(
      verifyHttpReceipt(p, [KEY], { ...req, rawBody: body({ data: { events: [1] } }) }),
    ).toEqual({ verified: false, reason: 'bad_signature' });
  });

  it('checks the signature before freshness: a forged stale request is bad_signature', () => {
    const stale = String(Number(T) - 3600);
    expect(verifyHttpReceipt(p, [KEY], request(p, raw, { key: OLD_KEY, t: stale }))).toEqual({
      verified: false,
      reason: 'bad_signature',
    });
    expect(verifyHttpReceipt(p, [KEY], request(p, raw, { t: stale }))).toEqual({
      verified: false,
      reason: 'stale_timestamp',
    });
  });

  it('enforces the replay window both ways, inclusive at the edge', () => {
    expect(
      verifyHttpReceipt(p, [KEY], request(p, raw, { t: String(Number(T) + 300) })).verified,
    ).toBe(true);
    expect(verifyHttpReceipt(p, [KEY], request(p, raw, { t: String(Number(T) + 301) }))).toEqual({
      verified: false,
      reason: 'stale_timestamp',
    });
    const narrow = profile({}, { replayWindowSeconds: 30 });
    expect(
      verifyHttpReceipt(narrow, [KEY], request(narrow, raw, { t: String(Number(T) - 31) })),
    ).toEqual({ verified: false, reason: 'stale_timestamp' });
  });

  it('accepts either key during a rotation', () => {
    expect(verifyHttpReceipt(p, [KEY, OLD_KEY], request(p, raw, { key: OLD_KEY })).verified).toBe(
      true,
    );
    expect(verifyHttpReceipt(p, [KEY, OLD_KEY], request(p, raw)).verified).toBe(true);
  });

  it('supports HMAC-SHA512, base64, a prefix, milliseconds and another separator', () => {
    const q = profile(
      {},
      {
        algorithm: 'hmac-sha512',
        encoding: 'base64',
        prefix: 'v1=',
        timestampUnit: 'milliseconds',
        separator: ':',
      },
    );
    const t = String(NOW.getTime());
    const req = request(q, raw, { t });
    const expected = createHmac('sha512', KEY).update(`${t}:`).update(raw).digest('base64');
    expect(req.headers['x-vendor-signature']).toBe(`v1=${expected}`);
    expect(verifyHttpReceipt(q, [KEY], req)).toEqual({ verified: true, signatureTimestamp: NOW });
  });

  it('reads headers case-insensitively', () => {
    const req = request(p, raw);
    const headers = {
      'X-Vendor-Signature': req.headers['x-vendor-signature'] as string,
      'X-VENDOR-TIMESTAMP': T,
    };
    expect(verifyHttpReceipt(p, [KEY], { ...req, headers }).verified).toBe(true);
  });

  it.each<[string, (h: Record<string, unknown>) => Record<string, unknown>, string]>([
    ['no signature header', ({ 'x-vendor-signature': _s, ...h }) => h, 'missing_signature'],
    ['no timestamp header', ({ 'x-vendor-timestamp': _t, ...h }) => h, 'missing_signature'],
    [
      'a repeated signature header',
      (h) => ({ ...h, 'x-vendor-signature': [h['x-vendor-signature'], h['x-vendor-signature']] }),
      'malformed',
    ],
    ['a non-numeric timestamp', (h) => ({ ...h, 'x-vendor-timestamp': '1e9' }), 'malformed'],
    ['a short signature', (h) => ({ ...h, 'x-vendor-signature': 'abcd' }), 'malformed'],
    ['a non-hex signature', (h) => ({ ...h, 'x-vendor-signature': 'z'.repeat(64) }), 'malformed'],
  ])('refuses %s as %s', (_n, mutate, reason) => {
    const req = request(p, raw);
    expect(
      verifyHttpReceipt(p, [KEY], {
        ...req,
        headers: mutate({ ...req.headers }) as RawWebhookRequest['headers'],
      }),
    ).toEqual({ verified: false, reason });
  });

  it('refuses a missing prefix as malformed', () => {
    const q = profile({}, { prefix: 'sha256=' });
    const req = request(q, raw);
    const bare = (req.headers['x-vendor-signature'] as string).slice('sha256='.length);
    expect(
      verifyHttpReceipt(q, [KEY], {
        ...req,
        headers: { ...req.headers, 'x-vendor-signature': bare },
      }),
    ).toEqual({ verified: false, reason: 'malformed' });
  });

  it('treats missing or weak keys as a configuration fault, never as a verdict', () => {
    const req = request(p, raw);
    expect(() => verifyHttpReceipt(p, [], req)).toThrow(HttpReceiptKeyError);
    expect(() => verifyHttpReceipt(p, [Buffer.alloc(16, 1)], req)).toThrow(HttpReceiptKeyError);
    expect(() => verifyHttpReceipt(p, [KEY, KEY, KEY], req)).toThrow(HttpReceiptKeyError);
  });
});

describe('parseHttpReceipt (W1-5)', () => {
  const p = profile();
  const parse = (value: unknown, q = p) =>
    parseHttpReceipt(q, { rawBody: body(value), receivedAt: NOW });
  const element = (patch: Record<string, unknown> = {}) => ({
    meta: { ref: REF.toUpperCase() },
    status: 'delivrd',
    msgid: 'abc-1',
    eid: 'evt-1',
    at: '2026-11-27T09:59:00+05:30',
    err: '000',
    ...patch,
  });

  it('normalises an element: mapped kind, upper-cased status, lower-cased reference, ISO time', () => {
    const r = parse({ data: { events: [element()] } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [e] = r.elements;
    expect(e).toMatchObject({
      ok: true,
      event: {
        kind: 'delivered',
        providerStatus: 'DELIVRD',
        clientReference: REF,
        providerEventId: 'evt-1',
        providerMessageId: 'abc-1',
        occurredAt: '2026-11-27T04:29:00.000Z',
        providerErrorCode: '000',
      },
    });
    // Canonical bytes: sorted keys of this element alone (the dedup fallback key).
    expect(new TextDecoder().decode(e!.canonicalBytes)).toBe(
      `{"at":"2026-11-27T09:59:00+05:30","eid":"evt-1","err":"000","meta":{"ref":"${REF.toUpperCase()}"},"msgid":"abc-1","status":"delivrd"}`,
    );
  });

  it('maps an unmapped status word to informational', () => {
    const r = parse({ data: { events: [element({ status: 'ACCEPTD' })] } });
    expect(r.ok && r.elements[0]).toMatchObject({
      ok: true,
      event: { kind: 'informational', providerStatus: 'ACCEPTD' },
    });
  });

  it('accepts numeric ids, statuses and codes, and unix timestamps', () => {
    const q = profile({ occurredAtFormat: 'unix_seconds', statusMap: { '2': 'delivered' } });
    const r = parse(
      { data: { events: [element({ status: 2, msgid: 12345, err: 0, at: 1_795_000_000 })] } },
      q,
    );
    expect(r.ok && r.elements[0]).toMatchObject({
      ok: true,
      event: {
        kind: 'delivered',
        providerMessageId: '12345',
        providerErrorCode: '0',
        occurredAt: new Date(1_795_000_000_000).toISOString(),
      },
    });
  });

  it('requires the echoed client reference: a provider message id alone is missing_reference (H-1)', () => {
    const { meta: _m, ...noRef } = element();
    const r = parse({ data: { events: [noRef] } });
    expect(r.ok && r.elements[0]).toEqual({
      ok: false,
      reason: 'missing_reference',
      canonicalBytes: expect.any(Uint8Array),
      providerEventId: 'evt-1',
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a non-UUID reference', { meta: { ref: 'abc' } }, 'invalid_field'],
    ['a missing status', { status: undefined }, 'unknown_kind'],
    ['an object status', { status: { x: 1 } }, 'invalid_field'],
    ['an over-long message id', { msgid: 'x'.repeat(256) }, 'invalid_field'],
    ['a control character', { msgid: 'a\nb' }, 'invalid_field'],
    ['an unparseable time', { at: 'yesterday' }, 'invalid_field'],
    ['a non-integer number', { msgid: 1.5 }, 'invalid_field'],
  ])('refuses %s per element', (_n, patch, reason) => {
    const el = JSON.parse(JSON.stringify(element(patch))) as unknown;
    const r = parse({ data: { events: [el, element()] } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.elements[0]).toMatchObject({ ok: false, reason });
    expect(r.elements[1]!.ok).toBe(true);
  });

  it('refuses a non-object element and reads own properties only', () => {
    const r = parse({
      data: {
        events: [
          'x',
          JSON.parse('{"__proto__":{"status":"DELIVRD"},"meta":{"ref":"' + REF + '"}}'),
        ],
      },
    });
    expect(r.ok && r.elements.map((e) => (e.ok ? 'ok' : e.reason))).toEqual([
      'invalid_field',
      'unknown_kind',
    ]);
  });

  it('refuses at request level: not JSON, bad envelope, too many events', () => {
    expect(parseHttpReceipt(p, { rawBody: Uint8Array.of(0xff, 0xfe), receivedAt: NOW })).toEqual({
      ok: false,
      reason: 'not_json',
    });
    expect(
      parseHttpReceipt(p, { rawBody: new TextEncoder().encode('{'), receivedAt: NOW }),
    ).toEqual({ ok: false, reason: 'not_json' });
    expect(parse({ data: { events: [] } })).toEqual({ ok: false, reason: 'bad_envelope' });
    expect(parse({ data: {} })).toEqual({ ok: false, reason: 'bad_envelope' });
    expect(parse([element()])).toEqual({ ok: false, reason: 'bad_envelope' });
    expect(parse({ data: { events: Array.from({ length: 101 }, () => element()) } })).toEqual({
      ok: false,
      reason: 'too_many_events',
    });
    expect(parse({ data: { events: Array.from({ length: 100 }, () => element()) } }).ok).toBe(true);
  });

  it('supports the object and array envelopes', () => {
    const asObject = profile({ envelope: { mode: 'object' } });
    expect(parse(element(), asObject)).toMatchObject({ ok: true, elements: [{ ok: true }] });
    expect(parse([element()], asObject)).toEqual({ ok: false, reason: 'bad_envelope' });
    const asArray = profile({ envelope: { mode: 'array' } });
    expect(parse([element(), element()], asArray)).toMatchObject({
      ok: true,
      elements: [{ ok: true }, { ok: true }],
    });
    expect(parse(element(), asArray)).toEqual({ ok: false, reason: 'bad_envelope' });
  });

  it('never returns the recipient or content fields a provider might include', () => {
    const r = parse({
      data: { events: [element({ to: '+919000000001', text: 'Your OTP is 123456' })] },
    });
    expect(r.ok && JSON.stringify(r.elements[0]!.ok && r.elements[0]!.event)).not.toMatch(
      /919000000001|OTP/,
    );
  });
});
