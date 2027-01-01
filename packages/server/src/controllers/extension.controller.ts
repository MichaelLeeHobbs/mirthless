import type { Request, Response } from 'express';
import { ExtensionService } from '../services/extension.service.js';
import { mapErrorToStatus, errorResponse } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';

export class ExtensionController {
  static list(_req: Request, res: Response): void {
    res.json({ success: true, data: ExtensionService.list() });
  }

  static getById(req: Request, res: Response): void {
    const id = req.params['id'] as string;
    const result = ExtensionService.getById(id);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, extensionId: id }, 'Failed to get extension');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    res.json({ success: true, data: result.value });
  }
}
