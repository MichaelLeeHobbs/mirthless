import { tryCatch, type Result } from '@galvanigraph/core-util';
import { fillAddress, fillUrl } from '../address.js';
import { attemptSend, fillVariables, UnsendableError, variableNames, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { decodeBase64 } from '../encoding.js';
import { exchange, type Answer, type OutboundRequest } from '../http-exchange.js';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { redirectMessage } from '../redirect.js';
import type { TlsClientOptions } from '../tls.js';

export interface HttpDispatcherConfig {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly contentType: string;
  readonly responseTimeout: number;
  readonly maxResponseBytes: number;
  /** The content is base64, and its bytes are the body. */
  readonly binary?: boolean | undefined;
  /** A pattern for the content types whose answer is stored as base64. */
  readonly responseBinaryContentTypes?: string | undefined;
  /** 4xx and 5xx that count as sent. */
  readonly acceptedStatusCodes?: readonly number[] | undefined;
  /** Values, the URL and header values may hold `${name}` message variables. */
  readonly parameters?: Readonly<Record<string, string>> | undefined;
  readonly basicAuth?: { readonly username: string; readonly password: string } | undefined;
  /** 'HTTPS' takes only an https URL; otherwise the URL decides. */
  readonly scheme?: string | undefined;
  /** Applied only to HTTPS. Verification defaults to on. */
  readonly tls?: TlsClientOptions | undefined;
}

function outcomeOf({ status, location, content }: Answer, accepted: readonly number[]): ConnectorResponse {
  if ((status >= 200 && status < 300) || accepted.includes(status)) return { status: 'SENT', content };
  const isRedirect = status >= 300 && status < 400;
  return { status: 'ERROR', content, errorMessage: isRedirect ? redirectMessage(status, location) : `HTTP ${String(status)}` };
}

/** The same content is no more base64 on another try. */
function bytesOf(content: string): Buffer {
  try {
    return decodeBase64(content);
  } catch (cause) {
    throw new UnsendableError(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class HttpDispatcher implements DestinationConnectorRuntime {
  private readonly config: HttpDispatcherConfig;
  private readonly logger: ConnectorLogger;
  private started = false;

  constructor(config: HttpDispatcherConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('HTTP');
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.url) {
        throw new Error('URL is required');
      }
      // A URL that names message variables is checked per message instead.
      // Not quoted in the error: it may hold credentials.
      if (!this.config.url.includes('${') && !URL.canParse(this.config.url)) throw new Error('Invalid URL');
      const validMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
      if (!validMethods.includes(this.config.method.toUpperCase())) {
        throw new Error(`Invalid method: ${this.config.method}`);
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = true;
    });
  }

  variablesUsed(): readonly string[] {
    return variableNames([this.config.url, ...Object.values(this.config.parameters ?? {}), ...Object.values(this.config.headers)]);
  }

  /** Holds the credentials: never log it. */
  private requestFor(message: ConnectorMessage): OutboundRequest {
    const url = new URL(fillUrl(this.config.url, message));
    for (const [name, value] of Object.entries(this.config.parameters ?? {})) {
      url.searchParams.append(name, fillAddress(value, message));
    }
    const isHttps = this.config.scheme === 'HTTPS';
    if (isHttps && url.protocol !== 'https:') throw new Error('The mode is HTTPS, so the URL must start with https://');
    const headers: Record<string, string> = { 'Content-Type': this.config.contentType };
    for (const [name, value] of Object.entries(this.config.headers)) headers[name] = fillVariables(value, message);
    const auth = this.config.basicAuth;
    if (auth) headers['Authorization'] = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
    const method = this.config.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    return {
      url,
      method,
      headers,
      body: hasBody ? (this.config.binary ? bytesOf(message.content) : message.content) : undefined,
      tls: isHttps ? (this.config.tls ?? {}) : this.config.tls,
    };
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started) {
        throw new Error('Dispatcher not started');
      }
      if (signal.aborted) {
        throw new Error('Send aborted');
      }

      return exchange(this.requestFor(message), {
        message,
        logger: this.logger,
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.responseTimeout)]),
        maxResponseBytes: this.config.maxResponseBytes,
        binaryTypes: this.config.responseBinaryContentTypes,
      }, (answer) => outcomeOf(answer, this.config.acceptedStatusCodes ?? []));
    });
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }
}
