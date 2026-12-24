import { Router, type IRouter } from 'express';
import {
  bulkDeleteParamsSchema, reprocessItemsQuerySchema, reprocessJobParamsSchema, reprocessPreviewInputSchema, reprocessStartInputSchema,
} from '@galvanigraph/core-models';
import { ReprocessJobController } from '../controllers/reprocess-job.controller.js';
import { requireAllPermissions, scopeToChannel } from '../middleware/permission.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const router: IRouter = Router();
scopeToChannel(router);

// A filter answers whether a message with a text exists, so both.
const mayReprocess = requireAllPermissions('messages:reprocess', 'messages:read');

router.post('/:id/reprocess-jobs/preview', mayReprocess, validate({ params: bulkDeleteParamsSchema, body: reprocessPreviewInputSchema }), ReprocessJobController.preview);
router.post('/:id/reprocess-jobs', mayReprocess, validate({ params: bulkDeleteParamsSchema, body: reprocessStartInputSchema }), ReprocessJobController.start);
router.get('/:id/reprocess-jobs/latest', mayReprocess, validate({ params: bulkDeleteParamsSchema }), ReprocessJobController.latest);
router.get('/:id/reprocess-jobs/:jobId/items', mayReprocess, validate({ params: reprocessJobParamsSchema, query: reprocessItemsQuerySchema }), ReprocessJobController.items);
router.post('/:id/reprocess-jobs/:jobId/cancel', mayReprocess, validate({ params: reprocessJobParamsSchema }), ReprocessJobController.cancel);

export default router;
