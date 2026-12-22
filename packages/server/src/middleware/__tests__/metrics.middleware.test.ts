import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const { mockObserve, mockInc } = vi.hoisted(() => ({
  mockObserve: vi.fn(),
  mockInc: vi.fn(),
}));

vi.mock('../../lib/metrics.js', () => ({
  httpRequestDuration: { observe: mockObserve },
  httpRequestTotal: { inc: mockInc },
}));

import { metricsMiddleware } from '../metrics.middleware.js';
import type { Request, Response } from 'express';

interface MockRequest {
  path: string;
  method: string;
  baseUrl: string;
  route?: { path: string };
}

function createMockRequest(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    path: '/api/v1/channels',
    method: 'GET',
    baseUrl: '',
    ...overrides,
  };
}

function createMockResponse(): Response & EventEmitter {
  const emitter = new EventEmitter();
  const res = emitter as unknown as Response & EventEmitter;
  (res as unknown as { statusCode: number }).statusCode = 200;
  return res;
}

/** Express sets `route` after the middleware has run, with `baseUrl` the mount of its router. */
function answerFrom(route: string, baseUrl: string, overrides: Partial<MockRequest> = {}): void {
  const req = createMockRequest(overrides);
  const res = createMockResponse();
  metricsMiddleware(req as unknown as Request, res, vi.fn());
  req.baseUrl = baseUrl;
  req.route = { path: route };
  expect(mockObserve).not.toHaveBeenCalled();
  expect(mockInc).not.toHaveBeenCalled();
  res.emit('finish');
}

describe('metricsMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls next() for normal requests', () => {
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('records duration and count after response finishes', () => {
    answerFrom('/channels', '/api/v1', { method: 'POST' });

    expect(mockObserve).toHaveBeenCalledTimes(1);
    expect(mockInc).toHaveBeenCalledTimes(1);

    const observeArgs = mockObserve.mock.calls[0]!;
    expect(observeArgs[0]).toEqual({
      method: 'POST',
      route: '/api/v1/channels',
      status_code: '200',
    });
    expect(typeof observeArgs[1]).toBe('number');
    expect(observeArgs[1]).toBeGreaterThanOrEqual(0);

    expect(mockInc).toHaveBeenCalledWith({
      method: 'POST',
      route: '/api/v1/channels',
      status_code: '200',
    });
  });

  it('uses route path with baseUrl when req.route is present', () => {
    answerFrom('/channels/:id', '/api/v1', { path: '/api/v1/channels/550e8400-e29b-41d4-a716-446655440000' });

    expect(mockObserve).toHaveBeenCalledTimes(1);
    const labels = mockObserve.mock.calls[0]![0] as Record<string, string>;
    expect(labels['route']).toBe('/api/v1/channels/:id');
  });

  it('MON-MET-03: labels a request that matched no route the same whatever its path', () => {
    for (const path of ['/nothing-1', '/api/v1/patients/MRN123', '/api/v1/channels/550e8400-e29b-41d4-a716-446655440000']) {
      const res = createMockResponse();
      metricsMiddleware(createMockRequest({ path }) as unknown as Request, res, vi.fn());
      res.emit('finish');
    }

    const routes = mockInc.mock.calls.map(([labels]) => (labels as Record<string, string>)['route']);
    expect(routes).toEqual(['unmatched', 'unmatched', 'unmatched']);
  });

  it('labels a route the same however the caller wrote the case of its mount', () => {
    answerFrom('/:id', '/API/v1/Channels');

    expect(mockInc).toHaveBeenCalledWith({ method: 'GET', route: '/api/v1/channels/:id', status_code: '200' });
  });

  it('labels a router\'s own route with its mount path, without a slash at the end', () => {
    answerFrom('/', '/api/v1/channels');

    expect(mockInc).toHaveBeenCalledWith({ method: 'GET', route: '/api/v1/channels', status_code: '200' });
  });

  it('includes correct status_code label', () => {
    const req = createMockRequest({ method: 'POST' });
    const res = createMockResponse();
    (res as unknown as { statusCode: number }).statusCode = 404;
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);
    res.emit('finish');

    const labels = mockObserve.mock.calls[0]![0] as Record<string, string>;
    expect(labels['status_code']).toBe('404');
  });

  it('skips recording for /health', () => {
    const req = createMockRequest({ path: '/health' });
    const res = createMockResponse();
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(mockObserve).not.toHaveBeenCalled();
    expect(mockInc).not.toHaveBeenCalled();
  });

  it('skips recording for /health/live', () => {
    const req = createMockRequest({ path: '/health/live' });
    const res = createMockResponse();
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(mockObserve).not.toHaveBeenCalled();
  });

  it('skips recording for /health/ready', () => {
    const req = createMockRequest({ path: '/health/ready' });
    const res = createMockResponse();
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(mockObserve).not.toHaveBeenCalled();
  });

  it('skips recording for /metrics', () => {
    const req = createMockRequest({ path: '/metrics' });
    const res = createMockResponse();
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(mockObserve).not.toHaveBeenCalled();
  });

  it('does NOT skip recording for other paths', () => {
    const req = createMockRequest({ path: '/api/v1/users' });
    const res = createMockResponse();
    const next = vi.fn();

    metricsMiddleware(req as unknown as Request, res, next);
    res.emit('finish');

    expect(mockObserve).toHaveBeenCalledTimes(1);
  });
});
