import { errorInfo } from '@galvanigraph/core-util';
import type { Request, Response } from 'express';
import type {
  CreateCodeTemplateLibraryInput,
  UpdateCodeTemplateLibraryInput,
  CreateCodeTemplateInput,
  UpdateCodeTemplateInput,
  CodeTemplateFilesImportQuery,
  CodeTemplateListQuery,
} from '@galvanigraph/core-models';
import { ALL_CHANNELS } from '@galvanigraph/core-models';
import { CodeTemplateExportService } from '../services/code-template-export.service.js';
import { CodeTemplateImportService } from '../services/code-template-import.service.js';
import { CodeTemplateService } from '../services/code-template.service.js';
import { mapErrorToStatus, errorResponse, sendTar } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';
import { channelScopeOf, type ChannelScope } from '../lib/channel-scope.js';
import { archiveOf } from '../middleware/body-limit.middleware.js';

/**
 * The editor saves the links back, so someone who may change them on a channel outside
 * what they read must be sent that link, or their save drops it (#609).
 */
async function linkScope(req: Request): Promise<ChannelScope> {
  const read = await channelScopeOf(req, 'code_templates:read');
  const write = await channelScopeOf(req, 'code_templates:write');
  return read === ALL_CHANNELS || write === ALL_CHANNELS ? ALL_CHANNELS : [...read, ...write];
}

export class CodeTemplateController {
  static async exportFiles(req: Request, res: Response): Promise<void> {
    const result = await CodeTemplateExportService.exportFiles(await linkScope(req));
    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Failed to export code templates as files');
      res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
      return;
    }
    sendTar(res, 'libraries', result.value);
  }

  static async importFiles(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as CodeTemplateFilesImportQuery;
    const result = await CodeTemplateImportService.importFiles(archiveOf(req), query, { userId: req.user?.id ?? null, ipAddress: req.ip ?? null });
    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Failed to import code templates from files');
      res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
      return;
    }
    const { preview, ...counts } = result.value;
    logger.info({ result: counts }, preview === undefined ? 'Code templates imported from files' : 'Dry run of an import of code templates');
    res.json({ success: true, data: result.value });
  }

  static async listLibraries(req: Request, res: Response): Promise<void> {
    const result = await CodeTemplateService.listLibraries(await linkScope(req));

    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Failed to list libraries');
      res.status(500).json({ success: false, error: { code: 'INTERNAL', message: 'Internal server error' } });
      return;
    }

    res.json({ success: true, data: result.value });
  }

  static async createLibrary(req: Request, res: Response): Promise<void> {
    const input = req.body as CreateCodeTemplateLibraryInput;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await CodeTemplateService.createLibrary(input, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, name: input.name }, 'Failed to create library');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ libraryId: result.value.id }, 'Library created');
    res.status(201).json({ success: true, data: result.value });
  }

  static async updateLibrary(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const input = req.body as UpdateCodeTemplateLibraryInput;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await CodeTemplateService.updateLibrary(id, input, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, libraryId: id }, 'Failed to update library');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ libraryId: id }, 'Library updated');
    res.json({ success: true, data: result.value });
  }

  static async deleteLibrary(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await CodeTemplateService.deleteLibrary(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, libraryId: id }, 'Failed to delete library');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ libraryId: id }, 'Library deleted');
    res.status(204).send();
  }

  static async listTemplates(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as CodeTemplateListQuery;
    const result = await CodeTemplateService.listTemplates(query.libraryId);

    if (!result.ok) {
      logger.error(errorInfo(result.error), 'Failed to list templates');
      res.status(500).json({ success: false, error: { code: 'INTERNAL', message: 'Internal server error' } });
      return;
    }

    res.json({ success: true, data: result.value });
  }

  static async createTemplate(req: Request, res: Response): Promise<void> {
    const input = req.body as CreateCodeTemplateInput;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await CodeTemplateService.createTemplate(input, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, name: input.name }, 'Failed to create template');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ templateId: result.value.id }, 'Template created');
    res.status(201).json({ success: true, data: result.value });
  }

  static async updateTemplate(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const input = req.body as UpdateCodeTemplateInput;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await CodeTemplateService.updateTemplate(id, input, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, templateId: id }, 'Failed to update template');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ templateId: id }, 'Template updated');
    res.json({ success: true, data: result.value });
  }

  static async deleteTemplate(req: Request, res: Response): Promise<void> {
    const id = req.params['id'] as string;
    const context = { userId: req.user?.id ?? null, ipAddress: req.ip ?? null };
    const result = await CodeTemplateService.deleteTemplate(id, context);

    if (!result.ok) {
      const status = mapErrorToStatus(result.error);
      logger.warn({ errMsg: result.error.message, templateId: id }, 'Failed to delete template');
      res.status(status).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    logger.info({ templateId: id }, 'Template deleted');
    res.status(204).send();
  }
}
