import { Router, type IRouter } from 'express';
import {
  reprocessParamsSchema,
  bulkDeleteInputSchema,
  bulkDeleteParamsSchema,
  resendParamsSchema,
} from '@galvanigraph/core-models';
import { MessageReprocessController } from '../controllers/message-reprocess.controller.js';
import { requirePermission, scopeToChannel } from '../middleware/permission.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const router: IRouter = Router();
// Every route here that names a channel checks its permission on that channel (D-310).
scopeToChannel(router);

// The literal segment (bulk) comes before `/:msgId` routes so it
// is not captured as a message id.
router.delete(
  '/:id/messages/bulk',
  requirePermission('messages:delete'),
  validate({ params: bulkDeleteParamsSchema, body: bulkDeleteInputSchema }),
  MessageReprocessController.bulkDelete,
);

router.post(
  '/:id/messages/:msgId/reprocess',
  requirePermission('messages:reprocess'),
  validate({ params: reprocessParamsSchema }),
  MessageReprocessController.reprocess,
);

router.post(
  '/:id/messages/:msgId/connectors/:metaDataId/resend',
  requirePermission('messages:reprocess'),
  validate({ params: resendParamsSchema }),
  MessageReprocessController.resend,
);

export default router;
