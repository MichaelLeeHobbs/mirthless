import * as http from 'node:http';
import * as https from 'node:https';
import { createHash, timingSafeEqual } from 'node:crypto';
import { hasPlaceholderText, recordLookup, tryCatch, type PlaceholderLookup, type Result } from '@galvanigraph/core-util';
import { DEFAULT_MAX_BODY_BYTES, HTTP_SOURCE_METHODS, type QueueCharset } from '@galvanigraph/core-models';
import type { DispatchResult, SourceConnectorRuntime, MessageDispatcher, RawMessage } from '../base.js';
import { dispatchFailure } from '../base.js';
import type { TlsServerOptions } from '../tls.js';
import { REDACTED } from '../http-headers.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { Decompressor } from './decompression.js';
import { HttpListener, type Exchange } from './http-listener.js';
import { RefusedBodyError, stopping } from './refused-body.js';
import { ReplyError, replyHeaders, replyStatus, replyVariables, type ReplyConfig, type ReplyHead } from './reply-head.js';
import { readRequestBody, type RequestBody } from './request-body.js';

/** Hashing first keeps the length from leaking and meets timingSafeEqual's equal-length rule. */
function constantTimeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

export interface HttpAuthConfig {
  readonly type: 'BASIC' | 'TOKEN';
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly token?: string | undefined;
}

export { DEFAULT_MAX_BODY_BYTES };

/** A guard missing a credential would compare against an empty one and let the request in (#207). */
function missingCredential(auth: HttpAuthConfig | undefined): string | undefined {
  if (!auth) return undefined;
  if (auth.type === 'TOKEN') return auth.token ? undefined : 'auth type TOKEN needs a token';
  return auth.username && auth.password ? undefined : 'auth type BASIC needs a username and a password';
}

export interface HttpReceiverConfig extends ReplyConfig {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /**
   * Any path under `path` too, as Mirth's HTTP Listener takes its context path. The
   * source map carries the request path as `path` and, under Mirth's name, `contextPath`.
   */
  readonly matchSubpaths?: boolean | undefined;
  readonly method: string | readonly string[];
  /** For a failed pipeline dispatch, or an error in handling the request. */
  readonly errorStatusCode: number;
  readonly maxBodyBytes: number;
  /** For a body whose Content-Type declares no charset, except `base64`, which keeps the bytes of every body. */
  readonly bodyCharset: QueueCharset;
  readonly auth?: HttpAuthConfig | undefined;
  readonly tls?: TlsServerOptions | undefined;
}

/** How long a sender still sending has to read its answer before the connection is closed. */
const LINGER_MS = 2_000;

const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key']);

/**
 * The source map is stored with the message and shown in the message browser. The
 * header name is kept so a script can still tell that a credential was sent.
 */
function withoutCredentials(headers: http.IncomingHttpHeaders): Record<string, string | string[] | undefined> {
  const safe: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    safe[name] = CREDENTIAL_HEADERS.has(name) ? REDACTED : value;
  }
  return safe;
}

/** What the scripts of the message left in its maps comes before what the request said. */
function replyLookup(result: DispatchResult, raw: RawMessage): PlaceholderLookup {
  const variables = recordLookup(result.variables ?? {});
  const request = recordLookup(raw.sourceMap);
  return (name) => {
    const value = variables(name);
    return hasPlaceholderText(value) ? value : request(name);
  };
}

export class HttpReceiver implements SourceConnectorRuntime {
  private readonly config: HttpReceiverConfig;
  private readonly methods: readonly string[];
  private readonly replyVariables: readonly string[];
  private readonly logger: ConnectorLogger;
  private readonly decompressor: Decompressor;
  private listener: HttpListener | null = null;
  private dispatcher: MessageDispatcher | null = null;

  constructor(config: HttpReceiverConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.methods = [config.method].flat().map((method) => method.toUpperCase());
    this.replyVariables = replyVariables(config);
    this.logger = logger ?? createConnectorLogger('HTTP');
    this.decompressor = new Decompressor(config.maxBodyBytes);
  }

