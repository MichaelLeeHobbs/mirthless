import { Router, type IRouter } from 'express';
import { z } from 'zod/v4';
import { PrunerSchedulerController } from '../controllers/pruner-scheduler.controller.js';
import { requirePermission } from '../middleware/permission.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const revisionSchema = z.number().int().min(0).optional();

const updateScheduleSchema = z.object({
  enabled: z.boolean().optional(),
  cronExpression: z.string().min(1).optional(),
  revisions: z.object({ enabled: revisionSchema, cronExpression: revisionSchema }).optional(),
}).refine((change) => change.enabled !== undefined || change.cronExpression !== undefined, 'Give enabled, cronExpression or both');

const router: IRouter = Router();

router.get(
  '/schedule',
  requirePermission('settings:read'),
  PrunerSchedulerController.getStatus,
);

router.put(
  '/schedule',
  requirePermission('settings:write'),
  validate({ body: updateScheduleSchema }),
  PrunerSchedulerController.updateSchedule,
);

export default router;
