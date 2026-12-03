import {
  parseSmppRuntimeConfig,
  SMPP_RUNTIME_CONFIG_MAX_BYTES,
  SMPP_RUNTIME_CONFIG_MAX_PROVIDERS,
} from './runtime-config';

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
});
