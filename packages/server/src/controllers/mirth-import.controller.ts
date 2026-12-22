import { errorInfo } from '@galvanigraph/core-util';
import type { Request, Response } from 'express';
import type { MirthImportInput } from '@galvanigraph/core-models';
import { MirthImportService } from '../services/mirth-import.service.js';
import { errorResponse, mapErrorToStatus } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';

export class MirthImportController {
  static async importFromXml(req: Request, res: Response): Promise<void> {
    const input = req.body as MirthImportInput;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };

    const result = await MirthImportService.importFromXml(input.xml, input, context);

    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Mirth Connect XML import failed');
      // What the server refused says so in its own words. Anything else is no fault of the file.
      const refused = mapErrorToStatus(result.error) !== 500;
      res.status(refused ? 400 : 500).json({
        success: false,
        error: refused ? { code: 'IMPORT_FAILED', message: result.error.message } : errorResponse(result.error),
      });
      return;
    }

    res.json({ success: true, data: result.value });
  }

  static async preview(req: Request, res: Response): Promise<void> {
    const input = req.body as MirthImportInput;

    const convertResult = MirthImportService.convertXml(input.xml);

    if (!convertResult.ok) {
      logger.error(errorInfo(convertResult.error), 'Mirth Connect XML preview failed');
      res.status(400).json({
        success: false,
        error: { code: 'PARSE_FAILED', message: convertResult.error.message ?? 'Failed to parse Mirth Connect XML' },
      });
      return;
    }

    res.json({ success: true, data: convertResult.value });
  }
}