  setDispatcher(dispatcher: MessageDispatcher): void {
    this.dispatcher = dispatcher;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.port || this.config.port < 1 || this.config.port > 65535) {
        throw new Error(`Invalid port: ${String(this.config.port)}`);
      }
      const known: readonly string[] = HTTP_SOURCE_METHODS;
      const unknown = this.methods.find((method) => !known.includes(method));
      if (unknown !== undefined || this.methods.length === 0) throw new Error(`Invalid method: ${unknown ?? 'none'}`);
      if (this.config.tls && (!this.config.tls.cert || !this.config.tls.key)) {
        throw new Error('TLS requires both cert and key');
      }
      const authError = missingCredential(this.config.auth);
      if (authError) throw new Error(authError);
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) {
        throw new Error('Dispatcher not set — call setDispatcher before start');
      }

      const listener = new HttpListener(this.createServer(), (exchange) => this.handle(exchange));
      await listener.listen(this.config.port, this.config.host);
      // Not before: one that could not listen would take the place of the one that does.
      this.listener = listener;
    });
  }

  private createServer(): http.Server | https.Server {
    const { tls } = this.config;
    if (!tls) return http.createServer();
    return https.createServer({
      cert: tls.cert,
      key: tls.key,
      ...(tls.ca !== undefined ? { ca: tls.ca } : {}),
      requestCert: tls.requireClientCert === true,
      rejectUnauthorized: tls.requireClientCert === true,
    });
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      await this.listener?.stop();
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.listener?.halt();
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.dispatcher = null;
    });
  }

  private handle(exchange: Exchange): Promise<void> {
    return this.handleRequest(exchange).catch((err: unknown) => { this.answerFailure(exchange.req, exchange.res, err); });
  }

  private async handleRequest(exchange: Exchange): Promise<void> {
    const { req, res } = exchange;
    if (!this.methods.includes(req.method?.toUpperCase() ?? '')) {
      res.setHeader('Allow', this.methods.join(', '));
      this.writePlain(res, 405, 'Method Not Allowed');
      return;
    }

    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (!this.acceptsPath(reqPath)) {
      this.writePlain(res, 404, 'Not Found');
      return;
    }

    if (this.config.auth && !this.isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Basic' });
      res.end('Unauthorized');
      return;
    }

    await this.dispatchRequest(exchange, reqPath);
  }

  /** A request left unanswered would hold its sender until a timeout, without saying whether to send again. */
  private answerFailure(req: http.IncomingMessage, res: http.ServerResponse, err: unknown): void {
    this.logger.error({ ...errorInfo(err), remoteAddress: req.socket.remoteAddress }, 'Request handling failed');
    if (res.headersSent) {
      req.socket.destroy();
      return;
    }
    res.writeHead(this.config.errorStatusCode);
    res.end();
  }

  private acceptsPath(reqPath: string): boolean {
    const base = this.config.path;
    if (reqPath === base) return true;
    if (!this.config.matchSubpaths) return false;
    return reqPath.startsWith(base.endsWith('/') ? base : `${base}/`);
  }

  private async dispatchRequest(exchange: Exchange, reqPath: string): Promise<void> {
    const { req } = exchange;
    // Undefined once the connection has closed.
    const { remoteAddress } = req.socket;
    let body: RequestBody;
    try {
      body = await readRequestBody(exchange, this.config, this.decompressor);
    } catch (err) {
      this.refuseBody(exchange, err);
      return;
    }

    try {
      // A halt destroys every connection, so this covers one too. The sender got no answer and
      // sends again: dispatching now would take the message twice.
      if (req.socket.destroyed) {
        this.logger.warn({ remoteAddress }, 'Request not dispatched: its connection closed while the body was being read');
        return;
      }
      if (!exchange.inTime) {
        this.refuseBody(exchange, stopping());
        return;
      }
      await this.dispatchAndAnswer(exchange, this.buildRawMessage(req, body.text, reqPath));
    } finally {
      body.release();
    }
  }

  private async dispatchAndAnswer({ res, halted }: Exchange, raw: RawMessage): Promise<void> {
    const { dispatcher } = this;
    if (!dispatcher) {
      this.writePlain(res, 503, 'Service Unavailable');
      return;
    }

    const result = await dispatcher(this.replyVariables.length === 0 ? raw : { ...raw, variablesWanted: this.replyVariables });

    const failure = dispatchFailure(result);
    if (failure !== null) {
      if (!result.ok && halted.aborted) this.logger.warn(errorInfo(failure), 'Pipeline did not take the request while the source was being halted');
      else this.logger.error(errorInfo(failure), 'Pipeline dispatch failed');
    }
    const head = result.ok ? this.replyHead(result.value, raw, failure !== null) : null;
    if (result.ok && head !== null) this.writeReply(res, head, result.value.response);
    else this.writeFailure(res);
  }

  /**
   * Null for the error status, so that the sender never believes in a success: the message failed and no
   * script chose a status that says so, or what a script set cannot be written.
   */
  private replyHead(result: DispatchResult, raw: RawMessage, failed: boolean): ReplyHead | null {
    const lookup = replyLookup(result, raw);
    try {
      const status = replyStatus(this.config, lookup);
      if (failed && (typeof this.config.responseStatusCode === 'number' || status < 400)) return null;
      return { status, headers: replyHeaders(this.config, lookup) };
    } catch (err) {
      if (!(err instanceof ReplyError)) throw err;
      this.logger.error({ messageId: result.messageId, problem: err.message }, 'The answer that the channel made cannot be sent; its sender gets the error status');
      return null;
    }
  }

  private writeReply(res: http.ServerResponse, { status, headers }: ReplyHead, body = ''): void {
    for (const [name, value] of headers) res.setHeader(name, value);
    res.writeHead(status);
    res.end(body);
  }

  private writeFailure(res: http.ServerResponse): void {
    res.writeHead(this.config.errorStatusCode, { 'Content-Type': this.config.responseContentType });
    res.end();
  }

  private refuseBody({ req, res, takeNoMore }: Exchange, err: unknown): void {
    if (!(err instanceof RefusedBodyError)) {
      this.logger.error(errorInfo(err), 'Failed reading request body');
      this.writePlain(res, 400, 'Bad Request');
      return;
    }
    const context = { remoteAddress: req.socket.remoteAddress, contentType: req.headers['content-type'], status: err.status };
    this.logger.warn(context, `Refused a request body: ${err.message}`);
    res.writeHead(err.status, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(err.message), ...err.headers });
    res.write(err.message);
    if (err.stillArriving) {
      takeNoMore();
      this.endLater(res);
    } else {
      res.end();
    }
  }

  /**
   * Closed with bytes unread, the connection would reset and take the answer with it. They go
   * on being read and dropped until the sender closes or the time is up.
   */
  private endLater(res: http.ServerResponse): void {
    const linger = setTimeout(() => { res.end(); }, LINGER_MS);
    res.once('close', () => { clearTimeout(linger); });
  }

  private buildRawMessage(req: http.IncomingMessage, body: string, reqPath: string): RawMessage {
    // Not through URL, which throws on a malformed Host header or a target such as //.
    const query = new URLSearchParams((req.url ?? '/').slice(reqPath.length));
    // Assigned key by key, a parameter named __proto__ would be dropped.
    const queryString: Readonly<Record<string, string>> = Object.fromEntries(query);
    return {
      content: body,
      sourceMap: {
        remoteAddress: req.socket.remoteAddress,
        method: req.method,
        path: reqPath,
        contextPath: reqPath,
        headers: withoutCredentials(req.headers),
        queryString,
        contentType: req.headers['content-type'],
      },
    };
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = this.config.auth;
    if (!auth) return true;
    const header = req.headers['authorization'] ?? '';
    if (auth.type === 'TOKEN') {
      return !!auth.token && constantTimeEqual(header, `Bearer ${auth.token}`);
    }
    if (!header.startsWith('Basic ')) return false;
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf-8');
    const sep = decoded.indexOf(':');
    if (sep === -1) return false;
    return constantTimeEqual(decoded.slice(0, sep), auth.username ?? '')
      && constantTimeEqual(decoded.slice(sep + 1), auth.password ?? '');
  }

  private writePlain(res: http.ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(message);
  }
}
