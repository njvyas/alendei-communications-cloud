import {
  parseSmppRuntimeConfig,
  SMPP_RUNTIME_CONFIG_MAX_BYTES,
  SMPP_RUNTIME_CONFIG_MAX_PROVIDERS,
} from './runtime-config';
import { SmppAdapter, SmppReceiptProfileUnavailable } from './smpp.adapter';

/**
 * R-2 (03-Dec-2026): the SMPP runtime document is parsed strictly and its errors never quote a
 * value. Sentinel values below must never appear in any error.
 */
const SENTINEL = {
  host: 'smsc-sentinel-7c1e.example.test',
  systemId: 'sent7c1e',
  credentialRef: 'env:ACC_SMPP_SENTINEL_7C1E',
  providerId: '0193f2a0-7c1e-7000-8000-0000000007c1',
};

const profile = (patch: Record<string, unknown> = {}) => ({
  host: SENTINEL.host,
  port: 2776,
  systemId: SENTINEL.systemId,
  credentialRef: SENTINEL.credentialRef,
  dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
  ...patch,
});

const doc = (patch: Record<string, unknown> = {}, entry: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    providers: [{ providerId: SENTINEL.providerId, smpp: profile(), ...entry }],
    ...patch,
  });

function expectNoValues(errors: readonly string[]) {
  const all = errors.join('\n');
  for (const v of Object.values(SENTINEL)) expect(all).not.toContain(v);
  // Fragments, so a partial or case-changed echo is caught too.
  for (const v of ['sentinel-7c1e', 'sent7c1e', 'ACC_SMPP_SENTINEL', '7C1E', '0007c1']) {
    expect(all.toLowerCase()).not.toContain(v.toLowerCase());
  }
}

describe('parseSmppRuntimeConfig (R-2)', () => {
  it('accepts a valid document: one provider, profile defaults applied, no receipts', () => {
    const r = parseSmppRuntimeConfig(doc());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const config = r.providers.get(SENTINEL.providerId)!;
    expect(config.smpp).toMatchObject({
      host: SENTINEL.host,
      port: 2776,
      transport: 'tls',
      credentialRef: SENTINEL.credentialRef,
    });
    expect(config.receipts).toBeUndefined();
  });

  it.each([
    ['an unknown top-level key', doc({ extra: true })],
    ['a wrong version', doc({ version: 2 })],
    ['no providers', JSON.stringify({ version: 1, providers: [] })],
    ['an unknown provider key (a password field)', doc({}, { password: 'pw-sentinel' })],
    ['a signed HTTP receipt profile (R-3(b))', doc({}, { receipts: {} })],
    ['an unknown profile key', doc({}, { smpp: profile({ password: 'pw-sentinel' }) })],
    ['a provider id that is not a UUID', doc({}, { providerId: 'acme' })],
    ['an invalid profile value', doc({}, { smpp: profile({ port: 0 }) })],
    // Review R8-F2: a response timeout below the 1,000 ms profile minimum (and so below
    // SMPP_MIN_SUBMIT_RESPONSE_MS) cannot reach the adapter through the runtime document.
    [
      'a response timeout below the minimum',
      doc({}, { smpp: profile({ responseTimeoutMs: 499 }) }),
    ],
    [
      'a quoted fragment inside an unknown key',
      doc({}, { smpp: profile({ [`a'${SENTINEL.systemId}'b'c`]: 1 }) }),
    ],
    // Review R2-F2: the sentinels themselves in invalid positions.
    ['an invalid host', doc({}, { smpp: profile({ host: `${SENTINEL.host}/path?q=1` }) })],
    [
      'an over-long systemId',
      doc({}, { smpp: profile({ systemId: `${SENTINEL.systemId}x`.repeat(4) }) }),
    ],
    [
      'a credentialRef without a backend',
      doc({}, { smpp: profile({ credentialRef: SENTINEL.credentialRef.slice(4) }) }),
    ],
    ['an upper-case provider id', doc({}, { providerId: SENTINEL.providerId.toUpperCase() })],
    [
      'a sentinel as an unknown key name',
      doc({}, { smpp: profile({ [SENTINEL.credentialRef.slice(4)]: 1 }) }),
    ],
  ])('refuses %s, without quoting any value', (_name, text) => {
    const r = parseSmppRuntimeConfig(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.length).toBeGreaterThan(0);
    expectNoValues(r.errors);
    expect(r.errors.join('\n')).not.toContain('pw-sentinel');
  });

  it('names the R-3(b) reason when receipts are supplied', () => {
    const r = parseSmppRuntimeConfig(doc({}, { receipts: {} }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toMatch(/informational evidence only \(R-3\(b\)\)/);
  });

  it('refuses a repeated provider id and too many providers', () => {
    const entry = { providerId: SENTINEL.providerId, smpp: profile() };
    const twice = parseSmppRuntimeConfig(JSON.stringify({ version: 1, providers: [entry, entry] }));
    expect(twice.ok).toBe(false);
    if (!twice.ok) {
      expect(twice.errors).toEqual(['providers[1].providerId repeats an earlier entry']);
    }
    const many = Array.from({ length: SMPP_RUNTIME_CONFIG_MAX_PROVIDERS + 1 }, () => entry);
    expect(parseSmppRuntimeConfig(JSON.stringify({ version: 1, providers: many })).ok).toBe(false);
  });

  it('refuses invalid JSON without the parser message (which can quote the input), and an oversized document', () => {
    const r = parseSmppRuntimeConfig(`{"version":1,"providers":[{"host":"${SENTINEL.host}",}]}`);
    expect(r).toEqual({ ok: false, errors: ['the document is not valid JSON'] });
    const big = parseSmppRuntimeConfig(' '.repeat(SMPP_RUNTIME_CONFIG_MAX_BYTES + 1));
    expect(big.ok).toBe(false);
    expect(parseSmppRuntimeConfig('[]').ok).toBe(false);
  });

  it('R-3(b): an adapter built from a parsed document has no trusted receipt path (review R2-F2)', async () => {
    const r = parseSmppRuntimeConfig(doc());
    if (!r.ok) throw new Error('expected a valid document');
    const receiptKeys = jest.fn(() => Promise.reject(new Error('never asked')));
    const adapter = new SmppAdapter({
      providers: r.providers,
      bindSecrets: { resolve: () => Promise.reject(new Error('n/a')), invalidate: () => undefined },
      receiptKeys,
    });
    const context = {
      providerId: SENTINEL.providerId,
      adapterKey: 'smpp',
      channel: 'sms' as const,
      capabilities: {},
    };
    await expect(adapter.verifyWebhook(context, {} as never)).rejects.toBeInstanceOf(
      SmppReceiptProfileUnavailable,
    );
    expect(() => adapter.parseWebhook(context, {} as never)).toThrow(SmppReceiptProfileUnavailable);
    expect(receiptKeys).not.toHaveBeenCalled();
    await adapter.closeAll();
  });
});
