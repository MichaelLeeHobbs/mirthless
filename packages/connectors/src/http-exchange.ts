// The one way HTTP and FHIR destinations send, and Test Connection asks for them. Not fetch: it hides that a compressed answer
// ended early, so part of it would be stored as if it were all (#577), it gives up after 5 minutes
// whatever the timeout of the destination (D-492), and it takes no TLS options.

import * as http from 'node:http';
import * as https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';
import { trimEndOf } from '@galvanigraph/core-util';
import { readAnswer } from './answer.js';
import { isBinaryType } from './binary-type.js';
import { unreadAnswer } from './encoding.js';
import { partnerAnswer, type ConnectorMessage, type ConnectorResponse } from './base.js';
import { answerHeaders } from './http-headers.js';
import type { ConnectorLogger } from './logger.js';
import { connectFailureText } from './nested-errors.js';
import type { TlsClientOptions } from './tls.js';

/**
 * Many servers close an idle connection after 5 seconds, which is also Node's default. A send on a
 * connection that is being closed fails, so ours goes first.
 */
const IDLE_CONNECTION_MS = 4_000;

/** The options of Node's own agents hold the proxy that NODE_USE_ENV_PROXY sets. The types leave them out for http. */
const { options: httpDefaults } = http.globalAgent as http.Agent & { readonly options: http.AgentOptions };

interface ConnectingOptions {
  /** Gets each connection as it is begun. Node ends a request by its socket, and gives it none while a proxy opens a tunnel. */
  readonly onConnecting?: (connection: Duplex) => void;
}

/** An agent's timeout also ends a proxy tunnel that is still being opened, which only the send's own timeout should. */
class HttpsAgent extends https.Agent {
  override createConnection(...[options, callback]: Parameters<https.Agent['createConnection']>): ReturnType<https.Agent['createConnection']> {
    const connection = super.createConnection({ ...options, timeout: undefined }, callback);
    if (connection) (options as ConnectingOptions).onConnecting?.(connection);
    return connection;
  }
}

const httpAgent = new http.Agent({ ...httpDefaults, timeout: IDLE_CONNECTION_MS });
const httpsAgent = new HttpsAgent({ ...https.globalAgent.options, timeout: IDLE_CONNECTION_MS });
/** A kept connection was made to an address that no `lookup` of this request has seen. */
const freshHttpAgent = new http.Agent({ ...httpDefaults, keepAlive: false });
const freshHttpsAgent = new HttpsAgent({ ...https.globalAgent.options, keepAlive: false });

/** What `fetch` sent, which destinations used until D-474. A partner's server or firewall may turn away a request without them. */
const DEFAULT_HEADERS = { 'Accept': '*/*', 'Accept-Language': '*', 'Sec-Fetch-Mode': 'cors', 'User-Agent': 'node' };

export interface OutboundRequest {
  readonly url: URL;
  readonly method: string;
  /** May hold credentials: never log them. */
  readonly headers: Readonly<Record<string, string>>;
  /** Undefined for a method without one. */
  readonly body: string | Buffer | undefined;
  /** Of an https URL. With none, Node's defaults and its environment settings decide. */
  readonly tls?: TlsClientOptions | undefined;
  /** Finds the address of the host, and can refuse it. */
  readonly lookup?: LookupFunction;
}

export interface RawAnswer {
  readonly res: http.IncomingMessage;
  /** Or why they are not all there. */
  readonly bytes: Buffer | string;
}

/** The limit is the one of the destination unless another is given. */
export type Send = (request: OutboundRequest, maxResponseBytes?: number) => Promise<RawAnswer>;

/** Sends a request with what lets it in, and asks for that first where it has to. */
export type SignIn = (request: OutboundRequest, send: Send, signal: AbortSignal) => Promise<RawAnswer>;

