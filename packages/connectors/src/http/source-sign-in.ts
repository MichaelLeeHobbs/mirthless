import type * as http from 'node:http';
import { DEFAULT_DIGEST_REALM, type DIGEST_ALGORITHMS } from '@galvanigraph/core-models';
import { constantTimeEqual } from './constant-time.js';
import { DigestGate } from './digest-gate.js';

export interface HttpAuthConfig {
  readonly type: 'BASIC' | 'TOKEN' | 'DIGEST';
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly token?: string | undefined;
  readonly realm?: string | undefined;
  readonly algorithm?: (typeof DIGEST_ALGORITHMS)[number] | undefined;
}

/** A guard missing a credential would compare against an empty one and let the request in (#207). */
export function missingCredential(auth: HttpAuthConfig | undefined): string | undefined {
  if (!auth) return undefined;
  if (auth.type === 'TOKEN') return auth.token ? undefined : 'auth type TOKEN needs a token';
  return auth.username && auth.password ? undefined : `auth type ${auth.type} needs a username and a password`;
}

function isBasicLogin(header: string, { username = '', password = '' }: HttpAuthConfig): boolean {
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf-8');
  const sep = decoded.indexOf(':');
  if (sep === -1) return false;
  return constantTimeEqual(decoded.slice(0, sep), username) && constantTimeEqual(decoded.slice(sep + 1), password);
}

/** Null lets a request in; a text is the `WWW-Authenticate` that it is refused with. */
export type SignInGuard = (request: http.IncomingMessage) => string | null;

export function signInGuard(auth: HttpAuthConfig | undefined): SignInGuard {
  if (!auth) return () => null;
  if (auth.type === 'DIGEST') {
    const { username = '', password = '', realm = DEFAULT_DIGEST_REALM, algorithm = 'MD5' } = auth;
    const gate = new DigestGate({ username, password, realm, algorithm });
    return ({ method = '', url = '', headers }) => {
      const verdict = gate.check({ method, target: url, authorization: headers.authorization });
      return verdict === 'accepted' ? null : gate.challenge(verdict === 'stale');
    };
  }
  return ({ headers }) => {
    const header = headers.authorization ?? '';
    const isIn = auth.type === 'TOKEN' ? !!auth.token && constantTimeEqual(header, `Bearer ${auth.token}`) : isBasicLogin(header, auth);
    return isIn ? null : 'Basic';
  };
}
