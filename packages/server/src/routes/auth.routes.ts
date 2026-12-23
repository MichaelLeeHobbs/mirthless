import { Router, type IRouter } from 'express';
import { AuthController } from '../controllers/auth.controller.js';
import { SingleSignOnController } from '../controllers/single-sign-on.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { authRateLimiter, refreshRateLimiter, singleSignOnRateLimiter } from '../middleware/rate-limit.middleware.js';
import { authJsonBody } from '../middleware/body-limit.middleware.js';
import { z } from 'zod/v4';

const loginSchema = z.object({
  // PostgreSQL refuses U+0000 in text, which would read as a server that is down.
  username: z.string().min(1, 'Username is required').refine((v) => !v.includes('\0'), 'Username is not valid'),
  password: z.string().min(1, 'Password is required'),
});

const reauthenticateSchema = z.object({ password: z.string().min(1, 'Password is required') });

const router: IRouter = Router();

// Login reads its body only after the limiter.
router.post('/login', authRateLimiter, authJsonBody, validate({ body: loginSchema }), AuthController.login);

// Refresh reads a cookie, so it has no body to validate.
router.post('/refresh', refreshRateLimiter, AuthController.refresh);

// No limiter: a wrong password counts towards the account's lock, as in POST /users/me/password.
router.post('/reauthenticate', authenticate, authJsonBody, validate({ body: reauthenticateSchema }), AuthController.reauthenticate);

// Which ways the caller has to do that.
router.get('/reauthenticate', authenticate, SingleSignOnController.proofs);

router.post('/logout', authenticate, AuthController.logout);

router.get('/methods', SingleSignOnController.methods);

// A POST, so that no link or image of another site starts one. A form there can, but cannot finish it.
router.post('/oidc/start', singleSignOnRateLimiter, SingleSignOnController.start);

router.post('/oidc/check', authenticate, singleSignOnRateLimiter, SingleSignOnController.startCheck);

router.get('/oidc/callback', singleSignOnRateLimiter, SingleSignOnController.callback);

router.get('/oidc/identity', SingleSignOnController.identity);

export default router;
