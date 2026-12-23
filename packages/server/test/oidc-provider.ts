// An OpenID Connect provider in the test process: real signatures, and no server outside this machine.

import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export interface ProviderPerson {
  readonly sub: string;
  readonly [claim: string]: unknown;
}

interface Asked {
  readonly nonce: string;
  readonly challenge: string;
  readonly redirectUri: string;
  readonly person: ProviderPerson;
}

/** What a test has the provider do wrong. */
interface Wrongs {
  /** Over the claims of the next ID tokens. */
  claims?: Readonly<Record<string, unknown>>;
  /** Signs them with a key that it does not publish. */
  otherKey?: boolean;
  /** Its name for itself. */
  issuer?: string;
  /** Answers every request with a 503. */
  away?: boolean;
  /** Takes the client secret only in the Authorization header, and says so. */
  basicOnly?: boolean;
  /** Answers with this text, which is no JSON. */
  text?: string;
}

export interface TestProvider {
  readonly issuer: string;
  /** Where it listens. */
  readonly address: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly wrong: Wrongs;
  readonly requests: string[];
  /** A person signs in at the address the browser was sent to. Returns where the provider sends the browser. */
  readonly signIn: (authorizationUrl: string, person: ProviderPerson) => string;
  readonly close: () => Promise<void>;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function idToken(claims: Readonly<Record<string, unknown>>, key: KeyObject): string {
  const signed = `${base64url({ alg: 'RS256', kid: 'test', typ: 'JWT' })}.${base64url(claims)}`;
  return `${signed}.${sign('sha256', Buffer.from(signed), key).toString('base64url')}`;
}

/** `named`: the issuer it says it is, for a test that brings the requests here itself. */
export async function startProvider(named?: string): Promise<TestProvider> {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const clientId = 'galvanigraph-test';
  const clientSecret = randomUUID();
  const wrong: Wrongs = {};
  const requests: string[] = [];
  const asked = new Map<string, Asked>();
  let issuer = '';

  function knows(form: URLSearchParams, authorization = ''): boolean {
    if (wrong.basicOnly) return !form.has('client_secret') && decodeURIComponent(Buffer.from(authorization.replace(/^Basic /, ''), 'base64').toString()) === `${clientId}:${clientSecret}`;
    return form.get('client_id') === clientId && form.get('client_secret') === clientSecret;
  }

  function tokens(form: URLSearchParams, authorization?: string): { readonly status: number; readonly body: unknown } {
    if (!knows(form, authorization)) return { status: 401, body: { error: 'invalid_client' } };
    const code = form.get('code') ?? '';
    const request = asked.get(code);
    // A code works once.
    asked.delete(code);
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
    if (request?.challenge !== challenge || request.redirectUri !== form.get('redirect_uri')) return { status: 400, body: { error: 'invalid_grant' } };
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce: request.nonce, ...request.person, ...wrong.claims };
    return { status: 200, body: { access_token: randomUUID(), token_type: 'Bearer', expires_in: 300, id_token: idToken(claims, wrong.otherKey ? other : privateKey) } };
  }

  const server: Server = createServer((req, res) => {
    const answer = (status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    requests.push(`${req.method ?? ''} ${req.url ?? ''}`);
    if (wrong.away) { answer(503, {}); return; }
    if (wrong.text !== undefined) { res.writeHead(200).end(wrong.text); return; }
    if (req.url?.endsWith('/.well-known/openid-configuration')) {
      answer(200, {
        issuer: wrong.issuer ?? issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        ...(wrong.basicOnly ? {} : { token_endpoint_auth_methods_supported: ['client_secret_post'] }), code_challenge_methods_supported: ['S256'],
      });
    } else if (req.url?.endsWith('/keys')) {
      answer(200, { keys: [{ ...createPublicKey(privateKey).export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] });
    } else if (req.url?.endsWith('/token')) {
      void readForm(req).then((form) => { const { status, body } = tokens(form, req.headers.authorization); answer(status, body); });
    } else {
      answer(404, {});
    }
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  issuer = named ?? address;

  return {
    issuer, address, clientId, clientSecret, wrong, requests,
    signIn: (authorizationUrl, person) => {
      const query = new URL(authorizationUrl).searchParams;
      const code = randomUUID();
      const redirectUri = query.get('redirect_uri') ?? '';
      asked.set(code, { nonce: query.get('nonce') ?? '', challenge: query.get('code_challenge') ?? '', redirectUri, person });
      const back = new URL(redirectUri);
      back.search = new URLSearchParams({ code, state: query.get('state') ?? '' }).toString();
      return back.href;
    },
    close: () => new Promise((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); }),
  };
}
