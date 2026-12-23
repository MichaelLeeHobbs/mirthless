import type { Request, Response } from 'express';
import type { RunChannelTestInput } from '@galvanigraph/core-models';
import { ChannelTestService } from '../services/channel-test.service.js';
import { errorResponse, mapErrorToStatus, untilCallerLeaves } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';

export class ChannelTestController {
  static async run(req: Request, res: Response): Promise<void> {
    const channelId = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await ChannelTestService.run(channelId, req.body as RunChannelTestInput, context, untilCallerLeaves(res));
    if (!result.ok) {
      // The error's text can quote the case (PHI), so only its code is logged.
      const errCode = (result.error as { code?: unknown }).code;
      logger.error({ errCode: typeof errCode === 'string' ? errCode : result.error.name, channelId }, 'Channel test failed to run');
      res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
      return;
    }
    res.json({ success: true, data: result.value });
  }
}