export interface SendContext {
  /** For the log. */
  readonly message: Partial<Pick<ConnectorMessage, 'channelId' | 'messageId' | 'metaDataId'>>;
  readonly logger: ConnectorLogger;
  readonly signal: AbortSignal;
  /** Of the answer, as it arrives and once it is decompressed. */
  readonly maxResponseBytes: number;
  /** A pattern for the content types whose answer is stored as base64. */
  readonly binaryTypes?: string | undefined;
  readonly signIn?: SignIn | undefined;
}

export interface Answer {
  readonly status: number;
  readonly location: string | null;
  readonly content: string;
}

/** One value a name, in whatever case it is configured. The framing is ours, or a configured length could cut the message. */
function headersOf({ url, method, headers, body }: OutboundRequest): Record<string, string> {
  const encodings = url.protocol === 'https:' ? 'br, gzip, deflate' : 'gzip, deflate';
  const sent = new Map<string, readonly [string, string]>();
  for (const [name, value] of Object.entries({ ...DEFAULT_HEADERS, 'Accept-Encoding': encodings })) sent.set(name.toLowerCase(), [name, value]);
  for (const [name, value] of Object.entries(headers)) sent.set(name.toLowerCase(), [name, value.trim()]);
  sent.delete('content-length');
  sent.delete('transfer-encoding');
  const length = Buffer.byteLength(body ?? '');
  if (length > 0 || (body !== undefined && method !== 'DELETE')) sent.set('content-length', ['Content-Length', String(length)]);
  return Object.fromEntries(sent.values());
}

function tooLarge(limit: number): string {
  return `is larger than the limit of ${String(limit)} bytes (maxResponseBytes)`;
}

/** Of Node's parser, whose texts do not quote what it read. */
function isParseError(err: Error): boolean {
  return 'code' in err && typeof err.code === 'string' && err.code.startsWith('HPE_');
}

/** Node's own error for an abort does not say that the send took too long. */
function failureOf(err: Error, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason;
  return err.message === '' ? new Error(connectFailureText(err), { cause: err }) : err;
}

function agentFor(secure: boolean, fresh: boolean): http.Agent {
  if (secure) return fresh ? freshHttpsAgent : httpsAgent;
  return fresh ? freshHttpAgent : httpAgent;
}

interface RoundTrip extends Pick<SendContext, 'signal' | 'maxResponseBytes'> {
  /** Ends the connection once the headers are there. */
  readonly headersOnly?: boolean;
}

/** Never follows a redirect: the message would arrive as a GET without a body, or at a sign-in page that answers 200. */
function roundTrip(request: OutboundRequest, { signal, maxResponseBytes, headersOnly = false }: RoundTrip): Promise<RawAnswer> {
  const { url, method, tls, lookup } = request;
  const secure = url.protocol === 'https:';
  return new Promise((resolve, reject) => {
    let answer: http.IncomingMessage | undefined;
    const fail = (err: Error): void => {
      if (answer !== undefined && isParseError(err)) resolve({ res: answer, bytes: `is not valid HTTP (${err.message})` });
      // A server that will not read a large message can hang up as it refuses it, and has said by then how to sign in.
      else if (answer?.statusCode === 401 && !signal.aborted) resolve({ res: answer, bytes: 'ended before it was whole' });
      else reject(failureOf(err, signal));
    };
    let connecting: Duplex | undefined;
    const endConnecting = (): void => { if (signal.aborted) connecting?.destroy(new Error('The send was ended')); };
    const options: https.RequestOptions & ConnectingOptions = {
      method,
      headers: headersOf(request),
      signal,
      agent: agentFor(secure, lookup !== undefined),
      ...(lookup && { lookup }),
      ...(tls && { ca: tls.ca, cert: tls.cert, key: tls.key, rejectUnauthorized: tls.rejectUnauthorized !== false }),
      onConnecting: (connection) => {
        connecting = connection;
        endConnecting();
      },
    };
    const req = (secure ? https : http).request(url, options, (res) => {
      answer = res;
      if (headersOnly) {
        resolve({ res, bytes: Buffer.alloc(0) });
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= maxResponseBytes) {
          chunks.push(chunk);
          return;
        }
        resolve({ res, bytes: tooLarge(maxResponseBytes) });
        req.destroy();
      });
      res.on('end', () => { resolve({ res, bytes: Buffer.concat(chunks) }); });
      res.on('error', fail);
    });
    req.on('error', fail);
    signal.addEventListener('abort', endConnecting, { once: true });
    // Its connection may serve another send after this one.
    req.once('socket', () => { signal.removeEventListener('abort', endConnecting); });
    // Without a listener, Node drops an answer that switches protocols and nothing ends the send.
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ res, bytes: Buffer.alloc(0) });
    });
    // Never as text: Node would write the headers in the body's encoding, and an é in one is Latin-1.
    req.end(typeof request.body === 'string' ? Buffer.from(request.body) : request.body);
  });
}

