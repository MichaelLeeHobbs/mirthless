import type { Request, Response } from 'express';
import { errorInfo } from '@galvanigraph/core-util';
import { AuthService, type SessionMetadata } from '../services/auth.service.js';
import logger from '../lib/logger.js';
import { setRefreshTokenCookie, clearRefreshTokenCookie, getRefreshTokenFromCookie } from '../lib/cookies.js';
import { errorResponse, mapErrorToStatus } from '../lib/controller-helpers.js';
import { isServiceError } from '../lib/service-error.js';
import { deny, DENY_REASON } from '../middleware/permission.middleware.js';

export function sessionMetadata(req: Request): SessionMetadata {
  const userAgent = req.headers['user-agent'];
  const ipAddress = req.ip;
  const metadata: SessionMetadata = {};
  if (userAgent) { metadata.userAgent = userAgent; }
  if (ipAddress) { metadata.ipAddress = ipAddress; }
  return metadata;
}

const SIGN_IN_REFUSALS = ['INVALID_CREDENTIALS', 'ACCOUNT_LOCKED', 'ACCOUNT_DEACTIVATED'] as const;

/**
 * The one answer of every refused sign-in, also to the right password of a locked
 * or disabled account (AUTH-LOG-09). The reason is in the audit log.
 */
const SIGN_IN_REFUSED = {
  code: 'INVALID_CREDENTIALS',
  message: 'Wrong username or password, or the account is locked or disabled. An administrator can check the account.',
} as const;

export class AuthController {
  static async login(req: Request, res: Response): Promise<void> {
    const { username, password } = req.body as { username: string; password: string };

    const result = await AuthService.login(username, password, sessionMetadata(req));

    if (!result.ok) {
      if (!SIGN_IN_REFUSALS.some((code) => isServiceError(result.error, code))) {
        logger.error(errorInfo(result.error), 'Could not check a sign-in');
        res.status(503).json({ success: false, error: { code: 'UNAVAILABLE', message: 'Sign-in is not possible right now. Try again shortly.' } });
        return;
      }
      logger.warn({ username, errMsg: result.error.message }, 'Login failed');
      res.status(401).json({ success: false, error: SIGN_IN_REFUSED });
      return;
    }

    logger.info({ userId: result.value.user.id }, 'User logged in');
    setRefreshTokenCookie(res, result.value.refreshToken);

    res.json({
      success: true,
      data: {
        user: result.value.user,
        accessToken: result.value.accessToken,
      },
    });
  }

  static async refresh(req: Request, res: Response): Promise<void> {
    const refreshToken = getRefreshTokenFromCookie(req.cookies as Record<string, string | undefined>);

    if (!refreshToken) {
      res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'No refresh token provided' } });
      return;
    }

    const result = await AuthService.refreshSession(refreshToken, sessionMetadata(req));

    if (!result.ok && !isServiceError(result.error, 'UNAUTHORIZED')) {
      // The token may be good: clearing the cookie would sign the person out (#473).
      logger.error(errorInfo(result.error), 'Could not refresh a session');
      res.status(503).json({ success: false, error: { code: 'UNAVAILABLE', message: 'The session cannot be refreshed right now; try again shortly' } });
      return;
    }

    if (!result.ok) {
      clearRefreshTokenCookie(res);
      res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid refresh token' } });
      return;
    }

    setRefreshTokenCookie(res, result.value.refreshToken);
    // The user rides along so the web replaces its permission list (#219).
    res.json({ success: true, data: { user: result.value.user, accessToken: result.value.accessToken } });
  }

  static async reauthenticate(req: Request, res: Response): Promise<void> {
    if (req.sessionId === undefined || !req.user) {
      deny(req, res, DENY_REASON.NO_PERMISSION);
      return;
    }

    const { password } = req.body as { password: string };
    const result = await AuthService.reauthenticate(req.user.id, req.sessionId, password, req.ip ?? null);

    if (!result.ok && isServiceError(result.error, 'UNAUTHORIZED')) {
      deny(req, res, DENY_REASON.SESSION_REVOKED);
      return;
    }

    if (!result.ok) {
      // 400, not 401: the web would take that for an ended session, and send and count the password twice.
      const status = isServiceError(result.error, 'INVALID_CREDENTIALS') ? 400 : mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    res.status(204).send();
  }

  static async logout(req: Request, res: Response): Promise<void> {
    if (req.sessionId === undefined) {
      // An API key: it has no session to end, and goes on working.
      deny(req, res, DENY_REASON.NO_PERMISSION);
      return;
    }

    const refreshToken = getRefreshTokenFromCookie(req.cookies as Record<string, string | undefined>);
    const result = await AuthService.logout(req.sessionId, refreshToken, req.ip ?? null);

    if (!result.ok && isServiceError(result.error, 'UNAUTHORIZED')) {
      deny(req, res, DENY_REASON.SESSION_REVOKED);
      return;
    }

    if (!result.ok) {
      // The cookie stays: the session it renews is still open.
      logger.error(errorInfo(result.error), 'Could not end a session');
      res.status(503).json({ success: false, error: { code: 'UNAVAILABLE', message: 'The session could not be ended. Try again shortly.' } });
      return;
    }

    clearRefreshTokenCookie(res);
    res.json({ success: true, data: { message: 'Logged out successfully' } });
  }
}
