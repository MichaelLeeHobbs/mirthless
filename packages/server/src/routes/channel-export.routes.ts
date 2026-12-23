import { Router, type IRouter } from 'express';
import { z } from 'zod/v4';
import { channelFilesImportQuerySchema, channelImportSchema, idSchema } from '@galvanigraph/core-models';
import { ChannelExportController } from '../controllers/channel-export.controller.js';
import { archiveBody, largeJsonBody } from '../middleware/body-limit.middleware.js';
import { requirePermission, scopeToChannel } from '../middleware/permission.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const uuidParamsSchema = z.object({
  id: idSchema,
});

const router: IRouter = Router();
// Every route here that names a channel checks its permission on that channel (D-310).
scopeToChannel(router);

// Large bodies are parsed here, after authentication, never before it.
router.use(largeJsonBody);

router.get(
  '/export',
  requirePermission('channels:read'),
  ChannelExportController.exportAll
);

router.get(
  '/export/files',
  requirePermission('channels:read'),
  ChannelExportController.exportAllFiles
);

router.get(
  '/:id/export/files',
  requirePermission('channels:read'),
  validate({ params: uuidParamsSchema }),
  ChannelExportController.exportChannelFiles
);

router.get(
  '/:id/export',
  requirePermission('channels:read'),
  validate({ params: uuidParamsSchema }),
  ChannelExportController.exportChannel
);

router.post(
  '/import',
  requirePermission('channels:write'),
  // Its options are in the body: one in the query, such as dryRun, would be ignored.
  validate({ query: z.strictObject({}), body: channelImportSchema }),
  ChannelExportController.importChannels
);

router.post(
  '/import/files',
  requirePermission('channels:write'),
  validate({ query: channelFilesImportQuerySchema }),
  archiveBody,
  ChannelExportController.importChannelFiles
);

export default router;