type Outcome = (answer: Answer) => ConnectorResponse;

/**
 * After an answer that counts as sent the partner has the message, so a queue that sent it again would
 * give it a second copy. With any other status it was refused, and the status alone says what comes of it (D-474).
 */
function notStored(answer: Omit<Answer, 'content'>, why: string, outcome: Outcome): ConnectorResponse {
  const { status } = answer;
  const refused = outcome({ ...answer, content: '' });
  if (refused.status !== 'SENT') {
    const said = trimEndOf(refused.errorMessage ?? `HTTP ${String(status)}`, '.');
    return { ...refused, errorMessage: `${said}. The answer ${why}, and none of it was stored.` };
  }
  return {
    status: 'ERROR',
    content: '',
    errorMessage: `HTTP ${String(status)}: the partner received the message, but its answer ${why}. None of the answer was stored, and the message is not sent again.`,
    final: true,
  };
}

function statusOf(res: http.IncomingMessage): Omit<Answer, 'content'> {
  return { status: res.statusCode ?? 0, location: res.headers.location ?? null };
}

/** For Test Connection: sends as `exchange` does, and waits for no body, which can stall or be large. */
export async function askStatus(request: OutboundRequest, signal: AbortSignal): Promise<Omit<Answer, 'content'>> {
  return statusOf((await roundTrip(request, { signal, maxResponseBytes: 0, headersOnly: true })).res);
}

/** Sends the message and gives what `outcome` makes of the answer. Of an answer that is not whole, nothing is stored. */
export async function exchange(request: OutboundRequest, context: SendContext, outcome: Outcome): Promise<ConnectorResponse> {
  return partnerAnswer(await answerTo(request, context, outcome));
}

async function answerTo(request: OutboundRequest, context: SendContext, outcome: Outcome): Promise<ConnectorResponse> {
  const { maxResponseBytes, message, logger, binaryTypes, signIn } = context;
  const send: Send = (toSend, limit = maxResponseBytes) => roundTrip(toSend, { ...context, maxResponseBytes: limit });
  const { res, bytes } = await (signIn ? signIn(request, send, context.signal) : send(request));
  const answer = statusOf(res);
  if (typeof bytes === 'string') return notStored(answer, bytes, outcome);

  const contentType = res.headers['content-type'] ?? null;
  const contentEncoding = res.headers['content-encoding'];
  const binary = isBinaryType(binaryTypes, contentType);
  const { text, problem, lost } = await readAnswer(bytes, { contentType, contentEncoding }, maxResponseBytes, binary);
  if (lost === 'tooLarge') return notStored(answer, tooLarge(maxResponseBytes), outcome);
  if (lost === 'damaged') return notStored(answer, `is compressed (${contentEncoding ?? ''}) and is damaged or ends too early`, outcome);
  const made = outcome({ ...answer, content: text });
  const response = made.status === 'SENT' ? { ...made, statusCode: answer.status, headers: answerHeaders(res) } : made;
  if (problem === null) return response;
  const { channelId, messageId, metaDataId } = message;
  logger.warn(
    { channelId, messageId, metaDataId, status: answer.status, contentType, problem },
    `The answer to a message could not be read as it was sent; it is stored flagged (charsetError), ${binary ? 'as it came' : 'with U+FFFD for bytes that could not be read'}`,
  );
  return { ...response, ...unreadAnswer(problem, binary) };
}
