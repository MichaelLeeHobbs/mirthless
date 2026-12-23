// The client credentials grant of OAuth2 (RFC 6749, 4.4), for an HTTP destination (D-653).

import { getCACertificates } from 'node:tls';
import { isPlainObject, settleUnlessAborted } from '@galvanigraph/core-util';
import type { OutboundRequest, RawAnswer, Send, SignIn } from '../http-exchange.js';
import type { TlsClientOptions } from '../tls.js';

export interface OAuth2Config {
  /** Where a token is asked for. */
  readonly endpoint: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scope?: string | undefined;
  readonly clientAuth: 'HEADER' | 'BODY';
  /** PEM. Counts for the OAuth2 server beside the public ones. */
  readonly ca?: string | undefined;
}

interface Token {
  readonly value: string;
  /** By `performance.now()`, which no change of the clock moves. */
  readonly renewAt: number;
}

/** So that a token does not end on its way to the partner. */
const RENEW_EARLY_S = 60;
/** Not that of the destination, which may be less than a token. */
const MAX_ANSWER_BYTES = 1_048_576;
/** Any visible ASCII (RFC 6749, A.12). The token68 of RFC 6750 leaves out what some servers use, such as an exclamation mark. */
const TOKEN = /^[!-~]+$/;
/** The second is what some gateways write for the first. */
const BEARER: ReadonlySet<string> = new Set(['bearer', 'bearertoken']);
/** The characters of an error code (RFC 6749, 5.2) that no text of a server can hide something in. */
const ERROR_CODE = /^[\w.:/-]{1,64}$/;

function formEncoded(text: string): string {
  return new URLSearchParams([['', text]]).toString().slice(1);
}

/**
 * Another server than the partner is not shown the partner's certificate, and is verified even when the partner
 * is not. The CA counts beside the public ones, as both servers can be inside one hospital.
 */
function tlsFor(url: URL, { url: partner, tls }: OutboundRequest, ca: string | undefined): TlsClientOptions {
  if (url.hostname === partner.hostname && partner.protocol === 'https:') return tls ?? {};
  return ca === undefined ? {} : { ca: [...getCACertificates('default'), ca].join('\n') };
}

function tokenRequest({ endpoint, clientId, clientSecret, scope, clientAuth, ca }: OAuth2Config, partner: OutboundRequest): OutboundRequest {
  const url = new URL(endpoint);
  const isInHeader = clientAuth === 'HEADER';
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    ...(scope !== undefined && scope !== '' && { scope }),
    ...(!isInHeader && { client_id: clientId, client_secret: clientSecret }),
  }).toString();
  const login = Buffer.from(`${formEncoded(clientId)}:${formEncoded(clientSecret)}`).toString('base64');
  return {
    url, method: 'POST', body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'Accept-Encoding': 'identity',
      ...(isInHeader && { Authorization: `Basic ${login}` }),
    },
    tls: tlsFor(url, partner, ca),
  };
}

function readJson(bytes: Buffer | string): Readonly<Record<string, unknown>> {
  if (typeof bytes === 'string') return {};
  try {
    const read: unknown = JSON.parse(bytes.toString());
    return isPlainObject(read) ? read : {};
  } catch {
    return {};
  }
}

/** Quotes nothing of the answer but its error code: it can hold the token. */
function readToken({ res, bytes }: RawAnswer): Token {
  const status = res.statusCode ?? 0;
  const { access_token: value, token_type: type, expires_in: lifetime, error } = readJson(bytes);
  if (status !== 200) throw new Error(`HTTP ${String(status)}${typeof error === 'string' && ERROR_CODE.test(error) ? ` (${error})` : ''}`);
  if (typeof value !== 'string' || value === '') throw new Error('its answer has no token');
  if (!TOKEN.test(value)) throw new Error('its token has characters that a token cannot have');
  if (typeof type === 'string' && !BEARER.has(type.toLowerCase())) throw new Error('its token is not a bearer token');
  const seconds = Number(lifetime ?? Infinity);
  const usable = Number.isNaN(seconds) ? Infinity : Math.max(seconds - RENEW_EARLY_S, seconds / 2);
  return { value, renewAt: performance.now() + usable * 1_000 };
}

/** One token serves every send until shortly before it ends, or until the partner refuses it. */
class KeptToken {
  private kept: Token | undefined;
  private asked: Promise<Token> | undefined;

  constructor(private readonly config: OAuth2Config) {}

  current(): Token | undefined {
    return this.kept !== undefined && performance.now() < this.kept.renewAt ? this.kept : undefined;
  }

  /** Another send may have brought a newer one by now, which stays. */
  drop(token: Token): void {
    if (this.kept === token) this.kept = undefined;
  }

  /** One send asks at a time: some servers end a token when they give the next. When it fails, those that waited ask for themselves. */
  async next(partner: OutboundRequest, send: Send, signal: AbortSignal): Promise<Token> {
    while (this.asked !== undefined) {
      if (!await settleUnlessAborted(this.asked, signal)) throw signal.reason;
      const token = this.current();
      if (token !== undefined) return token;
    }
    this.asked = this.ask(partner, send);
    try {
      this.kept = await this.asked;
      return this.kept;
    } finally {
      this.asked = undefined;
    }
  }

  private async ask(partner: OutboundRequest, send: Send): Promise<Token> {
    return readToken(await send(tokenRequest(this.config, partner), MAX_ANSWER_BYTES));
  }
}

function noToken(cause: unknown, wasRefused: boolean): Error {
  const why = cause instanceof Error ? cause.message : String(cause);
  const message = wasRefused ? 'The partner had refused the message with the token before (HTTP 401).' : 'The message was not sent.';
  return new Error(`The OAuth2 server gave no token: ${why}. ${message}`, { cause });
}

export function oauth2SignIn(config: OAuth2Config): SignIn {
  const tokens = new KeptToken(config);
  return async (request, send, signal) => {
    const sendWith = async (token: Token): Promise<RawAnswer> => {
      const answer = await send({ ...request, headers: { ...request.headers, Authorization: `Bearer ${token.value}` } });
      if (answer.res.statusCode === 401) tokens.drop(token);
      return answer;
    };
    const first = tokens.current();
    if (first !== undefined) {
      const answer = await sendWith(first);
      if (answer.res.statusCode !== 401) return answer;
    }
    let token = tokens.current();
    try {
      token ??= await tokens.next(request, send, signal);
    } catch (cause) {
      throw noToken(cause, first !== undefined);
    }
    return sendWith(token);
  };
}
