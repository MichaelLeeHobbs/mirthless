import type { Request, Response } from 'express';
import type { Result } from 'stderr-lib';
import { AUDIT_ACTION, type ReprocessItemsQuery, type ReprocessPreviewInput, type ReprocessStartInput } from '@galvanigraph/core-models';
import { recordReadOrRefuse } from '../lib/audited-read.js';
import { errorResponse, mapErrorToStatus } from '../lib/controller-helpers.js';
import type { AuditContext } from '../lib/event-emitter.js';
import logger from '../lib/logger.js';
import { ReprocessJobService } from '../services/reprocess-job.service.js';

const callerOf = (req: Request): AuditContext => ({ userId: req.user?.id ?? null, ipAddress: req.ip ?? null });

function answer(res: Response, result: Result<unknown>, what: string, status = 200): void {
  if (!result.ok) {
    logger.warn({ errMsg: result.error.message, what }, 'A reprocess job request failed');
    res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
    return;
  }
  res.status(status).json({ success: true, data: result.value ?? null });
}

export class ReprocessJobController {
  /** Recorded as the search it is, before it is answered (D-312). */
  static async preview(req: Request, res: Response): Promise<void> {
    const channelId = req.params['id'] as string;
    const input = req.body as ReprocessPreviewInput;
    const result = await ReprocessJobService.preview(channelId, input);
    if (result.ok) {
      const { contentSearch, ...filters } = input.filter ?? {};
      const recorded = await recordReadOrRefuse(req, res, {
        action: AUDIT_ACTION.MESSAGE_SEARCHED, channelId,
        attributes: {
          purpose: 'REPROCESS', term: contentSearch ?? null, filters, destinations: input.destinations ?? null, again: input.again, total: result.value.messages,
          ...(input.messageIds === undefined ? {} : { messageIds: input.messageIds }),
        },
      });
      if (!recorded) return;
    }
    answer(res, result, 'preview');
  }

  static async start(req: Request, res: Response): Promise<void> {
    const channelId = req.params['id'] as string;
    const result = await ReprocessJobService.start(channelId, req.body as ReprocessStartInput, callerOf(req));
    if (result.ok) logger.info({ channelId, jobId: result.value.id, items: result.value.items }, 'Reprocess job started');
    answer(res, result, 'start', 201);
  }

  static async latest(req: Request, res: Response): Promise<void> {
    answer(res, await ReprocessJobService.latest(req.params['id'] as string), 'latest');
  }

  static async items(req: Request, res: Response): Promise<void> {
    answer(res, await ReprocessJobService.items(req.params['id'] as string, req.params['jobId'] as string, req.query as unknown as ReprocessItemsQuery), 'items');
  }

  static async cancel(req: Request, res: Response): Promise<void> {
    const [channelId, jobId] = [req.params['id'] as string, req.params['jobId'] as string];
    const result = await ReprocessJobService.cancel(channelId, jobId, callerOf(req));
    if (result.ok) logger.info({ channelId, jobId }, 'Reprocess job cancelled');
    answer(res, result, 'cancel');
  }
}
