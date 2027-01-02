import { describe, it, expect } from 'vitest';
import { isBlockedAddress, isBlockedHostname, isAllowedHost, isReservedAddress, isReservedHostname, withoutBrackets } from '../ssrf.js';

// Test Connection may reach private networks (integration endpoints live there) but not loopback or cloud metadata.
describe('isReservedAddress', () => {
  it.each([
    '127.0.0.1', '0.0.0.0', '169.254.169.254', '224.0.0.1', '240.0.0.1', '192.0.0.1', '::1', '::', 'fe80::1', 'ff02::1',
    '::ffff:169.254.169.254', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe',
    // What a cloud itself answers on outside those ranges (AWS IPv6 IMDS, EKS pod identity, Alibaba, Google, Oracle, Azure).
    'fd00:ec2::254', 'fd00:ec2::23', '100.100.100.200', 'fd20:ce::254', 'fd00:c1::a9fe:a9fe', '168.63.129.16',
  ])('blocks %s', (addr) => {
    expect(isReservedAddress(addr)).toBe(true);
  });

  it.each([
    '10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', '198.18.0.1', 'fd00::1', 'fc00::1', '::ffff:10.0.0.1',
    '8.8.8.8', '2606:4700:4700::1111', 'fd20:ce::253', 'fd00:c1::1', '168.63.129.17',
  ])('allows the private or public address %s', (addr) => {
    expect(isReservedAddress(addr)).toBe(false);
  });

  it('returns false for non-IP input', () => {
    expect(isReservedAddress('example.com')).toBe(false);
  });
});

/** The same address in full, without leading zeros, in capitals, as a URL shortens it, and with its end as IPv4. */
function spellingsOf(groups: string): string[] {
  const full = groups.split(':').map((group) => group.padStart(4, '0'));
  const numbers = full.map((group) => Number.parseInt(group, 16));
  const short = numbers.map((number) => number.toString(16));
  const ipv4 = numbers.slice(6).flatMap((number) => [number >> 8, number & 0xff]).join('.');
  const compressed = new URL(`http://[${short.join(':')}]/`).hostname.slice(1, -1);
  return [full.join(':'), short.join(':'), compressed, [...short.slice(0, 6), ipv4].join(':')].flatMap((text) => [text, text.toUpperCase()]);
}

describe('how an address is written', () => {
  it.each([
    ['loopback', '0:0:0:0:0:0:0:1'],
    ['IPv4-mapped loopback', '0:0:0:0:0:ffff:7f00:1'],
    ['IPv4-compatible', '0:0:0:0:0:0:7f00:1'],
    ['IPv4-compatible with a public address', '0:0:0:0:0:0:808:808'],
    ['IPv4-translated', '0:0:0:0:ffff:0:a9fe:a9fe'],
    ['6to4', '2002:7f00:1:0:0:0:0:1'],
    ['6to4 with a public address', '2002:808:808:0:0:0:0:1'],
    ['NAT64', '64:ff9b:0:0:0:0:a9fe:a9fe'],
    ['local-use NAT64', '64:ff9b:1:0:0:0:a9fe:a9fe'],
    ['local-use NAT64 with a longer prefix', '64:ff9b:1:fffe:0:0:7f00:1'],
    ['link-local', 'fe80:0:0:0:0:0:0:abcd'],
  ])('treats a %s address as reserved in every spelling', (_form, groups) => {
    const spellings = spellingsOf(groups);

    expect(spellings.filter((text) => !isReservedAddress(text))).toEqual([]);
    expect(spellings.filter((text) => !isBlockedAddress(text))).toEqual([]);
    expect(spellings.filter((text) => !isReservedHostname(`[${text}]`))).toEqual([]);
    expect(spellings.filter((text) => !isBlockedHostname(`[${text}]`))).toEqual([]);
  });

  it.each(['2606:4700:4700:0:0:0:0:1111', '2a00:1450:4001:82a:0:0:0:200e', '0:0:0:0:0:ffff:808:808'])('allows the public address %s in every spelling', (groups) => {
    expect(spellingsOf(groups).filter((text) => isBlockedAddress(text) || isReservedAddress(text))).toEqual([]);
  });

  it('treats an address with a zone as the address', () => {
    expect(['fe80::1%eth0', '::1%1', '::ffff:127.0.0.1%1'].filter((text) => !isReservedAddress(text))).toEqual([]);
    expect(isReservedAddress('2606:4700:4700::1111%1')).toBe(false);
  });
});

