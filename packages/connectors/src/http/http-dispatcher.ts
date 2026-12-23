import { tryCatch, type Result } from '@galvanigraph/core-util';
import { attemptSend, fillVariables, variableNames, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { answerText } from '../answer.js';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { askPartner } from '../partner-request.js';
import { redirectMessage } from '../redirect.js';
import { refuseQuotedCredentials } from '../request-credentials.js';
import type { TlsClientOptions } from '../tls.js';

export interface HttpDispatcherConfig {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly contentType: string;
  readonly responseTimeout: number;
  /** Values, the URL and header values may hold `${name}` message variables. */
  readonly parameters?: Readonly<Record<string, string>> | undefined;
  readonly basicAuth?: { readonly username: string; readonly password: string } | undefined;
  /** 'HTTPS' always takes the TLS options; absent, the URL decides. */
  readonly scheme?: string | undefined;
  /** Applied only to HTTPS. Verification defaults to on. */
  readonly tls?: TlsClientOptions | undefined;
}

interface OutboundRequest {
  readonly url: URL;
  readonly headers: Record<string, string>;
}

function hasActiveTlsOptions(tls: TlsClientOptions | undefined): boolean {
  if (!tls) return false;
  return Boolean(tls.ca) || Boolean(tls.cert) || Boolean(tls.key) || tls.rejectUnauthorized === false;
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
    const url = new URL(fillVariables(this.config.url, message));
    for (const [name, value] of Object.entries(this.config.parameters ?? {})) {
      url.searchParams.append(name, fillVariables(value, message));
    }
    const headers: Record<string, string> = { 'Content-Type': this.config.contentType };
    for (const [name, value] of Object.entries(this.config.headers)) headers[name] = fillVariables(value, message);
    const auth = this.config.basicAuth;
    if (auth) headers['Authorization'] = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
    return { url, headers };
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started) {
        throw new Error('Dispatcher not started');
      }
      if (signal.aborted) {
        throw new Error('Send aborted');
      }

      // fetch() throws a TypeError for a body with GET/HEAD.
      const methodUpper = this.config.method.toUpperCase();
      const bodyAllowed = methodUpper !== 'GET' && methodUpper !== 'HEAD';

      const request = this.requestFor(message);
      const tls = this.tlsFor(request.url);
      if (tls === undefined) refuseQuotedCredentials(request.url, request.headers);

      const answer = await askPartner({
        ...request,
        method: this.config.method,
        body: bodyAllowed ? message.content : undefined,
        timeoutMs: this.config.responseTimeout,
        tls,
      }, signal);
      const { status } = answer;
      const content = await answerText(answer, message, this.logger);
      if (status >= 200 && status < 300) return { status: 'SENT' as const, content };
      const isRedirect = status >= 300 && status < 400;
      return { status: 'ERROR' as const, content, errorMessage: isRedirect ? redirectMessage(status, answer.location) : `HTTP ${String(status)}` };
    });
  }

  /** With no scheme, an https URL takes them only when the settings hold custom TLS material. */
  private tlsFor(url: URL): TlsClientOptions | undefined {
    const { scheme, tls } = this.config;
    if (scheme === 'HTTPS') return tls ?? {};
    return url.protocol === 'https:' && hasActiveTlsOptions(tls) ? tls : undefined;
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
