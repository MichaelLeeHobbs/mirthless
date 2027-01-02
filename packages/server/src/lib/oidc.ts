// A sign-in at an OpenID Connect provider (D-633). The protocol is openid-client's; here is what it leaves to its caller.

import { createHash } from 'node:crypto';
import * as client from 'openid-client';
import { exchange, nestedErrorMessages, type HttpAnswer } from '@galvanigraph/connectors';
import { errorInfo } from '@galvanigraph/core-util';
import { isReservedAddress, isReservedHostname } from '@galvanigraph/engine';
import { config } from '../config/index.js';
import { guardedLookup } from './guarded-lookup.js';
import logger from './logger.js';
import { checkBeforeProxy } from './proxy-check.js';
import { isServiceError, ServiceError } from './service-error.js';

const TIMEOUT_SECONDS = 10;
const MAX_ANSWER_BYTES = 1024 * 1024;
const DISCOVERED_FOR_MS = 60 * 60 * 1000;
/** Anyone can start a sign-in, so not each one asks a provider that is away. */
const FAILED_FOR_MS = 10 * 1000;

const ENTRA_HOSTS: ReadonlySet<string> = new Set(['login.microsoftonline.com', 'login.microsoftonline.us', 'login.partner.microsoftonline.cn', 'sts.windows.net']);
/** They let people of any organization in, or anyone with a personal account. The last is the tenant id of `consumers`. */
const ENTRA_ANYONE: ReadonlySet<string> = new Set(['common', 'organizations', 'consumers', '9188040d-6c67-4c5b-b112-36a304b66dad']);

