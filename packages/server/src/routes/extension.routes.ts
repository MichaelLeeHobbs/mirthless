import { Router, type IRouter } from 'express';
import { z } from 'zod';
import { ExtensionController } from '../controllers/extension.controller.js';
import { requirePermission } from '../middleware/permission.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const idParam = z.object({ id: z.string().min(1) });

const router: IRouter = Router();

router.get(
  '/',
  requirePermission('settings:read'),
  ExtensionController.list,
);

router.get(
  '/:id',
  requirePermission('settings:read'),
  validate({ params: idParam }),
  ExtensionController.getById,
);

export default router;
