// For a route that gives someone access, or lets the caller act as someone else:
// a session alone, which may be stolen or left open, is not enough (D-631).

import type { NextFunction, Request, Response } from 'express';
import { tryCatch } from 'stderr-lib';
import { isRecentlyChecked } from '../lib/recent-check.js';
import { answerUnreadable } from './auth.middleware.js';
import { deny, DENY_REASON } from './permission.middleware.js';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

const checks = new WeakSet<object>();

export function isRecentCheck(handler: unknown): boolean {
  return typeof handler === 'function' && checks.has(handler);
}

/** Only for the requests that `gives` says give access. Mount after the validator, whose body it reads. */
export function requireRecentCheckWhen(gives: (req: Request) => boolean | Promise<boolean>): Handler {
  const check: Handler = async (req, res, next) => {
    const { sessionId } = req;
    const refusal = await tryCatch(async () => {
      if (!(await gives(req))) return null;
      // An API key cannot show that a person is there.
      if (sessionId === undefined) return DENY_REASON.NO_PERMISSION;
      return (await isRecentlyChecked(sessionId)) ? null : DENY_REASON.RECENT_CHECK_REQUIRED;
    });
    if (!refusal.ok) { answerUnreadable(req, res, refusal.error); return; }
    if (refusal.value !== null) { deny(req, res, refusal.value); return; }
    next();
  };
  checks.add(check);
  return check;
}

export const requireRecentCheck = requireRecentCheckWhen(() => true);
