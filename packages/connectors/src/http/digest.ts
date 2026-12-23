// The arithmetic and the header of Digest access authentication (RFC 7616), for both ways of HTTP (D-652).
// Every text here has one character for each byte of the header, as Node gives and takes headers.

import { createHash } from 'node:crypto';

export interface Login {
  readonly username: string;
  readonly password: string;
}

/** By the name in a header, the strongest first. */
export const DIGEST_HASHES: ReadonlyMap<string, string> = new Map([
  ['SHA-512-256', 'sha512-256'],
  ['SHA-256', 'sha256'],
  ['MD5', 'md5'],
]);

const SESSION = /-sess$/i;

/** RFC 7616 takes a login as UTF-8. */
export function headerText(text: string): string {
  return Buffer.from(text).toString('latin1');
}

function hashed(hash: string, ...parts: readonly string[]): string {
  return createHash(hash).update(parts.join(':'), 'latin1').digest('hex');
}

/** What a response is worked out from, as the header names it. */
export interface DigestTerms {
  /** With `-sess` or without. */
  readonly algorithm: string;
  readonly realm: string;
  readonly nonce: string;
  readonly uri: string;
  /** Undefined for a client or server of RFC 2069, which has no count. */
  readonly qop?: 'auth' | 'auth-int' | undefined;
  readonly count: string;
  readonly clientNonce: string;
}

export function isOfSession(algorithm: string): boolean {
  return SESSION.test(algorithm);
}

export function hashOf(algorithm: string): string | undefined {
  return DIGEST_HASHES.get(algorithm.replace(SESSION, '').toUpperCase());
}

/** Undefined for an algorithm that is not known. */
export function digestResponse(login: Login, method: string, terms: DigestTerms, body: string | Buffer = ''): string | undefined {
  const { algorithm, realm, nonce, uri, qop, count, clientNonce } = terms;
  const hash = hashOf(algorithm);
  if (hash === undefined) return undefined;
  const secret = hashed(hash, headerText(login.username), realm, headerText(login.password));
  const key = isOfSession(algorithm) ? hashed(hash, secret, nonce, clientNonce) : secret;
  const what = qop === 'auth-int' ? hashed(hash, method, uri, createHash(hash).update(body).digest('hex')) : hashed(hash, method, uri);
  return qop === undefined ? hashed(hash, key, nonce, what) : hashed(hash, key, nonce, count, clientNonce, qop, what);
}

export interface AuthHeader {
  /** In lower case. */
  readonly scheme: string;
  /** By name in lower case. */
  readonly params: ReadonlyMap<string, string>;
}

const TOKEN_OR_PARAM = /([!#$%&'*+.^_`|~\w-]+)(?:[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*)))?/g;

/** Each scheme of a `WWW-Authenticate` or `Authorization` header with its parameters. */
export function readAuthHeader(header: string): readonly AuthHeader[] {
  const schemes: Array<{ readonly scheme: string; readonly params: Map<string, string> }> = [];
  for (const [, name = '', quoted, plain] of header.matchAll(TOKEN_OR_PARAM)) {
    const value = quoted?.replace(/\\(.)/g, '$1') ?? plain;
    if (value === undefined) schemes.push({ scheme: name.toLowerCase(), params: new Map() });
    else {
      const params = schemes.at(-1)?.params;
      if (params?.has(name.toLowerCase()) === false) params.set(name.toLowerCase(), value);
    }
  }
  return schemes;
}

export function quotedParam(name: string, value: string): string {
  return `${name}="${value.replace(/["\\]/g, '\\$&')}"`;
}
