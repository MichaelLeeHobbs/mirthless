import type { Request } from 'express';

/**
 * The pattern of the route a request reached, or null. Never the URL. Express
 * matches mount paths in any case and keeps the caller's, so the mount path is
 * lower-cased: every mount in routes/index.ts is lower case and has no parameter.
 */
export function routeTemplate(req: Pick<Request, 'route' | 'baseUrl'>): string | null {
  const path: unknown = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof path !== 'string') return null;
  const base = req.baseUrl.toLowerCase();
  // A router's own '/' is the mount path itself: /api/v1/users, not /api/v1/users/.
  return path === '/' && base !== '' ? base : `${base}${path}`;
}
