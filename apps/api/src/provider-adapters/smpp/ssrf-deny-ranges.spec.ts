import { readFileSync } from 'node:fs';
import { BlockList, isIP, isIPv4 } from 'node:net';
import { join } from 'node:path';

/**
 * P0-REV-03 (ADR-013 §2.4 item 4): a SPECIFICATION test of the SSRF deny list. It parses the
 * machine-readable block in the ADR-013 amendment, pins its contents, and checks a reference
 * model of the resolution-time rule with `net.BlockList`. It is not the P2/P3 guard (that is
 * not implemented in P0); it fixes the policy that guard must meet:
 *   - every resolved address is checked, and one denied address refuses the host;
 *   - IPv4-mapped IPv6 is unwrapped and checked as IPv4;
 *   - IPv4-embedding IPv6 prefixes (NAT64, 6to4, Teredo, IPv4-compatible, SIIT) are denied outright;
 *   - zone-scoped addresses are refused.
 */
const ADR = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'docs/adr/ADR-013-AMENDMENT-MULTI-PROVIDER-SMPP.md',
);

function denyRanges(): { cidr: string; family: 'ipv4' | 'ipv6' }[] {
  const text = readFileSync(ADR, 'utf8');
  const block =
    /<!-- ssrf-deny-ranges:begin -->\n```text\n([\s\S]*?)```\n<!-- ssrf-deny-ranges:end -->/.exec(
      text,
    );
  if (!block) throw new Error('ADR-013 deny-range block not found');
  return block[1]!
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => {
      const cidr = line.split(/\s+/)[0]!;
      const [address, prefix] = cidr.split('/');
      const family = isIP(address!) === 4 ? 'ipv4' : 'ipv6';
      if (
        isIP(address!) === 0 ||
        !/^\d{1,3}$/.test(prefix!) ||
        Number(prefix) > (family === 'ipv4' ? 32 : 128)
      )
        throw new Error(`malformed deny range: ${cidr}`);
      return { cidr, family };
    });
}

function blockList(): BlockList {
  const list = new BlockList();
  for (const { cidr, family } of denyRanges()) {
    const [address, prefix] = cidr.split('/');
    list.addSubnet(address!, Number(prefix), family);
  }
  return list;
}

const LIST = blockList();
const MAPPED = /^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i;

/** Reference model of the per-address rule. */
function isDenied(address: string): boolean {
  if (address.includes('%')) return true; // zone identifier
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    const m = MAPPED.exec(address);
    if (m) {
      const v4 =
        m[1] ??
        [m[2]!, m[3]!]
          .map((h) => h.padStart(4, '0'))
          .flatMap((h) => [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2), 16)])
          .join('.');
      return LIST.check(v4, 'ipv4');
    }
    return LIST.check(address, 'ipv6');
  }
  return LIST.check(address, 'ipv4');
}

/** Reference model of the per-host rule: every resolved address must pass. */
const hostAdmitted = (resolved: readonly string[]) =>
  resolved.length > 0 && resolved.every((a) => !isDenied(a));

describe('SSRF deny ranges (ADR-013 §2.4; P0-REV-03)', () => {
  it('the ADR block parses and contains exactly the reviewed ranges', () => {
    expect(denyRanges().map((r) => r.cidr)).toEqual([
      '0.0.0.0/8',
      '10.0.0.0/8',
      '100.64.0.0/10',
      '127.0.0.0/8',
      '169.254.0.0/16',
      '172.16.0.0/12',
      '192.0.0.0/24',
      '192.0.2.0/24',
      '192.88.99.0/24',
      '192.168.0.0/16',
      '198.18.0.0/15',
      '198.51.100.0/24',
      '203.0.113.0/24',
      '224.0.0.0/4',
      '240.0.0.0/4',
      '255.255.255.255/32',
      '::/128',
      '::1/128',
      '::/96',
      '::ffff:0:0:0/96',
      '64:ff9b::/96',
      '64:ff9b:1::/48',
      '100::/64',
      '2001::/32',
      '2001:2::/48',
      '2001:db8::/32',
      '2002::/16',
      'fc00::/7',
      'fe80::/10',
      'fec0::/10',
      'ff00::/8',
    ]);
  });

  it.each([
    ['127.0.0.1', 'loopback'],
    ['169.254.169.254', 'cloud metadata'],
    ['10.1.2.3', 'private'],
    ['100.64.0.1', 'CGNAT'],
    ['192.0.0.8', 'IETF protocol assignments'],
    ['192.88.99.1', '6to4 relay'],
    ['198.18.0.1', 'benchmarking (low)'],
    ['198.19.255.254', 'benchmarking (high)'],
    ['203.0.113.7', 'documentation'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    ['::1', 'IPv6 loopback'],
    ['::', 'unspecified'],
    ['::7f00:1', 'IPv4-compatible 127.0.0.1'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback (dotted)'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback (hex)'],
    ['::ffff:a9fe:a9fe', 'IPv4-mapped metadata'],
    ['::ffff:0:7f00:1', 'SIIT IPv4-translated'],
    ['64:ff9b::7f00:1', 'NAT64 well-known'],
    ['64:ff9b::808:808', 'NAT64 well-known, even for a public IPv4'],
    ['64:ff9b:1::1', 'NAT64 local-use'],
    ['2002:7f00:1::', '6to4 embedding loopback'],
    ['2002:808:808::', '6to4 embedding a public IPv4'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo'],
    ['2001:2::1', 'IPv6 benchmarking'],
    ['2001:db8::1', 'IPv6 documentation'],
    ['100::1', 'discard-only'],
    ['fd12:3456::1', 'unique local'],
    ['fe80::1', 'link-local'],
    ['fe80::1%eth0', 'zone identifier'],
    ['fec0::1', 'site-local'],
    ['ff02::1', 'multicast'],
  ])('denies %s (%s)', (address) => {
    expect(isDenied(address)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '198.17.255.255',
    '198.20.0.1',
    '203.0.114.1',
    '2a00:1450:4001::1',
    '2606:4700::1111',
    '::ffff:808:808',
  ])('admits the public address %s', (address) => {
    expect(isDenied(address)).toBe(false);
    expect(isIPv4(address) || isIP(address) === 6).toBe(true);
  });

  it('refuses a host when ANY resolved address is denied (no filtering to the good ones)', () => {
    expect(hostAdmitted(['8.8.8.8'])).toBe(true);
    expect(hostAdmitted(['8.8.8.8', '2a00:1450:4001::1'])).toBe(true);
    expect(hostAdmitted(['8.8.8.8', '127.0.0.1'])).toBe(false);
    expect(hostAdmitted(['2a00:1450:4001::1', '64:ff9b::a00:1'])).toBe(false);
    expect(hostAdmitted([])).toBe(false);
  });

  it('documents re-resolution, redirects and the TLS servername rule in the ADR', () => {
    const adr = readFileSync(ADR, 'utf8');
    expect(adr).toContain('**Re-resolution on reconnect:**');
    expect(adr).toContain('**No redirects:**');
    expect(adr).toContain('`servername: originalHost`');
    expect(adr).toContain('`servername` is never set to an IP literal');
    expect(adr).toContain('`SMPP_CONNECTIVITY_PROBE_ENABLED`');
    expect(adr).toContain('**independent of `SMPP_ADAPTER_ENABLED`**');
  });
});