export interface Provider {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** What one browser has to bring back. */
export interface SignInChecks {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
}

export interface VerifiedIdentity {
  readonly issuer: string;
  readonly subject: string;
  /** Null when the provider sent none, or says that it did not verify it. Never who someone is. */
  readonly email: string | null;
  /** When the provider last asked the person, if it says so. */
  readonly authenticatedAt: Date | null;
}

const isProduction = (): boolean => config.NODE_ENV === 'production';

function isEntra(issuer: string): boolean {
  return ENTRA_HOSTS.has(new URL(issuer).hostname);
}

function letsAnyoneIn(url: URL): boolean {
  const tenant = url.pathname.split('/')[1]?.toLowerCase() ?? '';
  return ENTRA_HOSTS.has(url.hostname) && (tenant === '' || ENTRA_ANYONE.has(tenant) || tenant.includes('{') || tenant.includes('%7b'));
}

/** Why it cannot be used, or null. */
export function issuerProblem(issuer: string): string | null {
  const url = URL.canParse(issuer) ? new URL(issuer) : null;
  if (url === null) return 'The issuer is an address such as https://login.example.org';
  if (url.protocol !== 'https:' && (isProduction() || url.protocol !== 'http:')) return 'The issuer must begin with https://';
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return 'The issuer cannot hold a user name, a password, a query or a fragment';
  if (url.pathname.includes('/.well-known/')) return 'Enter the issuer without /.well-known/openid-configuration';
  if (letsAnyoneIn(url)) return 'This Microsoft Entra issuer lets people of other organizations in. Use the one with the ID of your own tenant';
  if (isProduction() && isReservedHostname(url.hostname)) return `The issuer cannot be ${url.hostname}: it is a loopback or reserved address`;
  return null;
}

const providerLookup = guardedLookup((address) => isReservedAddress(address), (hostname) => new Error(`${hostname} has a loopback or reserved address`));

function unavailable(host: string, cause: unknown): ServiceError {
  return new ServiceError('UNAVAILABLE', `The sign-in provider ${host} cannot be reached, or does not work`, undefined, { cause });
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The provider's own metadata names the other addresses, so each one is held to the same rules. */
const providerFetch: client.CustomFetch = async (address, { method, headers, body, signal }) => {
  const url = new URL(address);
  if (isProduction() && isReservedHostname(url.hostname)) throw new Error(`${url.hostname} is a loopback or reserved address`);
  const request = {
    url, method, headers,
    body: body === undefined || body === null ? undefined : String(body as string | URLSearchParams),
    ...(isProduction() ? { lookup: providerLookup } : {}),
  };
  const answers: HttpAnswer[] = [];
  const read = (answer: HttpAnswer): { readonly status: 'SENT'; readonly content: string } => { answers.push(answer); return { status: 'SENT', content: '' }; };
  const limit = signal ?? AbortSignal.timeout(TIMEOUT_SECONDS * 1000);
  const checked = isProduction() ? checkBeforeProxy(url, providerLookup, limit) : Promise.resolve();
  const outcome = await checked.then(() => exchange(request, { message: {}, logger, signal: limit, maxResponseBytes: MAX_ANSWER_BYTES }, read))
    .catch((err: unknown) => { throw unavailable(url.host, err); });
  const [answer] = answers;
  if (answer === undefined || outcome.errorMessage !== undefined) throw new Error(`The answer of ${url.host} could not be read: ${outcome.errorMessage ?? ''}`);
  if (answer.status >= 500 || answer.status === 429) throw unavailable(url.host, new Error(`HTTP ${String(answer.status)}`));
  // Here and not in the library, whose error quotes the answer: it may hold a token.
  if (answer.content !== '' && !isJson(answer.content)) throw new Error(`${url.host} answered HTTP ${String(answer.status)} with what is not JSON`);
  return new Response(answer.content === '' ? null : answer.content, { status: answer.status, headers: { 'content-type': 'application/json' } });
};

/** OpenID Connect Discovery: a provider that lists no method takes only `client_secret_basic`. */
function clientAuth(secret: string): client.ClientAuth {
  const post = client.ClientSecretPost(secret);
  const basic = client.ClientSecretBasic(secret);
  return (server, metadata, body, headers) => {
    const send = server.token_endpoint_auth_methods_supported?.includes('client_secret_post') ? post : basic;
    return send(server, metadata, body, headers);
  };
}

async function discover({ issuer, clientId, clientSecret }: Provider): Promise<client.Configuration> {
  const found = await client.discovery(new URL(issuer), clientId, undefined, clientAuth(clientSecret), {
    [client.customFetch]: providerFetch,
    timeout: TIMEOUT_SECONDS,
    // Without it the library trusts TLS alone and never looks at the signature of an ID token.
    execute: [client.enableNonRepudiationChecks, ...(isProduction() ? [] : [client.allowInsecureRequests])],
  });
  // For Microsoft's hosts the library lets the answer name any issuer. Another server's name would let in the people linked there.
  const named = found.serverMetadata().issuer;
  const problem = issuerProblem(named) ?? (new URL(named).origin === new URL(issuer).origin ? null : `${issuer} calls itself ${named}`);
  if (problem !== null) throw new Error(problem);
  return found;
}

/** The stored issuer is the name that the provider gave itself when it was saved. */
async function discoverStored(provider: Provider): Promise<client.Configuration> {
  const found = await discover(provider);
  const named = found.serverMetadata().issuer;
  if (named !== provider.issuer) throw new Error(`${provider.issuer} calls itself ${named} now`);
  return found;
}

interface Known { readonly key: string; readonly until: number; readonly found: Promise<client.Configuration> }
let known: Known | null = null;

/** Kept, with the provider's keys: anyone can start a sign-in. */
function configurationOf(provider: Provider): Promise<client.Configuration> {
  const key = createHash('sha256').update(JSON.stringify([provider.issuer, provider.clientId, provider.clientSecret])).digest('hex');
  if (known?.key === key && known.until > Date.now()) return known.found;
  const found = discoverStored(provider);
  known = { key, until: Date.now() + DISCOVERED_FOR_MS, found };
  found.catch(() => { if (known?.found === found) known = { key, until: Date.now() + FAILED_FOR_MS, found }; });
  return found;
}

/** What broke: the provider being away, or an error code of the protocol, which is all that is logged of what it said. */
export function providerFailure(err: unknown): { readonly unavailable: boolean; readonly code: string | null } {
  for (let cause: unknown = err; cause instanceof Error; cause = cause.cause) {
    if (isServiceError(cause, 'UNAVAILABLE')) return { unavailable: true, code: null };
  }
  const given = err instanceof client.ResponseBodyError || err instanceof client.AuthorizationResponseError ? err.error : null;
  if (given !== null) return { unavailable: false, code: /^[a-z_]{1,64}$/.test(given) ? given : 'unknown' };
  return { unavailable: false, code: err instanceof client.ClientError ? err.code ?? null : null };
}

/** With why, such as a certificate that is not trusted. Messages only: the causes of the library's errors can hold tokens and claims. */
export function providerErrorInfo(err: unknown): Readonly<Record<string, unknown>> {
  return { ...errorInfo(err), causes: err instanceof Error ? nestedErrorMessages(err) : [] };
}

/** The provider's own name for itself, which its answers carry. Asks it anew. Throws UNAVAILABLE, or INVALID_INPUT for what is not a provider. */
export async function issuerNameOf(issuer: string, clientId: string): Promise<string> {
  const host = new URL(issuer).host;
  try {
    return (await discover({ issuer, clientId, clientSecret: 'not sent here' })).serverMetadata().issuer;
  } catch (err) {
    const away = providerFailure(err).unavailable;
    const reasons = err instanceof Error ? [err.message, ...nestedErrorMessages(err)] : [];
    const why = reasons.filter((reason, at) => !reasons.slice(0, at).some((earlier) => earlier.includes(reason))).at(-1) ?? '';
    throw new ServiceError(away ? 'UNAVAILABLE' : 'INVALID_INPUT', away
      ? `The sign-in provider ${host} cannot be reached, or does not work, so nothing was saved: ${why}`
      : `${host} does not describe an OpenID Connect provider with this issuer. Check the issuer, letter by letter: ${why}`, undefined, { cause: err });
  }
}

/** `statePrefix`: what an answer is to be known by before anything of it is checked. */
export async function beginSignIn(provider: Provider, redirectUri: string, askEachTime: boolean, statePrefix = ''): Promise<{ readonly url: string; readonly checks: SignInChecks }> {
  const configuration = await configurationOf(provider);
  const checks = { state: `${statePrefix}${client.randomState()}`, nonce: client.randomNonce(), verifier: client.randomPKCECodeVerifier() };
  const url = client.buildAuthorizationUrl(configuration, {
    redirect_uri: redirectUri,
    scope: 'openid profile email',
    state: checks.state,
    nonce: checks.nonce,
    code_challenge: await client.calculatePKCECodeChallenge(checks.verifier),
    code_challenge_method: 'S256',
    // With max_age a provider must also say when it asked, which makes the sign-in a recent check.
    ...(askEachTime ? { prompt: 'login', max_age: '0' } : {}),
  });
  return { url: url.href, checks };
}

const MAX_SUBJECT = 255;

function readIdentity(issuer: string, claims: client.IDToken): VerifiedIdentity {
  // Entra's `sub` is another one for each application and is shown nowhere. `oid` is the "Object ID" of the directory.
  const subject = isEntra(issuer) ? claims['oid'] : claims.sub;
  if (typeof subject !== 'string' || subject.trim() === '' || subject.length > MAX_SUBJECT) throw new Error('The provider sent no usable id of the person');
  const { email, email_verified: verified, auth_time: at } = claims;
  return {
    issuer, subject,
    email: typeof email === 'string' && verified !== false ? email : null,
    authenticatedAt: typeof at === 'number' ? new Date(at * 1000) : null,
  };
}

/** Throws for an answer that is altered, expired, used before, or not for these checks. `address`: where the browser was sent back to. */
export async function finishSignIn(provider: Provider, address: URL, { state, nonce, verifier }: SignInChecks): Promise<VerifiedIdentity> {
  const configuration = await configurationOf(provider);
  const tokens = await client.authorizationCodeGrant(configuration, address, { expectedState: state, expectedNonce: nonce, pkceCodeVerifier: verifier, idTokenExpected: true });
  const claims = tokens.claims();
  if (claims === undefined) throw new Error('The provider sent no ID token');
  return readIdentity(provider.issuer, claims);
}
