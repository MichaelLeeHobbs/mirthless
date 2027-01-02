// Before a request that a proxy may carry. Node does not use the `lookup` of such a request: the proxy looks the name up (D-701).

import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { addressesOf } from '@galvanigraph/connectors';
import { settleUnlessAborted } from '@galvanigraph/core-util';
import { withoutBrackets } from '@galvanigraph/engine';
import { config } from '../config/index.js';

/** With NODE_USE_ENV_PROXY. Its types leave it out for http. Node prefers the names in lower case. */
function hasProxy(protocol: string): boolean {
  const { options } = (protocol === 'https:' ? https : http).globalAgent as { readonly options?: { readonly proxyEnv?: NodeJS.ProcessEnv } };
  const name = `${protocol.slice(0, -1)}_proxy`;
  return [name, name.toUpperCase()].some((each) => Boolean(options?.proxyEnv?.[each]));
}

/** The name server's answer, and not a refusal of what it answered. */
function isUnresolved(err: unknown): err is Error {
  return err instanceof Error && (err as NodeJS.ErrnoException).syscall === 'getaddrinfo';
}

/**
 * Fails with what `lookup` says against the host of a request. Call it first for each request that is given a `lookup`.
 * Also for a host in NO_PROXY, whose connection is then checked again: only Node knows how it reads that list.
 */
export async function checkBeforeProxy(url: URL, lookup: LookupFunction, signal: AbortSignal): Promise<void> {
  if (!hasProxy(url.protocol)) return;
  signal.throwIfAborted();
  const host = withoutBrackets(url.hostname);
  const found = addressesOf(host, lookup);
  if (!await settleUnlessAborted(found, signal)) signal.throwIfAborted();
  try {
    await found;
  } catch (err) {
    if (!isUnresolved(err)) throw err;
    if (config.PROXY_ALLOW_UNRESOLVED_NAMES) return;
    throw new Error(
      `The server cannot look up ${host}, so it cannot check the address (${err.message}). `
      + 'If only the proxy can look up such names, set PROXY_ALLOW_UNRESOLVED_NAMES=true',
      { cause: err },
    );
  }
}
