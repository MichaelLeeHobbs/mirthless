import { Router, type IRouter } from 'express';
import { z } from 'zod/v4';
import {
  createChannelSchema,
  updateChannelSchema,
  channelListQuerySchema,
  patchChannelEnabledSchema,
  setChannelGroupsSchema,
  channelAccessQuerySchema,
  idSchema,
  type SetChannelGroupsInput,
  createTestCaseSchema,
  replaceTestCaseSchema,
  replaySchema,
  runTestCasesQuerySchema,
  runTestCasesSchema,
  tryTestCaseSchema,
} from '@galvanigraph/core-models';
import { ChannelController } from '../controllers/channel.controller.js';
import { ChannelGroupController } from '../controllers/channel-group.controller.js';
import { requireAllPermissions, requirePermission, scopeToChannel } from '../middleware/permission.middleware.js';
import { requireRecentCheckWhen } from '../middleware/recent-check.middleware.js';
import { GrantService } from '../services/grant.service.js';
import { testRunRateLimiter } from '../middleware/rate-limit.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { ChannelTestController } from '../controllers/channel-test.controller.js';

const uuidParamsSchema = z.object({
  id: idSchema,
});

const messageParamsSchema = uuidParamsSchema.extend({ msgId: z.coerce.number().int().positive() });

const testCaseParamsSchema = uuidParamsSchema.extend({ caseId: idSchema });

const router: IRouter = Router();
// Every route here that names a channel checks its permission on that channel (D-310).
scopeToChannel(router);

router.get(
  '/',
  requirePermission('channels:read'),
  validate({ query: channelListQuerySchema }),
  ChannelController.list
);

router.post(
  '/',
  requirePermission('channels:write'),
  validate({ body: createChannelSchema }),
  ChannelController.create
);

router.get(
  '/:id',
  requirePermission('channels:read'),
  validate({ params: uuidParamsSchema }),
  ChannelController.getById
);

router.put(
  '/:id',
  requirePermission('channels:write'),
  validate({ params: uuidParamsSchema, body: updateChannelSchema }),
  ChannelController.update
);

router.delete(
  '/:id',
  requirePermission('channels:delete'),
  validate({ params: uuidParamsSchema }),
  ChannelController.delete
);

// Runs the channel's code on the server, as a script test run does and under the same limits (D-286, D-603).
router.post(
  '/:id/test-cases/try',
  requirePermission('channels:write'),
  testRunRateLimiter,
  validate({ params: uuidParamsSchema, body: tryTestCaseSchema }),
  ChannelTestController.try
);

// Saved cases on the saved or the deployed channel: nothing here is the caller's own code. A CI job that deploys can run them.
router.post(
  '/:id/test-cases/run',
  requirePermission('channels:write', 'channels:deploy'),
  testRunRateLimiter,
  validate({ params: uuidParamsSchema, query: runTestCasesQuerySchema, body: runTestCasesSchema }),
  ChannelTestController.runSaved
);

// Runs the channel's code, as a test does, and gives what comes out of stored messages (D-607).
router.post(
  '/:id/replay',
  requireAllPermissions('channels:write', 'messages:read'),
  testRunRateLimiter,
  validate({ params: uuidParamsSchema, body: replaySchema }),
  ChannelTestController.replay
);

router.post(
  '/:id/replay/:msgId',
  requireAllPermissions('channels:write', 'messages:read'),
  testRunRateLimiter,
  validate({ params: messageParamsSchema }),
  ChannelTestController.replayOne
);

router.get(
  '/:id/test-cases',
  requirePermission('channels:read'),
  validate({ params: uuidParamsSchema }),
  ChannelTestController.list
);

router.post(
  '/:id/test-cases',
  requirePermission('channels:write'),
  validate({ params: uuidParamsSchema, body: createTestCaseSchema }),
  ChannelTestController.create
);

router.get(
  '/:id/test-cases/:caseId',
  requirePermission('channels:read'),
  validate({ params: testCaseParamsSchema }),
  ChannelTestController.getById
);

router.put(
  '/:id/test-cases/:caseId',
  requirePermission('channels:write'),
  validate({ params: testCaseParamsSchema, body: replaceTestCaseSchema }),
  ChannelTestController.replace
);

router.delete(
  '/:id/test-cases/:caseId',
  requirePermission('channels:write'),
  validate({ params: testCaseParamsSchema }),
  ChannelTestController.delete
);

// Whether an enabled channel comes back at a restart is deploy control (#225).
router.patch(
  '/:id/enabled',
  requirePermission('channels:deploy'),
  validate({ params: uuidParamsSchema, body: patchChannelEnabledSchema }),
  ChannelController.setEnabled
);

// Lists people and how they hold access, so users:read (D-310).
router.get(
  '/:id/access',
  requirePermission('users:read'),
  validate({ params: uuidParamsSchema, query: channelAccessQuerySchema }),
  ChannelController.access
);

// Replaces the channel's group memberships in one transaction (#223).
router.put(
  '/:id/groups',
  requirePermission('channels:write'),
  validate({ params: uuidParamsSchema, body: setChannelGroupsSchema }),
  requireRecentCheckWhen((req) => GrantService.givesAccessByGroups(req.params['id'] as string, (req.body as SetChannelGroupsInput).groupIds)),
  ChannelGroupController.setChannelGroups
);

router.post(
  '/:id/clone',
  requirePermission('channels:write'),
  validate({
    params: uuidParamsSchema,
    body: z.object({ name: z.string().min(1).max(255), groupId: idSchema.optional() }),
  }),
  ChannelController.clone
);

export default router;
