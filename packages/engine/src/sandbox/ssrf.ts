// Two policies over the same ranges: scripts (httpFetch) may not reach reserved or private
// addresses; Test Connection and alert webhooks may reach private networks, where integration endpoints live, but
// not reserved ones (loopback, link-local cloud metadata, unspecified, multicast and the like).
// net.BlockList compares the parsed address, so how one is written does not matter, and an IPv4-mapped IPv6 address
// against the IPv4 rules.
//
// A hostname check alone is not enough: a DNS name can resolve to a blocked address, so the
// transport must also check every resolved address and connect to the one it checked (the
// server's httpFetch bridge).

import * as net from 'node:net';

type Subnets = ReadonlyArray<readonly [string, number]>;

// The blocks that IANA's special-purpose address registries do not call globally reachable, and multicast (D-694):
// https://www.iana.org/assignments/iana-ipv4-special-registry and https://www.iana.org/assignments/iana-ipv6-special-registry
// Where a cloud itself answers outside those blocks is reserved too (D-701): Alibaba's 100.100.100.200, and AWS's IPv6 IMDS
// and EKS pod identity in fd00:ec2::/32, and those with a link below.
const RESERVED_V4: Subnets = [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['192.0.0.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relays
  ['100.100.100.200', 32],
  ['168.63.129.16', 32], // https://learn.microsoft.com/en-us/azure/virtual-network/what-is-ip-address-168-63-129-16
];
// Refused whole, whatever IPv4 address is in it: who runs the network decides where one leads.
const HOLDS_V4: Subnets = [
  ['::', 96], // IPv4-compatible, with :: and ::1
  ['::ffff:0:0:0', 96], // IPv4-translated (RFC 2765)
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], // NAT64
  ['2002::', 16], // 6to4
];
const RESERVED_V6: Subnets = [
  ...HOLDS_V4,
  ['100::', 64], ['100:0:0:1::', 64], // discard-only, dummy
  ['2001::', 23], // IETF protocol assignments, with Teredo and benchmarking
  ['2001:db8::', 32], ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing
  ['fe80::', 10], ['ff00::', 8], ['fd00:ec2::254', 128], ['fd00:ec2::23', 128],
  ['fd20:ce::254', 128], // https://docs.cloud.google.com/compute/docs/metadata/querying-metadata
  ['fd00:c1::a9fe:a9fe', 128], // https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/gettingmetadata.htm
];
const PRIVATE_V4: Subnets = [
  ['10.0.0.0', 8], ['100.64.0.0', 10], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15],
];
// fec0::/10 is what fc00::/7 replaced (RFC 3879).
const PRIVATE_V6: Subnets = [['fc00::', 7], ['fec0::', 10]];

function blockList(v4: Subnets, v6: Subnets): net.BlockList {
  const list = new net.BlockList();
  for (const [addr, prefix] of v4) list.addSubnet(addr, prefix, 'ipv4');
  for (const [addr, prefix] of v6) list.addSubnet(addr, prefix, 'ipv6');
  return list;
}

const RESERVED = blockList(RESERVED_V4, RESERVED_V6);
const RESERVED_OR_PRIVATE = blockList([...RESERVED_V4, ...PRIVATE_V4], [...RESERVED_V6, ...PRIVATE_V6]);

function inList(list: net.BlockList, address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  return list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function isLocalhostName(bare: string): boolean {
  return bare === 'localhost' || bare.endsWith('.localhost');
}

/** The script policy. Non-IP input returns false. */
export function isBlockedAddress(address: string): boolean {
  return inList(RESERVED_OR_PRIVATE, address);
}

/**
 * The script policy, checked before any DNS lookup. Accepts `URL.hostname`'s bracketed IPv6
 * form (`[::1]`) and a trailing root dot (`localhost.`).
 */
export function isBlockedHostname(hostname: string): boolean {
  const bare = bareHost(hostname);
  return isLocalhostName(bare) || isBlockedAddress(bare);
}

/** The policy of Test Connection and alert webhooks: private networks pass. Non-IP input returns false. */
export function isReservedAddress(address: string): boolean {
  return inList(RESERVED, address);
}

/** The policy of Test Connection and alert webhooks, for any form `isBlockedHostname` accepts. */
export function isReservedHostname(hostname: string): boolean {
  const bare = bareHost(hostname);
  return isLocalhostName(bare) || isReservedAddress(bare);
}

function bareHost(hostname: string): string {
  return withoutBrackets(hostname).replace(/\.$/, '').toLowerCase();
}

/** An IPv6 address as `URL.hostname` writes it, `[::1]`, without its brackets. Any other host as it is. */
export function withoutBrackets(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/, '$1');
}

/**
 * Hosts an administrator lets scripts reach although private (`SCRIPT_HTTP_ALLOWED_HOSTS`).
 * Matches the exact host name or IP literal, never what a name resolves to.
 */
export function isAllowedHost(hostname: string, allowed: ReadonlyArray<string> | undefined): boolean {
  if (allowed === undefined || allowed.length === 0) return false;
  const bare = bareHost(hostname);
  return allowed.some((entry) => bareHost(entry.trim()) === bare);
}
