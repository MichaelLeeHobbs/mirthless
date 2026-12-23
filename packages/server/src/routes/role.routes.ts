// A clone is a create with `clonedFrom` (D-310).

import { Router, type IRouter } from 'express';
import { createRoleSchema, updateRoleSchema, roleIdParamSchema } from '@galvanigraph/core-models';
import { RoleController } from '../controllers/role.controller.js';
import { requirePermission } from '../middleware/permission.middleware.js';
import { requireRecentCheck } from '../middleware/recent-check.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

const router: IRouter = Router();

router.get('/', requirePermission('roles:read'), RoleController.list);

router.get('/:id', requirePermission('roles:read'), validate({ params: roleIdParamSchema }), RoleController.get);

router.post('/', requirePermission('roles:write'), validate({ body: createRoleSchema }), requireRecentCheck, RoleController.create);

router.put('/:id', requirePermission('roles:write'), validate({ params: roleIdParamSchema, body: updateRoleSchema }), requireRecentCheck, RoleController.update);

router.delete('/:id', requirePermission('roles:write'), validate({ params: roleIdParamSchema }), requireRecentCheck, RoleController.delete);

export default router;
