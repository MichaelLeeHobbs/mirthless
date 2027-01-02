// Which addresses a connection test may reach: those of Test Connection, and of the test of a data source.

import type { LookupAddress } from 'node:dns';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { isReservedAddress, isReservedHostname, withoutBrackets } from '@galvanigraph/engine';
import { guardedLookup } from './guarded-lookup.js';
import { ServiceError } from './service-error.js';

/**
 * The ranges are the engine's (`sandbox/ssrf.ts`). Private networks are
 * allowed: the endpoints an administrator tests live there, and a deployed
 * channel reaches them anyway (D-262). An unresolvable host is let through: the
 * connection attempt itself fails loudly, which is not an SSRF exposure.
 */
export async function assertHostAllowed(hostname: string): Promise<void> {
  // pg reads a host starting with "/" as a Unix socket directory: a local server
  // that no address check below would see.
  if (/[/\\]/.test(hostname)) {
    throw new ServiceError('INVALID_INPUT', `Connection to ${hostname} is blocked (not a hostname or IP address)`);
  }
  if (isReservedHostname(hostname)) {
    throw new ServiceError('INVALID_INPUT', `Connection to ${hostname} is blocked (loopback or reserved address)`);
  }

  // An IP literal (bracketed IPv6 included) passed the check above; there is nothing to resolve.
  if (net.isIP(withoutBrackets(hostname)) !== 0) return;

  let addresses: readonly LookupAddress[];
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch {
    return;
  }

  for (const addr of addresses) {
    if (isReservedAddress(addr.address)) {
      throw new ServiceError(
        'INVALID_INPUT',
        `Connection to ${hostname} is blocked (resolves to loopback or reserved address ${addr.address})`,
      );
    }
  }
}

/** SQL Server's `server\INSTANCE` is on the server it names. */
export async function assertDatabaseAllowed(host: string): Promise<void> {
  await assertHostAllowed(host.split('\\', 1)[0] ?? host);
}

/** For the connection itself, which goes to the addresses that this checked (D-701). */
export const testLookup = guardedLookup((address) => isReservedAddress(address), (hostname) => new Error(`${hostname} has a loopback or reserved address`));
