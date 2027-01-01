// SSRF guard for the httpFetch() script bridge. Every resolved address is
// checked inside the socket's `lookup`, and the connection uses exactly the
// address that was checked (no second lookup, so no DNS rebinding). Redirects
// are never followed and the body is capped, for allowlisted hosts too.

import * as http from 'node:http';
import * as https from 'node:https';
import { answerHeadersWithCookies, readAnswer, unreadAnswer } from '@galvanigraph/connectors';
import { isAllowedHost, isBlockedAddress, isBlockedHostname, type HttpFetchOptions, type HttpFetchResult } from '@galvanigraph/engine';
import { guardedLookup } from './guarded-lookup.js';
import logger from './logger.js';
import { checkBeforeProxy } from './proxy-check.js';

export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 30_000;

const scriptLookup = guardedLookup((address) => isBlockedAddress(address), (hostname) => new Error(`SSRF blocked: ${hostname} resolves to a disallowed address`));

/** An allowlisted host skips the address checks, here and in the lookup. */
function vetUrl(url: string, allowedHosts: ReadonlyArray<string>): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`httpFetch only supports http and https URLs, not ${parsed.protocol}`);
  }
  if (!isAllowedHost(parsed.hostname, allowedHosts) && isBlockedHostname(parsed.hostname)) {
    throw new Error(`SSRF blocked: requests to ${parsed.hostname} are not allowed`);
  }
  return parsed;
}

function tooLarge(): Error {
  return new Error(`httpFetch response exceeds ${String(MAX_RESPONSE_BYTES)} bytes`);
}

function readCapped(res: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        res.destroy(tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

async function readBody(bytes: Buffer, res: http.IncomingMessage, host: string): Promise<Pick<HttpFetchResult, 'body' | 'charsetError'>> {
  const contentType = res.headers['content-type'] ?? null;
  const { text, problem, lost } = await readAnswer(bytes, { contentType, contentEncoding: res.headers['content-encoding'] }, MAX_RESPONSE_BYTES);
  if (lost === 'tooLarge') throw tooLarge();
  if (problem === null) return { body: text };
  logger.warn(
    { host, status: res.statusCode ?? 0, contentType, problem },
    'The answer to an httpFetch could not be read as it was sent; bytes that could not be read are U+FFFD, and the script gets the reason as charsetError',
  );
  return { body: text, ...unreadAnswer(problem) };
}

function send(parsed: URL, options: HttpFetchOptions, connection: Pick<http.RequestOptions, 'lookup' | 'signal'>): Promise<HttpFetchResult> {
  return new Promise((resolve, reject) => {
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(parsed, {
      method: options.method ?? 'GET',
      headers: { ...(options.headers ?? {}) },
      ...connection,
    }, (res) => {
      readCapped(res).then((bytes) => readBody(bytes, res, parsed.host)).then(
        (read) => { resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: answerHeadersWithCookies(res), ...read }); },
      ).catch(reject);
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** `allowedHosts`: host names or IP literals from SCRIPT_HTTP_ALLOWED_HOSTS. */
export async function safeHttpFetch(
  url: string,
  options: HttpFetchOptions,
  allowedHosts: ReadonlyArray<string> = [],
): Promise<HttpFetchResult> {
  const parsed = vetUrl(url, allowedHosts);
  const signal = AbortSignal.timeout(options.timeout ?? DEFAULT_TIMEOUT_MS);
  if (isAllowedHost(parsed.hostname, allowedHosts)) return send(parsed, options, { signal });
  await checkBeforeProxy(parsed, scriptLookup, signal);
  return send(parsed, options, { lookup: scriptLookup, signal });
}
