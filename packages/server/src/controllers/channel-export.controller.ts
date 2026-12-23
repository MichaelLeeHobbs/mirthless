import { errorInfo } from '@galvanigraph/core-util';
import type { Request, Response } from 'express';
import type { Result } from 'stderr-lib';
import type { ChannelFilesImportQuery, ChannelImportInput, ImportResult } from '@galvanigraph/core-models';
import { ChannelExportService } from '../services/channel-export.service.js';
import { ChannelImportService, type ImportPlacement } from '../services/channel-import.service.js';
import { mapErrorToStatus, errorResponse, sendTar } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';
import { channelScopeOf } from '../lib/channel-scope.js';
import { isServiceError } from '../lib/service-error.js';
import { archiveOf } from '../middleware/body-limit.middleware.js';

/** `all`: only a service error, which names the channel that could not be read, tells the caller more than that it failed. */
function refuseExport(res: Response, error: Error, all: boolean): void {
  const body = !all || isServiceError(error) ? errorResponse(error) : { code: 'INTERNAL', message: 'Export failed' };
  res.status(mapErrorToStatus(error)).json({ success: false, error: body });
}

async function placementOf(req: Request, { groupId, dryRun }: Pick<ChannelImportInput, 'groupId' | 'dryRun'>): Promise<ImportPlacement> {
  return {
    ...(groupId === undefined ? {} : { groupId }),
    ...(dryRun ? { dryRun: await channelScopeOf(req, 'channels:read') } : {}),
  };
}

function sendImport(res: Response, result: Result<ImportResult>): void {
  if (!result.ok) {
    // An archive or a group that cannot be used answers 400/403/404; anything else is 500.
    const status = mapErrorToStatus(result.error);
    logger.error(errorInfo(result.error), 'Failed to import channels');
    res.status(status).json({ success: false, error: status === 500 ? { code: 'INTERNAL', message: 'Import failed' } : errorResponse(result.error) });
    return;
  }
  const { preview, ...counts } = result.value;
  logger.info({ result: counts }, preview === undefined ? 'Channels imported' : 'Dry run of a channel import');
  res.json({ success: true, data: result.value });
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
    sendImport(res, await ChannelImportService.importChannels(input.channels, input.collisionMode, context, await placementOf(req, input)));
  }

  static async importChannelFiles(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as ChannelFilesImportQuery;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    sendImport(res, await ChannelImportService.importFiles(archiveOf(req), query.collisionMode, context, await placementOf(req, query)));
  }
}
