import { Router, type IRouter } from 'express';
import {
  createUserSchema,
  updateUserSchema,
  changePasswordSchema,
  changeOwnPasswordSchema,
  userIdParamSchema,
  setAssignmentsSchema,
  deleteUserQuerySchema,
  identityParamsSchema,
  linkIdentitySchema,
  type DeleteUserQuery,
  type UpdateUserInput,
} from '@galvanigraph/core-models';
import { SingleSignOnController } from '../controllers/single-sign-on.controller.js';
import { UserController } from '../controllers/user.controller.js';
import { requirePermission } from '../middleware/permission.middleware.js';
import { requireRecentCheck, requireRecentCheckWhen } from '../middleware/recent-check.middleware.js';
import { validate } from '../middleware/validate.middleware.js';

/** Disabling someone never waits for a check. */
function givesAccess({ role, enabled }: UpdateUserInput): boolean {
  return role !== undefined || enabled === true;
}

const router: IRouter = Router();

// No permission: every user may change their own password. Registered before
// `/:id/password` so `me` is not treated as an id.
router.post(
  '/me/password',
  validate({ body: changeOwnPasswordSchema }),
  UserController.changeOwnPassword,
);

router.get(
  '/',
  requirePermission('users:read'),
  UserController.list,
);

router.post(
  '/',
  requirePermission('users:write'),
  validate({ body: createUserSchema }),
  requireRecentCheck,
  UserController.create,
);

router.get(
  '/:id',
  requirePermission('users:read'),
  validate({ params: userIdParamSchema }),
  UserController.getById,
);

router.get(
  '/:id/permissions',
  requirePermission('users:read'),
  validate({ params: userIdParamSchema }),
  UserController.getPermissions,
);

router.get(
  '/:id/assignments',
  requirePermission('users:read'),
  validate({ params: userIdParamSchema }),
  UserController.getAssignments,
);

router.put(
  '/:id/assignments',
  requirePermission('users:write'),
  validate({ params: userIdParamSchema, body: setAssignmentsSchema }),
  requireRecentCheck,
  UserController.setAssignments,
);

router.put(
  '/:id',
  requirePermission('users:write'),
  validate({ params: userIdParamSchema, body: updateUserSchema }),
  requireRecentCheckWhen((req) => givesAccess(req.body as UpdateUserInput)),
  UserController.update,
);

router.delete(
  '/:id',
  requirePermission('users:delete'),
  validate({ params: userIdParamSchema, query: deleteUserQuerySchema }),
  // Keys that are taken over come back with new secrets.
  requireRecentCheckWhen((req) => (req.query as unknown as DeleteUserQuery).takeOwnership.length > 0),
  UserController.delete,
);

router.post(
  '/:id/password',
  requirePermission('users:write'),
  validate({ params: userIdParamSchema, body: changePasswordSchema }),
  requireRecentCheck,
  UserController.changePassword,
);

router.post(
  '/:id/unlock',
  requirePermission('users:write'),
  validate({ params: userIdParamSchema }),
  UserController.unlock,
);

router.get(
  '/:id/identities',
  requirePermission('users:read'),
  validate({ params: userIdParamSchema }),
  SingleSignOnController.listLinks,
);

router.post(
  '/:id/identities',
  requirePermission('users:write'),
  validate({ params: userIdParamSchema, body: linkIdentitySchema }),
  requireRecentCheck,
  SingleSignOnController.link,
);

router.delete(
  '/:id/identities/:identityId',
  requirePermission('users:write'),
  validate({ params: identityParamsSchema }),
  SingleSignOnController.unlink,
);

export default router;
