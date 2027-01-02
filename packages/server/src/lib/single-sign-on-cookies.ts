// What a browser keeps between the start of a single sign-on and its end (D-633).

import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod/v4';
import { config } from '../config/index.js';
import { readSignedValue, signValue } from './signed-value.js';

const LIFETIME_MS = 10 * 60 * 1000;

/** The session whose person is checked, and when that began. */
const checkedSessionSchema = z.object({ userId: z.string(), sessionId: z.string(), startedAt: z.number() });
/** `mark`: what `markSignIn` gave when it began. `session`: null for a sign-in. */
const checksSchema = z.object({ state: z.string(), nonce: z.string(), verifier: z.string(), issuer: z.string(), mark: z.number(), session: checkedSessionSchema.nullable() });
const identitySchema = z.object({ issuer: z.string(), subject: z.string() });

export type Checks = z.infer<typeof checksSchema>;
export type CheckedSession = z.infer<typeof checkedSessionSchema>;
type Identity = z.infer<typeof identitySchema>;

const isProduction = (): boolean => config.NODE_ENV === 'production';

/** With `__Host-` another site under the same domain cannot set it. Browsers take that only with Secure, which http://localhost in development has not. */
function nameOf(purpose: string): string {
  return isProduction() ? `__Host-${purpose}` : purpose;
}

/** Lax and not strict: the provider sends the browser back from another site. */
function options(): CookieOptions {
  return { httpOnly: true, secure: isProduction(), sameSite: 'lax', path: '/' };
}

function keep(res: Response, purpose: string, value: unknown): void {
  res.cookie(nameOf(purpose), signValue(purpose, value, LIFETIME_MS), { ...options(), maxAge: LIFETIME_MS });
}

function kept<T>(req: Request, purpose: string, schema: z.ZodType<T>): T | null {
  return readSignedValue(purpose, (req.cookies as Record<string, unknown>)[nameOf(purpose)], schema);
}

const CHECKS = 'sso-checks';
const UNKNOWN = 'sso-unknown';

export const setSignInChecks = (res: Response, checks: Checks): void => { keep(res, CHECKS, checks); };
export const readSignInChecks = (req: Request): Checks | null => kept(req, CHECKS, checksSchema);
export const clearSignInChecks = (res: Response): void => { res.clearCookie(nameOf(CHECKS), options()); };

export const setUnknownIdentity = (res: Response, identity: Identity): void => { keep(res, UNKNOWN, identity); };
export const readUnknownIdentity = (req: Request): Identity | null => kept(req, UNKNOWN, identitySchema);
export const clearUnknownIdentity = (res: Response): void => { res.clearCookie(nameOf(UNKNOWN), options()); };