// The first and last address of each block of the IANA special-purpose registries that is not globally reachable.
describe('the special-purpose registries', () => {
  it.each([
    ['0.0.0.0/8', '0.0.0.0', '0.255.255.255'],
    ['127.0.0.0/8', '127.0.0.0', '127.255.255.255'],
    ['169.254.0.0/16', '169.254.0.0', '169.254.255.255'],
    ['192.0.0.0/24', '192.0.0.0', '192.0.0.255'],
    ['192.0.2.0/24', '192.0.2.0', '192.0.2.255'],
    ['192.88.99.0/24', '192.88.99.0', '192.88.99.255'],
    ['198.51.100.0/24', '198.51.100.0', '198.51.100.255'],
    ['203.0.113.0/24', '203.0.113.0', '203.0.113.255'],
    ['240.0.0.0/4', '240.0.0.0', '255.255.255.255'],
    ['64:ff9b:1::/48', '64:ff9b:1::', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff'],
    ['100::/64', '100::', '100::ffff:ffff:ffff:ffff'],
    ['100:0:0:1::/64', '100:0:0:1::', '100:0:0:1:ffff:ffff:ffff:ffff'],
    ['2001::/23', '2001::', '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['2001:db8::/32', '2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['2002::/16', '2002::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['3fff::/20', '3fff::', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['5f00::/16', '5f00::', '5f00:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['fe80::/10', 'fe80::', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ])('treats %s as reserved', (_block, first, last) => {
    for (const address of [first, last]) {
      expect(isReservedAddress(address)).toBe(true);
      expect(isBlockedAddress(address)).toBe(true);
    }
  });

  it.each([
    ['10.0.0.0/8', '10.0.0.0', '10.255.255.255'],
    ['100.64.0.0/10', '100.64.0.0', '100.127.255.255'],
    ['172.16.0.0/12', '172.16.0.0', '172.31.255.255'],
    ['192.168.0.0/16', '192.168.0.0', '192.168.255.255'],
    ['198.18.0.0/15', '198.18.0.0', '198.19.255.255'],
    ['fc00::/7', 'fc00::', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['fec0::/10', 'fec0::', 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ])('treats %s as private, which only scripts may not reach', (_block, first, last) => {
    for (const address of [first, last]) {
      expect(isReservedAddress(address)).toBe(false);
      expect(isBlockedAddress(address)).toBe(true);
    }
  });

  it.each([
    '1.0.0.0', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0', '169.253.255.255', '169.255.0.0',
    '172.15.255.255', '172.32.0.0', '191.255.255.255', '192.0.1.0', '192.0.3.0', '192.88.98.255', '192.88.100.0', '192.167.255.255', '192.169.0.0',
    '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0', '203.0.112.255', '203.0.114.0', '223.255.255.255',
    '2001:200::', '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db9::', '2001:4860:4860::8888', '2003::', '2400:cb00::1', '2620:fe::fe', '3ffe::1',
  ])('allows the public address %s', (address) => {
    expect(isReservedAddress(address)).toBe(false);
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe('withoutBrackets', () => {
  it.each([['[::1]', '::1'], ['::1', '::1'], ['Lab.example.test.', 'Lab.example.test.']])('gives for %s the host %s', (hostname, host) => {
    expect(withoutBrackets(hostname)).toBe(host);
  });
});

describe('isReservedHostname', () => {
  it.each(['localhost', 'LOCALHOST', 'localhost.', 'db.localhost', '[::1]', '127.0.0.1', '[::ffff:a9fe:a9fe]'])('blocks %s', (host) => {
    expect(isReservedHostname(host)).toBe(true);
  });

  it.each(['10.0.0.5', '[fd00::1]', 'mirth-db.hospital.local', 'example.com'])('allows %s', (host) => {
    expect(isReservedHostname(host)).toBe(false);
  });
});

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fc00::1', 'fe80::1',
    '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe',
  ])('blocks %s', (addr) => {
    expect(isBlockedAddress(addr)).toBe(true);
  });

  it.each(['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows %s', (addr) => {
    expect(isBlockedAddress(addr)).toBe(false);
  });

  it('returns false for non-IP input', () => {
    expect(isBlockedAddress('example.com')).toBe(false);
  });
});

describe('isBlockedHostname', () => {
  it.each(['localhost', 'LOCALHOST', 'localhost.', 'api.localhost', '[::1]', '[::ffff:a9fe:a9fe]', '[fd00::1]', '127.0.0.1'])(
    'blocks %s', (host) => {
      expect(isBlockedHostname(host)).toBe(true);
    },
  );

  it('blocks the hostnames URL produces for obfuscated loopback forms', () => {
    expect(isBlockedHostname(new URL('http://0x7f.1/').hostname)).toBe(true);
    expect(isBlockedHostname(new URL('http://2130706433/').hostname)).toBe(true);
  });

  it.each(['example.com', '[2606:4700:4700::1111]', '8.8.8.8'])('allows %s', (host) => {
    expect(isBlockedHostname(host)).toBe(false);
  });
});

describe('isAllowedHost', () => {
  it('matches the exact host, ignoring case, brackets and a trailing dot', () => {
    expect(isAllowedHost('LIS.hospital.local.', ['lis.hospital.local'])).toBe(true);
    expect(isAllowedHost('10.1.2.3', [' 10.1.2.3 '])).toBe(true);
    expect(isAllowedHost('[fd00::1]', ['fd00::1'])).toBe(true);
  });

  it('does not match other hosts, subdomains or an empty list', () => {
    expect(isAllowedHost('evil.lis.hospital.local', ['lis.hospital.local'])).toBe(false);
    expect(isAllowedHost('10.1.2.4', ['10.1.2.3'])).toBe(false);
    expect(isAllowedHost('10.1.2.3', [])).toBe(false);
    expect(isAllowedHost('10.1.2.3', undefined)).toBe(false);
  });
});
