import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const mockService = { login: vi.fn(), logout: vi.fn() };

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

describe('AuthController.login', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  const login = async (error: Error): Promise<Response> => {
    mockService.login.mockResolvedValue(refused(error));
    const res = makeRes();
    await AuthController.login(makeReq({ headers: {}, body: { username: 'alice', password: 'pw' } }), res);
    return res;
  };

  it.each(['INVALID_CREDENTIALS', 'ACCOUNT_LOCKED', 'ACCOUNT_DEACTIVATED'] as const)('AUTH-LOG-09: gives the one answer of every failed sign-in for %s', async (code) => {
    const res = await login(new ServiceError(code, 'the reason, for the log'));

    expect(res.status).toHaveBeenCalledExactlyOnceWith(401);
    expect(res.json).toHaveBeenCalledExactlyOnceWith({
      success: false,
      error: { code: 'INVALID_CREDENTIALS', message: 'Wrong username or password, or the account is locked or disabled. An administrator can check the account.' },
    });
  });

  it('answers 503 when the sign-in could not be checked, and logs why', async () => {
    const res = await login(new Error('connection terminated'));

    expect(res.status).toHaveBeenCalledExactlyOnceWith(503);
    expect(res.json).toHaveBeenCalledExactlyOnceWith({ success: false, error: { code: 'UNAVAILABLE', message: 'Sign-in is not possible right now. Try again shortly.' } });
    const logger = (await import('../../lib/logger.js')).default;
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'connection terminated' }), expect.any(String));
  });
});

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
