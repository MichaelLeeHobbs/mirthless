// The client credentials grant of OAuth2 (RFC 6749, 4.4), for an HTTP destination (D-653).

import { getCACertificates } from 'node:tls';
import { isPlainObject } from '@galvanigraph/core-util';
import type { OutboundRequest, RawAnswer, Send, SignIn } from '../http-exchange.js';
import type { TlsClientOptions } from '../tls.js';

export interface OAuth2Config {
  /** Where a token is asked for. */
  readonly endpoint: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scope?: string | undefined;
  readonly clientAuth: 'HEADER' | 'BODY';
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
const TOKEN = /^[\w.~+/-]+=*$/;
/** The characters of an error code (RFC 6749, 5.2) that no text of a server can hide something in. */
const ERROR_CODE = /^[\w.:/-]{1,64}$/;

function formEncoded(text: string): string {
  return new URLSearchParams([['', text]]).toString().slice(1);
}

/**
 * Another server than the partner is not shown the partner's certificate, and is verified even when the partner
 * is not. The CA of the partner counts for it beside the public ones, as both can be inside one hospital.
 */
function tlsFor(url: URL, { url: partner, tls }: OutboundRequest): TlsClientOptions | undefined {
  if (url.hostname === partner.hostname) return tls;
  return tls?.ca === undefined ? undefined : { ca: [...getCACertificates('default'), tls.ca].join('\n') };
}

function tokenRequest({ endpoint, clientId, clientSecret, scope, clientAuth }: OAuth2Config, partner: OutboundRequest): OutboundRequest {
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
    tls: tlsFor(url, partner),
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
  if (status !== 200) {
    const code = typeof error === 'string' && ERROR_CODE.test(error) ? ` (${error})` : '';
    throw new Error(`The OAuth2 server gave no token: HTTP ${String(status)}${code}. The message was not sent.`);
  }
  if (typeof value !== 'string' || !TOKEN.test(value) || (typeof type === 'string' && type.toLowerCase() !== 'bearer')) {
    throw new Error('The OAuth2 server answered HTTP 200 without a bearer token. The message was not sent.');
  }
  const seconds = Number(lifetime ?? Infinity);
  const usable = Number.isNaN(seconds) ? Infinity : Math.max(seconds - RENEW_EARLY_S, seconds / 2);
  return { value, renewAt: performance.now() + usable * 1_000 };
}

async function askForToken(config: OAuth2Config, partner: OutboundRequest, send: Send): Promise<Token> {
  let answer: RawAnswer;
  try {
    answer = await send(tokenRequest(config, partner), MAX_ANSWER_BYTES);
  } catch (cause) {
    throw new Error(`The OAuth2 server gave no token: ${cause instanceof Error ? cause.message : String(cause)}. The message was not sent.`, { cause });
  }
  return readToken(answer);
}

/** One token serves every send until shortly before it ends, or until the partner refuses it. */
export function oauth2SignIn(config: OAuth2Config): SignIn {
  let kept: Token | undefined;
  return async (request, send) => {
    const sendWith = async (token: Token): Promise<RawAnswer> => {
      const answer = await send({ ...request, headers: { ...request.headers, Authorization: `Bearer ${token.value}` } });
      // Another send may have a newer one by now.
      if (answer.res.statusCode === 401 && kept === token) kept = undefined;
      return answer;
    };
    const usable = (): Token | undefined => (kept !== undefined && performance.now() < kept.renewAt ? kept : undefined);
    const first = usable();
    if (first !== undefined) {
      const answer = await sendWith(first);
      if (answer.res.statusCode !== 401) return answer;
    }
    const token = usable() ?? await askForToken(config, request, send);
    kept = token;
    return sendWith(token);
  };
}
