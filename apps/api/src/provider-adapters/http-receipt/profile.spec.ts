import { validateHttpReceiptProfile } from './profile';

/** W1-5: the signed HTTP receipt profile validator. */
const VALID = {
  signature: {
    algorithm: 'hmac-sha256',
    header: 'x-vendor-signature',
    encoding: 'hex',
    timestampHeader: 'x-vendor-timestamp',
    keyRefs: ['receipts/test/current'],
  },
  envelope: { mode: 'field', path: 'data.events' },
  fields: { clientReference: 'ref', status: 'status', providerMessageId: 'msgid' },
  statusMap: { DELIVRD: 'delivered', undeliv: 'undelivered' },
};

const withPatch = (path: string[], value: unknown) => {
  const copy = JSON.parse(JSON.stringify(VALID)) as Record<string, unknown>;
  let node = copy;
  for (const k of path.slice(0, -1)) node = node[k] as Record<string, unknown>;
  if (value === undefined) delete node[path.at(-1)!];
  else node[path.at(-1)!] = value;
  return copy;
};

describe('validateHttpReceiptProfile (W1-5)', () => {
  it('accepts a profile and applies the defaults', () => {
    const r = validateHttpReceiptProfile(VALID, 'sms');
    expect(r.errors).toEqual([]);
    expect(r.profile).toEqual({
      signature: {
        algorithm: 'hmac-sha256',
        header: 'x-vendor-signature',
        encoding: 'hex',
        prefix: '',
        timestampHeader: 'x-vendor-timestamp',
        timestampUnit: 'seconds',
        separator: '.',
        replayWindowSeconds: 300,
        keyRefs: ['receipts/test/current'],
      },
      envelope: { mode: 'field', path: 'data.events' },
      fields: { clientReference: 'ref', status: 'status', providerMessageId: 'msgid' },
      occurredAtFormat: 'iso8601',
      statusMap: { DELIVRD: 'delivered', UNDELIV: 'undelivered' },
    });
  });

  it.each<[string, string[], unknown]>([
    ['an unknown top-level key (no secret smuggling)', ['signingKey'], 'abc'],
    ['an unknown signature key', ['signature', 'secret'], 'abc'],
    ['an unknown algorithm', ['signature', 'algorithm'], 'md5'],
    ['an upper-case header', ['signature', 'header'], 'X-Sig'],
    ['a header in the x-acc- namespace', ['signature', 'header'], 'x-acc-webhook-ingress-key'],
    [
      'the same header for signature and timestamp',
      ['signature', 'timestampHeader'],
      'x-vendor-signature',
    ],
    [
      'a missing timestamp header (replay protection is mandatory)',
      ['signature', 'timestampHeader'],
      undefined,
    ],
    ['a replay window above the platform maximum', ['signature', 'replayWindowSeconds'], 301],
    ['a zero replay window', ['signature', 'replayWindowSeconds'], 0],
    ['no key reference', ['signature', 'keyRefs'], []],
    ['three key references', ['signature', 'keyRefs'], ['a', 'b', 'c']],
    ['duplicate key references', ['signature', 'keyRefs'], ['a', 'a']],
    ['a key reference with whitespace', ['signature', 'keyRefs'], ['has space']],
    ['a prefix with spaces', ['signature', 'prefix'], 'sha 256='],
    ['an unknown separator', ['signature', 'separator'], '|'],
    ['an unknown envelope mode', ['envelope', 'mode'], 'ndjson'],
    ['a prototype path', ['envelope', 'path'], '__proto__.x'],
    ['a too-deep path', ['envelope', 'path'], 'a.b.c.d.e.f'],
    ['no client-reference mapping (H-1)', ['fields', 'clientReference'], undefined],
    ['no status mapping', ['fields', 'status'], undefined],
    ['an invalid field path', ['fields', 'eventId'], 'a..b'],
    ['an unknown field', ['fields', 'recipient'], 'to'],
    ['an unknown occurredAt format', ['occurredAtFormat'], 'rfc2822'],
    ['an empty status map', ['statusMap'], {}],
    ['an unknown kind', ['statusMap'], { DELIVRD: 'billed' }],
    ['a map with no delivered or undelivered outcome', ['statusMap'], { ACCEPTD: 'informational' }],
    [
      'status keys equal ignoring case',
      ['statusMap'],
      { DELIVRD: 'delivered', delivrd: 'delivered' },
    ],
  ])('refuses %s', (_name, path, value) => {
    const r = validateHttpReceiptProfile(withPatch(path, value), 'sms');
    expect(r.valid).toBe(false);
    expect(r.profile).toBeUndefined();
  });

  it('refuses read on the sms channel only', () => {
    const map = { DELIVRD: 'delivered', READ: 'read' };
    expect(validateHttpReceiptProfile(withPatch(['statusMap'], map), 'sms').errors).toEqual([
      'receipt.statusMap may not map to read on the sms channel',
    ]);
    expect(validateHttpReceiptProfile(withPatch(['statusMap'], map), 'rcs').valid).toBe(true);
  });

  it('never echoes values in errors', () => {
    const leak = 'super-secret-signing-key-material';
    const r = validateHttpReceiptProfile(withPatch(['signature', 'keyRefs'], [`${leak} x`]), 'sms');
    expect(JSON.stringify(r)).not.toContain(leak);
  });

  it('accepts the object and array envelopes, and two keys during a rotation', () => {
    expect(
      validateHttpReceiptProfile(withPatch(['envelope'], { mode: 'object' }), 'sms').valid,
    ).toBe(true);
    expect(
      validateHttpReceiptProfile(withPatch(['envelope'], { mode: 'array' }), 'sms').valid,
    ).toBe(true);
    expect(
      validateHttpReceiptProfile(withPatch(['envelope'], { mode: 'array', path: 'x' }), 'sms')
        .valid,
    ).toBe(false);
    expect(
      validateHttpReceiptProfile(withPatch(['signature', 'keyRefs'], ['k/new', 'k/old']), 'sms')
        .valid,
    ).toBe(true);
  });
});
