import { afterEach, describe, expect, it } from 'vitest';
import type { CookieOptions, Request, Response } from 'express';
import { config } from '../../config/index.js';
import { signValue } from '../signed-value.js';
import { clearSignInChecks, readSignInChecks, readUnknownIdentity, setSignInChecks, setUnknownIdentity } from '../single-sign-on-cookies.js';

const CHECKS = { state: 's', nonce: 'n', verifier: 'v', issuer: 'https://login.hospital.example', mark: 7, session: null };

const MODE = config.NODE_ENV;
function runIn(mode: typeof MODE): void {
  Object.defineProperty(config, 'NODE_ENV', { configurable: true, enumerable: true, writable: true, value: mode });
}
afterEach(() => { runIn(MODE); });

/** One browser: what is set comes back, but only what a browser would take. */
function browser(): { readonly res: Response; readonly req: Request; readonly set: Map<string, CookieOptions> } {
  const cookies: Record<string, string> = {};
  const set = new Map<string, CookieOptions>();
  const res = {
    cookie: (name: string, value: string, options: CookieOptions) => {
      if (name.startsWith('__Host-') && (!options.secure || options.path !== '/' || options.domain !== undefined)) return;
      cookies[name] = value;
      set.set(name, options);
    },
    clearCookie: (name: string) => { delete cookies[name]; },
  };
  return { res: res as unknown as Response, req: { cookies } as unknown as Request, set };
}

describe('the cookies of a single sign-on', () => {
  it.each(['production', 'development'] as const)('bring the checks back in %s', (mode) => {
    runIn(mode);
    const { res, req } = browser();
    setSignInChecks(res, CHECKS);
    expect(readSignInChecks(req)).toEqual(CHECKS);
    clearSignInChecks(res);
    expect(readSignInChecks(req)).toBeNull();
  });

  it('bring back whose session is checked', () => {
    const { res, req } = browser();
    const checks = { ...CHECKS, session: { userId: 'u1', sessionId: 's1', startedAt: 17 } };
    setSignInChecks(res, checks);
    expect(readSignInChecks(req)).toEqual(checks);
  });

  it('cannot be set by another site under the same domain, or read by a script, in production', () => {
    runIn('production');
    const { res, set } = browser();
    setSignInChecks(res, CHECKS);
    expect([...set]).toEqual([['__Host-sso-checks', expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' })]]);
  });

  it('bring nothing back of a sign-in from before its mark was kept (D-704)', () => {
    const { res, req } = browser();
    const { mark: _mark, ...before } = CHECKS;
    res.cookie('sso-checks', signValue('sso-checks', before, 60_000), {});
    expect(readSignInChecks(req)).toBeNull();
  });

  it('are not taken for one another', () => {
    const { res, req } = browser();
    setUnknownIdentity(res, { issuer: CHECKS.issuer, subject: 'subject-17' });
    const cookies = req.cookies as Record<string, string>;
    cookies['sso-checks'] = cookies['sso-unknown'] ?? '';
    expect(readUnknownIdentity(req)).toEqual({ issuer: CHECKS.issuer, subject: 'subject-17' });
    expect(readSignInChecks(req)).toBeNull();
  });
});
