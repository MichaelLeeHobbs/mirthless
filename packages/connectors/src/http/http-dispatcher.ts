import { tryCatch, type Result } from '@galvanigraph/core-util';
import { fillAddress, fillUrl } from '../address.js';
import { attemptSend, fillVariables, variableNames, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { exchange, type Answer, type OutboundRequest, type SignIn } from '../http-exchange.js';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { redirectMessage } from '../redirect.js';
import type { TlsClientOptions } from '../tls.js';
import type { HttpDestinationProperties } from '@galvanigraph/core-models';
import { digestSignIn } from './digest-sign-in.js';
import { oauth2SignIn } from './oauth2-sign-in.js';
import { bytesOf, formVariables, writeForm, type FormPartConfig } from './form-parts.js';

export interface HttpDispatcherConfig {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly contentType: string;
  readonly responseTimeout: number;
  readonly maxResponseBytes: number;
  /** The content is base64, and its bytes are the body. */
  readonly binary?: boolean | undefined;
  /** With any, the body is a multipart form of these parts, and `contentType` is not used. */
  readonly formParts?: readonly FormPartConfig[] | undefined;
  /** A pattern for the content types whose answer is stored as base64. */
  readonly responseBinaryContentTypes?: string | undefined;
  /** 4xx and 5xx that count as sent. */
  readonly acceptedStatusCodes?: readonly number[] | undefined;
  /** Values, the URL and header values may hold `${name}` message variables. */
  readonly parameters?: Readonly<Record<string, string>> | undefined;
  readonly auth?: HttpDestinationProperties['auth'];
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

/** Of a sign-in that the server's answers have a part in. */
function signInOf({ auth, tls }: HttpDispatcherConfig): SignIn | undefined {
  if (auth?.type === 'OAUTH2') return oauth2SignIn({ ...auth, ca: tls?.ca });
  return auth?.type === 'DIGEST' ? digestSignIn(auth) : undefined;
}

interface HttpPartner {
  /** Without the parameters. May hold credentials: never log it. */
  readonly url: URL;
  readonly parameters: ReadonlyArray<readonly [string, string]>;
  readonly tls: TlsClientOptions | undefined;
}

/** Where a message goes, and the TLS it goes with. Test Connection asks this too, so that it fails where every send does. */
export function httpPartner(config: Pick<HttpDispatcherConfig, 'url' | 'parameters' | 'scheme' | 'tls' | 'auth'>, message: Pick<ConnectorMessage, 'variables'>): HttpPartner {
  const { auth, tls } = config;
  const url = new URL(fillUrl(config.url, message));
  const parameters = Object.entries(config.parameters ?? {}).map(([name, value]) => [name, fillAddress(value, message)] as const);
  const isHttps = config.scheme === 'HTTPS';
  if (isHttps && url.protocol !== 'https:') throw new Error('The mode is HTTPS, so the URL must start with https://');
  // Node makes a sign-in of a login in the URL.
  if (auth) url.username = url.password = '';
  if (isHttps) return { url, parameters, tls: tls ?? {} };
  // Its CA is for the OAuth2 server alone then.
  return { url, parameters, tls: tls !== undefined && auth?.type === 'OAUTH2' ? { rejectUnauthorized: tls.rejectUnauthorized } : tls };
}

export class HttpDispatcher implements DestinationConnectorRuntime {
  private readonly config: HttpDispatcherConfig;
  private readonly logger: ConnectorLogger;
  private readonly signIn: SignIn | undefined;
  private started = false;

  constructor(config: HttpDispatcherConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.signIn = signInOf(config);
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
    const { url, parameters = {}, headers, formParts = [] } = this.config;
    return [...new Set([...variableNames([url, ...Object.values(parameters), ...Object.values(headers)]), ...formVariables(formParts)])];
  }

  private bodyFor(message: ConnectorMessage): { readonly contentType: string; readonly body: OutboundRequest['body'] } {
    const { contentType, binary = false, formParts = [] } = this.config;
    if (['GET', 'HEAD'].includes(this.config.method.toUpperCase())) return { contentType, body: undefined };
    if (formParts.length > 0) return writeForm(formParts, message);
    return { contentType, body: binary ? bytesOf(message.content) : message.content };
  }

  /** Holds the credentials: never log it. */
  private requestFor(message: ConnectorMessage): OutboundRequest {
    const { url, parameters, tls } = httpPartner(this.config, message);
    for (const [name, value] of parameters) url.searchParams.append(name, value);
    const { contentType, body } = this.bodyFor(message);
    const headers: Record<string, string> = { 'Content-Type': contentType };
    for (const [name, value] of Object.entries(this.config.headers)) headers[name] = fillVariables(value, message);
    const { auth } = this.config;
    if (auth) {
      for (const name of Object.keys(headers)) if (name.toLowerCase() === 'authorization') delete headers[name];
    }
    if (auth?.type === 'BASIC') headers['Authorization'] = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
    return {
      url,
      method: this.config.method.toUpperCase(),
      headers,
      body,
      tls,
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
        signIn: this.signIn,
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
