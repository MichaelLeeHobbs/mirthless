import { Router, type IRouter } from 'express';
import { updateSingleSignOnSchema } from '@galvanigraph/core-models';
import { SingleSignOnController } from '../controllers/single-sign-on.controller.js';
import { requirePermission } from '../middleware/permission.middleware.js';
import { requireRecentCheck } from '../middleware/recent-check.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const router: IRouter = Router();

router.get('/', requirePermission('settings:read'), SingleSignOnController.get);

router.put('/', requirePermission('settings:write'), validate({ body: updateSingleSignOnSchema }), requireRecentCheck, SingleSignOnController.set);

export default router;
