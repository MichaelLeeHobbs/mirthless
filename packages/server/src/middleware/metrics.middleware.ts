import type { Request, Response, NextFunction } from 'express';
import { httpRequestDuration, httpRequestTotal } from '../lib/metrics.js';

const SKIP_PATHS = new Set(['/health', '/health/live', '/health/ready', '/metrics']);

/** A series is kept until the server restarts, so a label never holds text the caller wrote. */
function routeLabel(req: Request): string {
  const route = req.route as { readonly path: string } | undefined;
  // baseUrl is the mount path as the caller typed it, which Express matches in any case.
  // A parameter in a mount path would put its value here, so none may have one.
  return route === undefined ? 'unmatched' : `${req.baseUrl.toLowerCase()}${route.path}`;
}

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const path = req.path;
  if (SKIP_PATHS.has(path)) {
    next();
    return;
  }

  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationNs = Number(process.hrtime.bigint() - start);
    const durationSec = durationNs / 1e9;
    const labels = {
      method: req.method,
      route: routeLabel(req),
      status_code: String(res.statusCode),
    };
    httpRequestDuration.observe(labels, durationSec);
    httpRequestTotal.inc(labels);
  });

  next();
}
