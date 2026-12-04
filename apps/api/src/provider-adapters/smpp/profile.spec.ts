import { PROVIDER_CREDENTIAL_REFERENCE } from '../../secrets/provider-credential';
import {
  isPermittedSmppHostSyntax,
  SMPP_CREDENTIAL_REFERENCE,
  SMPP_PROFILE_DEFAULTS,
  validateSmppProfile,
} from './profile';

/** W1-1: the SMPP profile validator. Synthetic values only; no real host or credential. */
const VALID_SMPP_PROFILE = {
  host: 'smsc.test.invalid',
  port: 2775,
  systemId: 'acctest',
  credentialRef: 'env:SMPP_TEST_BIND_REF',
  dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
} as const;

describe('validateSmppProfile (W1-1)', () => {
  it('accepts a minimal profile and applies the defaults', () => {
    const r = validateSmppProfile(VALID_SMPP_PROFILE);
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.profile).toMatchObject({
      transport: 'tls',
      bindMode: 'transceiver',
      windowSize: SMPP_PROFILE_DEFAULTS.windowSize,
      concatenation: 'udh',
      registeredDelivery: 1,
      sourceAddress: { ton: 5, npi: 0 },
      destinationAddress: { ton: 1, npi: 1 },
      receiptMessageIdFormat: 'as_is',
      commandStatusOverrides: {},
    });
    expect(Object.isFrozen(r.profile)).toBe(true);
  });

  it('accepts a full profile (IPv4, IPv6, sar, tm chain, client-reference TLV, overrides)', () => {
    for (const host of ['10.0.0.5', 'fd00::5']) {
      const r = validateSmppProfile({
        ...VALID_SMPP_PROFILE,
        host,
        transport: 'tcp',
        bindMode: 'transmitter',
        systemType: 'ACC',
        windowSize: 50,
        enquireLinkIntervalSeconds: 60,
        responseTimeoutMs: 5000,
        reconnect: { initialDelayMs: 500, maxDelayMs: 30_000 },
        throughputPerSecond: 100,
        sourceAddress: { ton: 5, npi: 0 },
        destinationAddress: { ton: 1, npi: 1 },
        concatenation: 'sar',
        registeredDelivery: 2,
        dlt: {
          entityIdTag: 0x1400,
          templateIdTag: 0x1401,
          tmChain: { tag: 0x1402, value: '1001,1002' },
          valueFormat: 'c_octet',
        },
        clientReferenceTlvTag: 0x1500,
        receiptMessageIdFormat: 'hex_to_decimal',
        commandStatusOverrides: { '0x00000401': 'RATE_LIMITED' },
      });
      expect(r.errors).toEqual([]);
    }
  });

  it('refuses anything not an object', () => {
    for (const v of [null, [], 'x', 1]) expect(validateSmppProfile(v).valid).toBe(false);
  });

  it('refuses a secret under any other key, without echoing its value', () => {
    const secret = 'S3cr3t-Value-Never-Echoed';
    for (const key of ['password', 'secret', 'bindPassword']) {
      const r = validateSmppProfile({ ...VALID_SMPP_PROFILE, [key]: secret });
      expect(r.valid).toBe(false);
      expect(r.errors).toEqual([`smpp profile field '${key}' is not supported`]);
      expect(JSON.stringify(r)).not.toContain(secret);
    }
  });

  it('never echoes invalid values in its errors', () => {
    const secret = 'pa ss://word@leak';
    const r = validateSmppProfile({
      ...VALID_SMPP_PROFILE,
      host: secret,
      systemId: secret.repeat(2),
      systemType: secret,
    });
    expect(r.valid).toBe(false);
    expect(r.errors.length).toBe(3);
    expect(JSON.stringify(r.errors)).not.toContain('word');
    expect(r.profile).toBeUndefined();
  });

  it('bounds unknown key names shown in errors', () => {
    const r = validateSmppProfile({ ...VALID_SMPP_PROFILE, ['x'.repeat(100) + ' <y>']: 1 });
    expect(r.errors[0]!.length).toBeLessThan(100);
  });

  it.each([
    ['https://smsc.test.invalid', 'scheme'],
    ['user:pw@smsc.test.invalid', 'userinfo'],
    ['smsc.test.invalid:2775', 'port'],
    ['smsc .test', 'space'],
    ['', 'empty'],
  ])('refuses the host %s (%s)', (host) => {
    expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, host }).errors).toEqual([
      'smpp.host must be a host name or IP address, without scheme, port or userinfo',
    ]);
  });

  it.each([0, 65_536, 1.5, '2775'])('refuses the port %p', (port) => {
    expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, port }).valid).toBe(false);
  });

  it('refuses a system_id over 15 characters (C-Octet 16 with NUL)', () => {
    expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, systemId: 'a'.repeat(15) }).valid).toBe(
      true,
    );
    expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, systemId: 'a'.repeat(16) }).valid).toBe(
      false,
    );
  });

  it('refuses out-of-range timing and window settings', () => {
    const bad = [
      { windowSize: 0 },
      { windowSize: 101 },
      { enquireLinkIntervalSeconds: 5 },
      { responseTimeoutMs: 999 },
      { throughputPerSecond: 0 },
      { reconnect: { initialDelayMs: 5000, maxDelayMs: 1000 } },
      { reconnect: { initialDelayMs: 500 } },
      { reconnect: { initialDelayMs: 500, maxDelayMs: 5000, jitter: true } },
      // A response timeout must undercut the enquire_link interval.
      { enquireLinkIntervalSeconds: 10, responseTimeoutMs: 10_000 },
    ];
    for (const patch of bad) {
      expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, ...patch }).valid).toBe(false);
    }
  });

  it('refuses unknown enumerations', () => {
    for (const patch of [
      { transport: 'ssl' },
      { bindMode: 'receiver' },
      { concatenation: 'auto' },
      { registeredDelivery: 3 },
      { receiptMessageIdFormat: 'base64' },
      { sourceAddress: { ton: 7, npi: 0 } },
      { destinationAddress: { ton: 1, npi: 2 } },
      { sourceAddress: { ton: 5, npi: 0, addr: 'X' } },
    ]) {
      expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, ...patch }).valid).toBe(false);
    }
  });

  it('requires vendor-range DLT TLV tags, distinct from each other and from the client-reference tag', () => {
    const withDlt = (dlt: object, extra: object = {}) =>
      validateSmppProfile({ ...VALID_SMPP_PROFILE, dlt, ...extra });
    expect(
      withDlt({ entityIdTag: 0x0424, templateIdTag: 0x1401, valueFormat: 'octet' }).valid,
    ).toBe(false);
    expect(
      withDlt({ entityIdTag: 0x1400, templateIdTag: 0x4000, valueFormat: 'octet' }).valid,
    ).toBe(false);
    expect(
      withDlt({ entityIdTag: 0x1400, templateIdTag: 0x1400, valueFormat: 'octet' }).errors,
    ).toEqual(['smpp.dlt.templateIdTag repeats the TLV tag of smpp.dlt.entityIdTag']);
    expect(
      withDlt(
        { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
        { clientReferenceTlvTag: 0x1401 },
      ).valid,
    ).toBe(false);
    expect(withDlt({ entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'hex' }).valid).toBe(
      false,
    );
    expect(
      withDlt({
        entityIdTag: 0x1400,
        templateIdTag: 0x1401,
        valueFormat: 'octet',
        tmChain: { tag: 0x1402, value: 'abc' },
      }).valid,
    ).toBe(false);
    expect(
      withDlt({ entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet', extra: 1 }).valid,
    ).toBe(false);
  });

  it('allows command_status overrides only in the vendor range, with a known category', () => {
    const o = (commandStatusOverrides: object) =>
      validateSmppProfile({ ...VALID_SMPP_PROFILE, commandStatusOverrides }).valid;
    expect(o({ '0x00000400': 'PROVIDER_ERROR', '0x000004ff': 'INVALID_RECIPIENT' })).toBe(true);
    expect(o({ '0x00000058': 'INVALID_REQUEST' })).toBe(false); // standard code: fixed
    expect(o({ '0x00000500': 'UNKNOWN' })).toBe(false);
    expect(o({ '0x400': 'UNKNOWN' })).toBe(false);
    expect(o({ '0x00000400': 'TIMEOUT' })).toBe(false); // not a provider-response category
    expect(o({ '0x00000400': 'CONFIGURATION_ERROR' })).toBe(false);
  });

  it('requires a <backend>:<locator> credential reference and never echoes it', () => {
    const { credentialRef: _omitted, ...withoutRef } = VALID_SMPP_PROFILE;
    expect(validateSmppProfile(withoutRef).errors).toEqual([
      'smpp.credentialRef must be a <backend>:<locator> reference',
    ]);
    for (const credentialRef of [
      'plain-password-value',
      'ENV:UPPER',
      'env:',
      'env:has space',
      'env:a@b',
      'env:' + 'x'.repeat(201),
      42,
    ]) {
      const r = validateSmppProfile({ ...VALID_SMPP_PROFILE, credentialRef });
      expect(r.valid).toBe(false);
      expect(JSON.stringify(r)).not.toContain('plain-password-value');
    }
    expect(validateSmppProfile(VALID_SMPP_PROFILE).profile?.credentialRef).toBe(
      'env:SMPP_TEST_BIND_REF',
    );
  });

  it('uses exactly the reference grammar the secrets module resolves', () => {
    expect(SMPP_CREDENTIAL_REFERENCE.source).toBe(PROVIDER_CREDENTIAL_REFERENCE.source);
    expect(SMPP_CREDENTIAL_REFERENCE.flags).toBe(PROVIDER_CREDENTIAL_REFERENCE.flags);
  });
});

/**
 * P0-REV-03: non-canonical IPv4 literals, unparseable IPv6 and zone identifiers are refused at
 * the syntax layer, before any DNS lookup. Each refused value below is one that `getaddrinfo`
 * would otherwise resolve to an address a reviewer would not recognise from the text.
 */
describe('smpp.host syntax hardening (P0-REV-03)', () => {
  const HOST_ERROR =
    'smpp.host must be a host name or IP address, without scheme, port or userinfo';

  it.each([
    'smsc.test.invalid',
    'smsc-1.carrier.test',
    '123.carrier.test',
    '0x1.carrier.test',
    'localhost',
    '203.0.113.10',
    '0.0.0.0',
    '255.255.255.255',
    '10.0.0.5',
    'fd00::5',
    '2001:db8::1',
    '::1',
    '64:ff9b::7f00:1',
    '::',
    '1::',
    '1:2:3:4:5:6:7::',
    '1:2:3:4:5:6:7:8',
    'FE80::ABCD',
  ])(
    'accepts the syntactically valid host %s (range policy is a resolution-time check)',
    (host) => {
      expect(isPermittedSmppHostSyntax(host)).toBe(true);
      expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, host }).valid).toBe(true);
    },
  );

  it.each([
    ['127.1', 'short form'],
    ['127.0.1', 'three-part form'],
    ['1.2.3', 'three-part form'],
    ['2130706433', 'single 32-bit integer'],
    ['0x7f000001', 'single hex integer'],
    ['0x7f.0.0.1', 'hex octet'],
    ['0X7F.0.0.1', 'upper-case hex octet'],
    ['0177.0.0.1', 'octal octet'],
    ['127.000.000.001', 'zero-padded octets'],
    ['01.2.3.4', 'leading zero'],
    ['256.0.0.1', 'octet out of range'],
    ['1.2.3.4.5', 'five parts'],
    ['carrier.test.0x10', 'numeric last label'],
    ['carrier.42', 'numeric last label'],
    ['0x', 'bare hex prefix'],
    ['fe80::1%eth0', 'zone identifier'],
    ['fe80::1%25eth0', 'URL-encoded zone identifier'],
    ['::ffff:127.0.0.1', 'embedded dotted quad'],
    ['[::1]', 'bracketed literal'],
    ['1::2::3', 'two compressions'],
    ['12345::1', 'group too long'],
    ['1:2:3:4:5:6:7:8:9', 'too many groups'],
    [':', 'lone colon'],
    ['smsc.test.invalid.', 'trailing dot'],
    [':1', 'single leading colon'],
    ['1:', 'single trailing colon'],
    ['1:2:3:4:5:6:7', 'seven groups without compression'],
    ['1:2:3:4:5:6:7:8::', 'compression with eight groups'],
    [':::', 'triple colon'],
  ])('refuses %s (%s)', (host) => {
    expect(isPermittedSmppHostSyntax(host)).toBe(false);
    expect(validateSmppProfile({ ...VALID_SMPP_PROFILE, host }).errors).toEqual([HOST_ERROR]);
  });
});
