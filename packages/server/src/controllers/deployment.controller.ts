import type { Request, Response } from 'express';
import { AUDIT_ACTION } from '@galvanigraph/core-models';
import { recordReadOrRefuse } from '../lib/audited-read.js';
import { DeploymentService } from '../services/deployment.service.js';
import { mapErrorToStatus, errorResponse } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';
import { channelScopeOf, inScope } from '../lib/channel-scope.js';

function refuseSend(res: Response, channelId: string, error: Error): void {
  logger.warn({ errMsg: error.message, channelId }, 'Failed to send message');
  const body = errorResponse(error);
  if (body.code === 'INTERNAL') body.message = 'The server failed while storing the message. Look for it in the channel before you send it again.';
  res.status(mapErrorToStatus(error)).json({ success: false, error: body });
}

export class DeploymentController {
  static async deploy(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.deploy(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, channelId: id }, 'Failed to deploy channel');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel deployed');
    res.json({ success: true, data: result.value });
  }

  static async undeploy(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.undeploy(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel undeployed');
    res.json({ success: true, data: result.value });
  }

  static async redeploy(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.redeploy(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, channelId: id }, 'Failed to redeploy channel');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel redeployed');
    res.json({ success: true, data: result.value });
  }

  static async start(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.start(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel started');
    res.json({ success: true, data: result.value });
  }

  static async stop(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.stop(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel stopped');
    res.json({ success: true, data: result.value });
  }

  static async halt(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.halt(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel halted');
    res.json({ success: true, data: result.value });
  }

  static async pause(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.pause(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel paused');
    res.json({ success: true, data: result.value });
  }

  static async resume(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await DeploymentService.resume(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ channelId: id }, 'Channel resumed');
    res.json({ success: true, data: result.value });
  }

  static async getStatus(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const result = await DeploymentService.getStatus(id);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    res.json({ success: true, data: result.value });
  }

  static async getAllStatuses(req: Request, res: Response): Promise<void> {
    const result = await DeploymentService.getAllStatuses();

    if (!result.ok) {
      res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    const scope = await channelScopeOf(req, 'channels:read');
    res.json({ success: true, data: result.value.filter((s) => inScope(scope, s.channelId)) });
  }

  static async sendMessage(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const { content } = req.body as { content: string };
    // Refused first: the record below counts a row against an API key's day.
    const taken = DeploymentService.checkTakesMessages(id);
    if (!taken.ok) {
      refuseSend(res, id, taken.error);
      return;
    }
    // The response carries the processed message, so the send is recorded first
    // (D-312): a refusal then means nothing was sent, and a retry is safe.
    const recorded = await recordReadOrRefuse(req, res, {
      action: AUDIT_ACTION.MESSAGE_SENT, channelId: id, attributes: { contentLength: content.length }, rows: 1,
    });
    if (!recorded) return;
    const result = await DeploymentService.sendMessage(id, content);

    if (!result.ok) {
      refuseSend(res, id, result.error);
      return;
    }

    logger.info({ channelId: id, messageId: result.value.messageId }, 'Message sent');
    res.json({ success: true, data: result.value });
  }
}
