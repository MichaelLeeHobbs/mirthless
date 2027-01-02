// Sockets for a client library that looks names up by itself, so that it connects to an address that `lookup` gave.

import { once } from 'node:events';
import type { LookupAddress } from 'node:dns';
import { connect, isIP, type LookupFunction, type Socket } from 'node:net';
import { settleUnlessAborted } from '@galvanigraph/core-util';
import { withReason } from './nested-errors.js';

export interface SocketTarget {
  readonly host: string;
  readonly port: number;
}

export interface ConnectTime {
  readonly signal: AbortSignal;
  /** Shared out evenly among the addresses of the host. Without it each but the last gets what Node gives it, 250 ms. */
  readonly timeoutMs?: number;
}

/** What `lookup` gives for a host, or its refusal. Asked for an address too, which Node connects to without a lookup. */
export function addressesOf(host: string, lookup: LookupFunction): Promise<readonly LookupAddress[]> {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true }, (err, found, family) => {
      if (err) reject(err);
      else resolve(typeof found === 'string' ? [{ address: found, family: family ?? isIP(found) }] : found);
    });
  });
}

/**
 * For a library that also connects where a server sends it, so to a host that nothing has looked up before.
 * The socket is connected: Node can crash when TLS wraps one that is still trying the addresses of its host.
 */
export async function connectTo({ host, port }: SocketTarget, lookup: LookupFunction, { signal, timeoutMs }: ConnectTime): Promise<Socket> {
  signal.throwIfAborted();
  const asked = addressesOf(host, lookup);
  if (!await settleUnlessAborted(asked, signal)) signal.throwIfAborted();
  const addresses = await asked;
  const socket = connect({
    host,
    port,
    lookup: (_host, _options, done) => { done(null, [...addresses]); },
    autoSelectFamily: true,
    ...(timeoutMs === undefined ? {} : { autoSelectFamilyAttemptTimeout: Math.ceil(timeoutMs / addresses.length) }),
  });
  try {
    await once(socket, 'connect', { signal });
    return socket;
  } catch (err) {
    socket.on('error', () => undefined);
    socket.destroy();
    signal.throwIfAborted();
    throw withReason(err);
  }
}
