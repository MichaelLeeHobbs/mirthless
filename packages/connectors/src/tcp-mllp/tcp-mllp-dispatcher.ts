import * as net from 'node:net';
import * as tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import * as genericPool from 'generic-pool';
import { tryCatch, type Result } from '@galvanigraph/core-util';
import { attemptSend, partnerAnswer, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { MllpParser, wrapMllp, type Framing } from '../transmission/mllp-mode.js';
import { connectFailureText } from '../nested-errors.js';
import { serverName, type TlsClientOptions } from '../tls.js';
import { classifyAckResponse, controlIdOf, namesAnother, namesMessage, type AckClassification, type SentControlId } from './ack-builder.js';
import { unreadAnswer, warnOfCharset, type DecodedPayload } from '../encoding.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';

/** One start of the dispatcher. */
interface Run {
  readonly pool: genericPool.Pool<net.Socket>;
  /** Aborted by a halt, which ends every send, wait and connect of this run whoever asked for it. */
  readonly halted: AbortController;
}

interface OutgoingFrame {
  readonly frame: Buffer;
  readonly controlId: SentControlId | undefined;
}

interface Answer {
  readonly payload: DecodedPayload;
  readonly read: AckClassification;
}

/** How many of the messages sent last over a connection a late answer is looked for in. */
const REMEMBERED_MESSAGES = 100;

/** Longest wait after a failed connect, so a remote that is down is not hammered. */
const MAX_CONNECT_PAUSE_MS = 1_000;

export interface TcpMllpDispatcherConfig {
  readonly host: string;
  readonly port: number;
  readonly maxConnections: number;
  readonly responseTimeout: number;
  readonly acquireTimeoutMs: number;
  readonly charset: BufferEncoding;
  readonly tls?: TlsClientOptions | undefined;
  /** A queue sends a message again that the partner refused. Off when unset (CONN-DST-08). */
  readonly retryRefusals?: boolean | undefined;
  /** MLLP when unset. */
  readonly framing?: Framing | undefined;
}

export class TcpMllpDispatcher implements DestinationConnectorRuntime {
  private readonly config: TcpMllpDispatcherConfig;
  private readonly logger: ConnectorLogger;
  private run: Run | null = null;
  /** Why the last connect failed; null once one succeeds. */
  private connectFailure: string | null = null;
  private outageLogged = false;
  /** The control ids sent over each connection before the message in hand, oldest first. */
  private readonly sentBefore = new WeakMap<net.Socket, SentControlId[]>();

  constructor(config: TcpMllpDispatcherConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('TCP_MLLP');
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.host) {
        throw new Error('Host is required');
      }
      if (!this.config.port || this.config.port < 1 || this.config.port > 65535) {
        throw new Error(`Invalid port: ${String(this.config.port)}`);
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      const halted = new AbortController();
      const factory: genericPool.Factory<net.Socket> = {
        create: () => this.connectOrPause(halted.signal),
        destroy: async (socket) => { socket.destroy(); },
        validate: async (socket) => !socket.destroyed && socket.writable,
      };

      this.resetOutage();
      const pool = genericPool.createPool(factory, {
        min: 0,
        max: this.config.maxConnections,
        idleTimeoutMillis: 30_000,
        acquireTimeoutMillis: this.config.acquireTimeoutMs,
        testOnBorrow: true,
      });
      this.run = { pool, halted };
    });
  }

  /** The pool calls this again at once when it fails while a send waits, so a failure is held back. */
  private async connectOrPause(halted: AbortSignal): Promise<net.Socket> {
    // The pool has no way to cancel a wait. Given a socket, connected or not, a waiting send finds it was halted.
    if (halted.aborted) return new net.Socket();
    try {
      const socket = await this.createConnection(halted);
      this.resetOutage();
      return socket;
    } catch (err) {
      if (halted.aborted) throw err;
      this.recordFailedConnect(err);
      // At most a quarter of a send's wait, so a send that comes during the pause still gets an attempt of its own.
      const pause = Math.min(MAX_CONNECT_PAUSE_MS, this.config.acquireTimeoutMs / 4);
      await delay(pause, undefined, { signal: halted });
      throw err;
    }
  }

  private resetOutage(): void {
    this.connectFailure = null;
    this.outageLogged = false;
  }

  private recordFailedConnect(err: unknown): void {
    this.connectFailure = connectFailureText(err);
    // With a connection open the remote is there and refuses only more of them, which is no outage.
    const open = this.run ? this.run.pool.borrowed + this.run.pool.available : 0;
    if (this.outageLogged || open > 0) return;
    this.outageLogged = true;
    this.logger.error(
      { ...errorInfo(err), errMsg: this.connectFailure, host: this.config.host, port: this.config.port },
      'MLLP destination cannot be reached; retrying while a message waits, and not logging again until it is reached',
    );
  }

  private get remote(): string {
    return `${this.config.host}:${String(this.config.port)}`;
  }

  /** The pool's own timeout says neither what was waited for nor why it did not come. */
  private acquireError(err: unknown): Error {
    const error = err instanceof Error ? err : new Error(String(err));
    if (error.name !== 'TimeoutError') return error;
    const waited = `to ${this.remote} within ${String(this.config.acquireTimeoutMs)}ms`;
    const text = this.connectFailure === null ? `No free connection ${waited}` : `No connection ${waited}: ${this.connectFailure}`;
    return new Error(text, { cause: error });
  }

  /** A halt can come before the acquire timeout. */
  private abortError(): Error {
    const reason = this.connectFailure;
    return new Error(reason === null ? 'Send aborted' : `Send aborted while ${this.remote} could not be reached: ${reason}`);
  }

  variablesUsed(): readonly string[] {
    return [];
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.run) {
        throw new Error('Dispatcher not started');
      }
      const { pool, halted } = this.run;
      // Not every send is given the channel's halt signal.
      const ending = AbortSignal.any([signal, halted.signal]);

      const frame = wrapMllp(message.content, this.config.charset, this.config.framing);
      const socket = await this.acquireSocket(pool, ending);
      try {
        const controlId = controlIdOf(message.content);
        const answer = await this.sendAndReceive(socket, { frame, controlId }, ending);
        // After any other answer the partner's next one may be for this message, and the next message would read it.
        await (answersMessage(answer.read, controlId) ? pool.release(socket) : pool.destroy(socket));
        const response = this.toResponse(answer);
        const { channelId, messageId, metaDataId } = message;
        warnOfCharset(this.logger, response, { channelId, messageId, metaDataId }, 'The answer is stored flagged with this (charsetError)');
        return response;
      } catch (err) {
        await pool.destroy(socket);
        throw err;
      }
    });
  }

  private async acquireSocket(pool: genericPool.Pool<net.Socket>, signal: AbortSignal): Promise<net.Socket> {
    if (signal.aborted) throw new Error('Send aborted');
    const acquirePromise = pool.acquire();

    return new Promise<net.Socket>((resolve, reject) => {
      const onAbort = (): void => { reject(this.abortError()); };
      signal.addEventListener('abort', onAbort, { once: true });

      acquirePromise.then(
        (socket) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) {
            void pool.release(socket);
            reject(new Error('Send aborted'));
            return;
          }
          resolve(socket);
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(this.acquireError(err));
        },
      );
    });
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(() => this.close());
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.run?.halted.abort();
      await this.close();
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.run = null;
    });
  }

  private async close(): Promise<void> {
    const { run } = this;
    if (!run) return;
    await run.pool.drain();
    await run.pool.clear();
    // A halt may have ended this stop, and a start come after it.
    if (this.run === run) this.run = null;
  }

  private async createConnection(halted: AbortSignal): Promise<net.Socket> {
    const connectTimeout = Math.min(this.config.responseTimeout, 5_000);
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = this.openSocket(connectTimeout, () => {
        stopWaiting();
        this.attachIdleHandlers(socket);
        resolve(socket);
      });

      const giveUp = (reason: string): void => {
        stopWaiting();
        socket.destroy();
        reject(new Error(reason));
      };
      const onTimeout = (): void => { giveUp(`Connect timeout after ${String(connectTimeout)}ms`); };
      const onHalt = (): void => { giveUp('Halted'); };
      const stopWaiting = (): void => {
        socket.removeListener('timeout', onTimeout);
        halted.removeEventListener('abort', onHalt);
      };

      socket.once('timeout', onTimeout);
      halted.addEventListener('abort', onHalt);
      socket.once('error', (err) => {
        stopWaiting();
        reject(err);
      });
    });
  }

  private openSocket(timeout: number, onConnect: () => void): net.Socket {
    if (this.config.tls) {
      const t = this.config.tls;
      const { host } = this.config;
      return tls.connect({
        host,
        ...serverName(host),
        port: this.config.port,
        timeout,
        rejectUnauthorized: t.rejectUnauthorized !== false,
        ...(t.ca !== undefined ? { ca: t.ca } : {}),
        ...(t.cert !== undefined ? { cert: t.cert } : {}),
        ...(t.key !== undefined ? { key: t.key } : {}),
      }, onConnect);
    }
    return net.createConnection(
      { host: this.config.host, port: this.config.port, timeout },
      onConnect,
    );
  }

  /** Without these, an error on an idle socket becomes an uncaughtException that takes down the engine. */
  private attachIdleHandlers(socket: net.Socket): void {
    socket.on('error', (err) => {
      this.logger.error(errorInfo(err), 'Idle pooled MLLP socket error; evicting');
      socket.destroy();
    });
    socket.on('close', () => { socket.destroy(); });
  }

  private async sendAndReceive(
    socket: net.Socket,
    outgoing: OutgoingFrame,
    signal: AbortSignal,
  ): Promise<Answer> {
    const earlier = this.remember(socket, outgoing.controlId);
    return new Promise<Answer>((resolve, reject) => {
      const parser = new MllpParser({ charset: this.config.charset, ...(this.config.framing ? { framing: this.config.framing } : {}) });
      const timeout = this.config.responseTimeout;

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Response timeout after ${String(timeout)}ms`));
      }, timeout);

      const onAbort = (): void => {
        cleanup();
        reject(new Error('Send aborted'));
      };

      const onData = (chunk: Buffer): void => {
        let msgs: readonly DecodedPayload[];
        try {
          msgs = parser.read(chunk);
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const answer = this.answerAmong(msgs, outgoing.controlId, earlier);
        if (answer) {
          cleanup();
          resolve(answer);
        }
      };

      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };

      // A clean remote FIN before an ACK arrives should fail fast, not wait out the
      // full responseTimeout.
      const onClose = (): void => {
        cleanup();
        reject(new Error('MLLP connection closed before an acknowledgement was received'));
      };

      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);
        socket.removeListener('close', onClose);
      };

      // It may have come between the socket and here, and an aborted signal tells no new listener.
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);

      socket.write(outgoing.frame);
    });
  }

  /** The ids sent before over this connection. */
  private remember(socket: net.Socket, controlId: SentControlId | undefined): readonly SentControlId[] {
    const earlier = this.sentBefore.get(socket) ?? [];
    if (controlId) this.sentBefore.set(socket, [...earlier, controlId].slice(-REMEMBERED_MESSAGES));
    return earlier;
  }

  /** The first that is not for an earlier message: a partner may answer one twice, with CA and then AA (D-706). */
  private answerAmong(payloads: readonly DecodedPayload[], sent: SentControlId | undefined, earlier: readonly SentControlId[]): Answer | undefined {
    for (const payload of payloads) {
      const read = classifyAckResponse(payload.text, sent);
      const own = sent !== undefined && namesMessage(read.controlId, sent);
      if (own || !earlier.some((id) => namesMessage(read.controlId, id))) return { payload, read };
      this.logger.warn(
        { ackCode: read.ackCode, hl7ControlId: read.controlId },
        'Left out an acknowledgement for a message sent earlier over this connection; still waiting for the one for the message sent last',
      );
    }
    return undefined;
  }

  private toResponse({ payload, read }: Answer): ConnectorResponse {
    const flag = payload.charsetError === undefined ? {} : unreadAnswer(`it is not valid in the connector's charset, ${this.config.charset}`);
    if (read.accepted) {
      return { status: 'SENT', content: payload.text, ...flag };
    }
    return partnerAnswer({
      status: 'ERROR',
      content: payload.text,
      errorMessage: read.errorMessage ?? 'Negative acknowledgement',
      ...(read.refused && this.config.retryRefusals !== true ? { final: true as const } : {}),
      ...flag,
    });
  }
}

function answersMessage(read: AckClassification, sent: SentControlId | undefined): boolean {
  return (read.accepted || read.refused === true) && !(sent && namesAnother(read.controlId, sent));
}
