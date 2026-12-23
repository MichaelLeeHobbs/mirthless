import { randomBytes } from 'node:crypto';
import type { OutboundRequest, SignIn } from '../http-exchange.js';
import { DIGEST_HASHES, digestResponse, hashOf, headerText, isOfSession, quotedParam, readAuthHeader, type DigestTerms, type Login } from './digest.js';

interface Challenge {
  readonly algorithm: string;
  readonly realm: string;
  readonly nonce: string;
  readonly qop: DigestTerms['qop'];
  readonly opaque: string | undefined;
  /** A server of RFC 2069 may not know the name of what it did not say. */
  readonly namesAlgorithm: boolean;
}

function listed(params: ReadonlyMap<string, string>, name: string): readonly string[] {
  return (params.get(name) ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
}

/** Undefined for one that cannot be answered here. A Mirth listener lists its algorithms in one challenge, or gives a blank one. */
function readChallenge(params: ReadonlyMap<string, string>): Challenge | undefined {
  const named = listed(params, 'algorithm');
  const algorithm = named.length === 0 ? 'MD5' : named.find((name) => hashOf(name) !== undefined);
  const nonce = params.get('nonce');
  const offered = listed(params, 'qop').map((qop) => qop.toLowerCase());
  const qop = (['auth', 'auth-int'] as const).find((known) => offered.includes(known));
  if (nonce === undefined || algorithm === undefined || (offered.length > 0 && qop === undefined)) return undefined;
  return { algorithm, nonce, qop, realm: params.get('realm') ?? '', opaque: params.get('opaque'), namesAlgorithm: named.length > 0 };
}

/** The strongest a server offers. */
function challengeOf(header: string | undefined): Challenge | undefined {
  const challenges = readAuthHeader(header ?? '')
    .flatMap(({ scheme, params }) => (scheme === 'digest' ? [readChallenge(params)] : []))
    .filter((challenge) => challenge !== undefined);
  return [...DIGEST_HASHES.values()].flatMap((hash) => challenges.filter(({ algorithm }) => hashOf(algorithm) === hash))[0];
}

interface Session {
  readonly origin: string;
  readonly challenge: Challenge;
  uses: number;
}

function signed(request: OutboundRequest, login: Login, session: Session): OutboundRequest {
  const { url, method, headers, body } = request;
  const { algorithm, realm, nonce, qop, opaque, namesAlgorithm } = session.challenge;
  session.uses += 1;
  const terms: DigestTerms = {
    algorithm, realm, nonce, qop,
    uri: url.pathname + url.search,
    count: session.uses.toString(16).padStart(8, '0'),
    clientNonce: randomBytes(16).toString('hex'),
  };
  const usesClientNonce = qop !== undefined || isOfSession(algorithm);
  const params = [
    quotedParam('username', headerText(login.username)), quotedParam('realm', realm), quotedParam('nonce', nonce), quotedParam('uri', terms.uri),
    ...(namesAlgorithm ? [`algorithm=${algorithm}`] : []),
    ...(qop === undefined ? [] : [`qop=${qop}`, `nc=${terms.count}`]),
    ...(usesClientNonce ? [quotedParam('cnonce', terms.clientNonce)] : []),
    quotedParam('response', digestResponse(login, method, terms, body) ?? ''),
    ...(opaque === undefined ? [] : [quotedParam('opaque', opaque)]),
  ];
  return { ...request, headers: { ...headers, Authorization: `Digest ${params.join(', ')}` } };
}

/**
 * A server says what to sign with only when it refuses a request, so the first one goes out unsigned, with
 * the message, as from Mirth. An empty one instead could itself be taken for a message. What the server said
 * then serves the sends after it, until it is refused.
 */
export function digestSignIn(login: Login): SignIn {
  let kept: Session | undefined;
  return async (request, send) => {
    const { origin } = request.url;
    const used = kept?.origin === origin ? kept : undefined;
    const first = await send(used ? signed(request, login, used) : request);
    if (first.res.statusCode !== 401) return first;
    // Another send may have a newer one by now.
    if (kept === used) kept = undefined;
    const challenge = challengeOf(first.res.headers['www-authenticate']);
    if (challenge === undefined) return first;
    const session: Session = { origin, challenge, uses: 0 };
    const second = await send(signed(request, login, session));
    if (second.res.statusCode !== 401) kept = session;
    return second;
  };
}
