import type { Request, Response } from 'express';
import { errorInfo } from '@galvanigraph/core-util';
import { SIGNED_IN_PATH, SINGLE_SIGN_ON_REFUSAL, type LinkIdentityInput, type SingleSignOnRefusal, type UpdateSingleSignOnInput } from '@galvanigraph/core-models';
import { config } from '../config/index.js';
import { errorResponse, mapErrorToStatus } from '../lib/controller-helpers.js';
import { setRefreshTokenCookie } from '../lib/cookies.js';
import logger from '../lib/logger.js';
import { clearSignInChecks, clearUnknownIdentity, readSignInChecks, readUnknownIdentity, setSignInChecks, setUnknownIdentity } from '../lib/single-sign-on-cookies.js';
import { IdentityService } from '../services/identity.service.js';
import { SingleSignOnService } from '../services/single-sign-on.service.js';
import { sessionMetadata } from './auth.controller.js';

function actorOf(req: Request): { readonly userId: string; readonly ipAddress: string | null } {
  return { userId: req.user!.id, ipAddress: req.ip ?? null };
}

function refuse(res: Response, error: unknown, what: string): void {
  const status = mapErrorToStatus(error);
  logger.warn({ ...errorInfo(error) }, what);
  res.status(status).json({ success: false, error: errorResponse(error) });
}

/** Only ever a page of the console, and never with anything from the request. */
function backTo(res: Response, path: string): void {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.redirect(303, new URL(path, config.FRONTEND_URL).href);
}

function backToSignIn(res: Response, why: SingleSignOnRefusal): void {
  backTo(res, `/login?sso=${why}`);
}

export class SingleSignOnController {
  static async methods(_req: Request, res: Response): Promise<void> {
    const label = await SingleSignOnService.label();
    if (!label.ok) { refuse(res, label.error, 'Could not read the sign-in methods'); return; }
    res.json({ success: true, data: { singleSignOn: label.value === null ? null : { label: label.value } } });
  }

  static async start(_req: Request, res: Response): Promise<void> {
    const started = await SingleSignOnService.start();
    if (!started.ok) { refuse(res, started.error, 'Could not start a single sign-on'); return; }
    clearUnknownIdentity(res);
    setSignInChecks(res, started.value.checks);
    res.json({ success: true, data: { url: started.value.url } });
  }

  static async callback(req: Request, res: Response): Promise<void> {
    const checks = readSignInChecks(req);
    // Whatever comes of it, these checks are for one answer.
    clearSignInChecks(res);
    if (checks === null) {
      logger.warn('A single sign-on came back to a browser that did not start it, or too late');
      backToSignIn(res, SINGLE_SIGN_ON_REFUSAL.FAILED);
      return;
    }
    const finished = await SingleSignOnService.finish(new URL(req.originalUrl, 'http://localhost').search, checks, sessionMetadata(req));
    if (!finished.ok) {
      logger.error(errorInfo(finished.error), 'A single sign-on could not be finished');
      backToSignIn(res, SINGLE_SIGN_ON_REFUSAL.UNAVAILABLE);
      return;
    }
    if ('refused' in finished.value) {
      if (finished.value.identity) setUnknownIdentity(res, finished.value.identity);
      backToSignIn(res, finished.value.refused);
      return;
    }
    logger.info({ userId: finished.value.user.id }, 'User signed in by single sign-on');
    setRefreshTokenCookie(res, finished.value.refreshToken);
    backTo(res, SIGNED_IN_PATH);
  }

  /** Who the provider said this browser's person is, when no account is linked to them. */
  static identity(req: Request, res: Response): void {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: readUnknownIdentity(req) });
  }

  static async get(_req: Request, res: Response): Promise<void> {
    const settings = await SingleSignOnService.get();
    if (!settings.ok) { refuse(res, settings.error, 'Could not read the single sign-on settings'); return; }
    res.json({ success: true, data: settings.value });
  }

  static async set(req: Request, res: Response): Promise<void> {
    const saved = await SingleSignOnService.set(req.body as UpdateSingleSignOnInput, actorOf(req));
    if (!saved.ok) { refuse(res, saved.error, 'The single sign-on settings were not saved'); return; }
    logger.info({ userId: req.user!.id, enabled: saved.value.enabled }, 'Single sign-on settings changed');
    res.json({ success: true, data: saved.value });
  }

  static async listLinks(req: Request, res: Response): Promise<void> {
    const links = await IdentityService.list(req.params['id'] as string);
    if (!links.ok) { refuse(res, links.error, 'Could not read the single sign-on links of a user'); return; }
    res.json({ success: true, data: links.value });
  }

  static async link(req: Request, res: Response): Promise<void> {
    const { subject } = req.body as LinkIdentityInput;
    const linked = await IdentityService.link(req.params['id'] as string, subject, actorOf(req));
    if (!linked.ok) { refuse(res, linked.error, 'A single sign-on link was not made'); return; }
    res.status(204).send();
  }

  static async unlink(req: Request, res: Response): Promise<void> {
    const removed = await IdentityService.unlink(req.params['id'] as string, req.params['identityId'] as string, actorOf(req));
    if (!removed.ok) { refuse(res, removed.error, 'A single sign-on link was not removed'); return; }
    res.status(204).send();
  }
}
