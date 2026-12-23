import { errorInfo } from '@galvanigraph/core-util';
import type { Request, Response } from 'express';
import type { ChannelImportInput } from '@galvanigraph/core-models';
import { ChannelExportService } from '../services/channel-export.service.js';
import { ChannelImportService } from '../services/channel-import.service.js';
import { mapErrorToStatus, errorResponse, sendTar } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';
import { channelScopeOf } from '../lib/channel-scope.js';
import { isServiceError } from '../lib/service-error.js';

/** `all`: only a service error, which names the channel that could not be read, tells the caller more than that it failed. */
function refuseExport(res: Response, error: Error, all: boolean): void {
  const body = !all || isServiceError(error) ? errorResponse(error) : { code: 'INTERNAL', message: 'Export failed' };
  res.status(mapErrorToStatus(error)).json({ success: false, error: body });
}

export class ChannelExportController {
  static async exportChannelFiles(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const result = await ChannelExportService.exportChannelFiles(id, { userId: req.user?.id ?? null, ipAddress: req.ip ?? null });
    if (!result.ok) {
      logger.error({ ...errorInfo(result.error), channelId: id }, 'Failed to export a channel as files');
      refuseExport(res, result.error, false);
      return;
    }
    sendTar(res, `channel-${id}`, result.value);
  }

  static async exportAllFiles(req: Request, res: Response): Promise<void> {
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await ChannelExportService.exportAllFiles(context, await channelScopeOf(req, 'channels:read'));
    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Failed to export all channels as files');
      refuseExport(res, result.error, true);
      return;
    }
    sendTar(res, 'channels', result.value);
  }

  static async exportChannel(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await ChannelExportService.exportChannel(id, context);

    if (!result.ok) {
      logger.error({ ...errorInfo(result.error), channelId: id }, 'Failed to export channel');
      refuseExport(res, result.error, false);
      return;
    }

    res.json({ success: true, data: result.value });
  }

  static async exportAll(req: Request, res: Response): Promise<void> {
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await ChannelExportService.exportAll(context, await channelScopeOf(req, 'channels:read'));

    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Failed to export all channels');
      refuseExport(res, result.error, true);
      return;
    }

    res.json({ success: true, data: result.value });
  }

  static async importChannels(req: Request, res: Response): Promise<void> {
    const input = req.body as ChannelImportInput;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const placement = input.groupId === undefined ? {} : { groupId: input.groupId };
    const result = await ChannelImportService.importChannels(input.channels, input.collisionMode, context, placement);

    if (!result.ok) {
      // A group the caller cannot use answers 400/403/404; anything else is 500.
      const status = mapErrorToStatus(result.error);
      logger.error(errorInfo(result.error), 'Failed to import channels');
      res.status(status).json({ success: false, error: status === 500 ? { code: 'INTERNAL', message: 'Import failed' } : errorResponse(result.error) });
      return;
    }

    logger.info({ result: result.value }, 'Channels imported');
    res.json({ success: true, data: result.value });
  }
}
