import type { Request, Response, NextFunction } from 'express';
import { httpRequestDuration, httpRequestTotal } from '../lib/metrics.js';
import { trackRoute } from '../lib/route-template.js';

const SKIP_PATHS = new Set(['/health', '/health/live', '/health/ready', '/metrics']);

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const path = req.path;
  if (SKIP_PATHS.has(path)) {
    next();
    return;
  }

  const start = process.hrtime.bigint();
  const routeReached = trackRoute(req);

  res.on('finish', () => {
    const durationNs = Number(process.hrtime.bigint() - start);
    const durationSec = durationNs / 1e9;
    const labels = {
      method: req.method,
      route: routeReached() ?? 'unmatched',
      status_code: String(res.statusCode),
    };
    httpRequestDuration.observe(labels, durationSec);
    httpRequestTotal.inc(labels);
  });

  next();
}
