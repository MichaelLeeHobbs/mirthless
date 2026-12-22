import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const mockService = { logout: vi.fn() };

vi.mock('../../services/auth.service.js', () => ({ AuthService: mockService }));
vi.mock('../../lib/event-emitter.js', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('../../lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const { AuthController } = await import('../auth.controller.js');
const { ServiceError } = await import('../../lib/service-error.js');

function makeRes(): Response {
  return { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), clearCookie: vi.fn().mockReturnThis() } as unknown as Response;
}

function makeReq(overrides: Record<string, unknown> = {}): Request {
  return { method: 'POST', originalUrl: '/api/v1/auth/logout', cookies: { refreshToken: 'r1' }, ip: '10.0.0.1', sessionId: 's1', user: { id: 'u1' }, ...overrides } as unknown as Request;
}

const refused = (error: Error): { ok: false; value: null; error: Error } => ({ ok: false, value: null, error });

describe('AuthController.logout', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('ends the session and clears the refresh cookie', async () => {
    mockService.logout.mockResolvedValue({ ok: true, value: undefined, error: null });
    const res = makeRes();

    await AuthController.logout(makeReq(), res);

    expect(mockService.logout).toHaveBeenCalledWith('s1', 'r1', '10.0.0.1');
    expect(res.clearCookie).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('answers 503 and keeps the refresh cookie when the session could not be ended', async () => {
    mockService.logout.mockResolvedValue(refused(new Error('connection terminated')));
    const res = makeRes();

    await AuthController.logout(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: { code: 'UNAVAILABLE', message: expect.stringContaining('could not be ended') as string } });
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it('answers 401 and keeps the refresh cookie when the session was replaced meanwhile, so the client signs out of the new one', async () => {
    mockService.logout.mockResolvedValue(refused(new ServiceError('UNAUTHORIZED', 'Session expired or revoked')));
    const res = makeRes();

    await AuthController.logout(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it('refuses an API key, which has no session to end', async () => {
    const res = makeRes();

    await AuthController.logout(makeReq({ sessionId: undefined, apiKeyId: 'k1' }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockService.logout).not.toHaveBeenCalled();
  });
});
