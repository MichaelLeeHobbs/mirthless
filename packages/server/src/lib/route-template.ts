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

/** The router takes a HEAD into every route of the path, and only one of these answers it. */
function answersHead(route: { readonly methods?: Readonly<Record<string, boolean>> } | undefined): boolean {
  const methods = route?.methods;
  return methods?.['head'] === true || methods?.['get'] === true || methods?.['_all'] === true;
}

/**
 * Follows `req.route` and gives the pattern of the last route reached, as it was then: Express
 * restores `baseUrl` when an error leaves a router, and keeps `route` (#533).
 */
export function trackRoute(req: Request): () => string | null {
  let route: Request['route'];
  let template: string | null = null;
  Object.defineProperty(req, 'route', {
    configurable: true,
    enumerable: true,
    get: () => route as unknown,
    set: (reached: Request['route']) => {
      route = reached;
      template = req.method === 'HEAD' && !answersHead(reached) ? null : routeTemplate({ route: reached, baseUrl: req.baseUrl });
    },
  });
  return () => template;
}
