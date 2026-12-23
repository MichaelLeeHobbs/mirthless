// `fetch` takes no TLS options for one request, and gives up on a partner that is silent for 5 minutes. Both can
// only be changed through undici's Agent, which is not a dependency, so such a request goes through node:http(s).

import * as http from 'node:http';
import * as https from 'node:https';
import { fetchedAnswer, type HttpAnswer } from './answer.js';
import type { TlsClientOptions } from './tls.js';

/** Of undici: for the headers of an answer, and between two parts of its body. */
const FETCH_WAIT_MS = 300_000;

export interface PartnerRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Undefined for a method that takes none: `fetch` throws for one with GET. */
  readonly body: string | undefined;
  /** The whole request ends by then, its answer included. */
  readonly timeoutMs: number;
  /** Given, even empty, the request goes over TLS only. */
  readonly tls?: TlsClientOptions | undefined;
}

export interface PartnerAnswer extends HttpAnswer {
  /** Where a redirect points. It is never followed: see `redirectMessage`. */
  readonly location: string | null;
}

export async function askPartner(request: PartnerRequest, signal: AbortSignal): Promise<PartnerAnswer> {
  const ending = AbortSignal.any([signal, AbortSignal.timeout(request.timeoutMs)]);
  if (request.tls !== undefined || request.timeoutMs > FETCH_WAIT_MS) return askWithNode(request, ending);
  const response = await fetch(request.url.href, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    signal: ending,
    // Followed, a POST is sent again as a GET without its body, the page it lands on (often a login form)
    // answers 200, and a message that went nowhere reads as SENT.
    redirect: 'manual',
  });
  return { ...await fetchedAnswer(response), location: response.headers.get('location') };
}

function askWithNode(request: PartnerRequest, signal: AbortSignal): Promise<PartnerAnswer> {
  const { url, method, headers, tls } = request;
  return new Promise<PartnerAnswer>((resolve, reject) => {
    // The error of an ended request does not say what ended it.
    const failed = (err: Error): void => { reject(signal.aborted ? signal.reason : err); };
    const answered = (res: http.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers['content-type'] ?? null,
          contentEncoding: res.headers['content-encoding'],
          bytes: Buffer.concat(chunks),
          location: res.headers.location ?? null,
        });
      });
      res.on('error', failed);
    };
    const options = { method, headers, signal };
    const req = tls !== undefined || url.protocol === 'https:'
      ? https.request(url, {
        ...options,
        rejectUnauthorized: tls?.rejectUnauthorized !== false,
        ...(tls?.ca ? { ca: tls.ca } : {}),
        ...(tls?.cert ? { cert: tls.cert } : {}),
        ...(tls?.key ? { key: tls.key } : {}),
      }, answered)
      : http.request(url, options, answered);
    req.on('error', failed);
    req.end(request.body);
  });
}
