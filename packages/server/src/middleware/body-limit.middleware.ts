// No request body is read before the caller is known (#157).

import express, { type Request, type RequestHandler } from 'express';

const DEFAULT_LIMIT = '1mb';
/** docker/nginx/default.conf caps bodies just above this. */
const LARGE_LIMIT = '50mb';
/** A username and a password. */
const AUTH_LIMIT = '4kb';

const LARGE_BODY_ROUTES: ReadonlyArray<RegExp> = [
  /^\/api\/v1\/system\/backup\/?$/,
  /^\/api\/v1\/channels\/import(\/mirth(\/preview)?)?\/?$/,
  /^\/api\/v1\/channels\/[^/]+\/send-message\/?$/,
];

/** Each reads its body itself, with {@link archiveBody}. */
const ARCHIVE_ROUTES: ReadonlyArray<RegExp> = [/^\/api\/v1\/(channels|code-templates)\/import\/files\/?$/];

const defaultJson = express.json({ limit: DEFAULT_LIMIT });
const largeJson = express.json({ limit: LARGE_LIMIT });

export function isLargeBodyRoute(path: string): boolean {
  return LARGE_BODY_ROUTES.some((route) => route.test(path));
}

/** Mount after `authenticate`. Leaves large-body routes to {@link largeJsonBody}, and archives to their routes. */
export const jsonBody: RequestHandler = (req, res, next) => {
  const path = req.baseUrl + req.path;
  if (isLargeBodyRoute(path) || ARCHIVE_ROUTES.some((route) => route.test(path))) { next(); return; }
  defaultJson(req, res, next);
};

/** Mount after `authenticate`. */
export const largeJsonBody: RequestHandler = (req, res, next) => {
  if (!isLargeBodyRoute(req.baseUrl + req.path)) { next(); return; }
  largeJson(req, res, next);
};

/** After the permission check. Whatever type the sender gives it: curl calls a file a form. */
export const archiveBody: RequestHandler = express.raw({ limit: LARGE_LIMIT, type: () => true });

/** What {@link archiveBody} read. A request without a body has none. */
export function archiveOf(req: Request): Buffer {
  return Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
}

/** Sign-in has no session to check first: mount after the login rate limiter. */
export const authJsonBody: RequestHandler = express.json({ limit: AUTH_LIMIT });
