import type { Request, Response } from 'express';
import type { Result } from 'stderr-lib';
import { AUDIT_ACTION, holdsPermission, type CreateTestCaseInput, type ReplaceTestCaseInput, type ReplayedMessage, type ReplayInput, type RunTestCasesInput, type RunTestCasesQuery, type TryTestCaseInput } from '@galvanigraph/core-models';
import { ChannelReplayService, type MapsToRead } from '../services/channel-replay.service.js';
import { ChannelTestCaseService } from '../services/channel-test-case.service.js';
import { ChannelTestService } from '../services/channel-test.service.js';
import { recordReadBestEffort, recordReadOrRefuse } from '../lib/audited-read.js';
import { auditContext, errorResponse, mapErrorToStatus, untilCallerLeaves } from '../lib/controller-helpers.js';
import { junitReport } from '../lib/junit-report.js';
import logger from '../lib/logger.js';

const channelOf = (req: Request): string => req.params['id'] as string;
const caseOf = (req: Request): string => req.params['caseId'] as string;

function answer<T>(req: Request, res: Response, result: Result<T>, what: string, status = 200): void {
  if (!result.ok) {
    // The error's text can quote the case (PHI), so only its code is logged.
    const errCode = (result.error as { code?: unknown }).code;
    logger.error({ errCode: typeof errCode === 'string' ? errCode : result.error.name, channelId: channelOf(req) }, `${what} failed`);
    res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
    return;
  }
  res.status(status).json({ success: true, data: result.value ?? null });
}

function mapsToRead(req: Request): MapsToRead {
  const held = req.user?.permissions;
  return { configuration: holdsPermission(held, 'config_map:read'), globalMap: holdsPermission(held, 'global_map:read') };
}

/** The scripts of a saved channel get the maps, and what they make of them is in the answer. */
function recordMapReads(req: Request): void {
  const { configuration, globalMap } = mapsToRead(req);
  const channelId = channelOf(req);
  for (const [action, isRead] of [[AUDIT_ACTION.CONFIG_MAP_READ, configuration], [AUDIT_ACTION.GLOBAL_MAP_READ, globalMap]] as const) {
    if (isRead) recordReadBestEffort(req, { action, channelId, attributes: { replay: true }, dedupe: { key: `${action}|replay|${channelId}`, ids: [] } });
  }
}

/** Also a message that was not run was read, but for one that was not reached. */
function recordReplay(req: Request, res: Response, messages: readonly ReplayedMessage[]): Promise<boolean> {
  const read = messages.filter((m) => m.receivedAt !== null);
  if (read.length > 0) recordMapReads(req);
  const count = (verdict: ReplayedMessage['verdict']): number => messages.filter((m) => m.verdict === verdict).length;
  return recordReadOrRefuse(req, res, {
    action: AUDIT_ACTION.MESSAGES_REPLAYED, channelId: channelOf(req), rows: read.length,
    attributes: {
      messageIds: read.map((m) => m.messageId), same: count('SAME'), differs: count('DIFFERS'), notComparable: count('NOT_COMPARABLE'), notRun: count('NOT_RUN'),
    },
  });
}

export class ChannelTestController {
  static async try(req: Request, res: Response): Promise<void> {
    answer(req, res, await ChannelTestService.try(channelOf(req), req.body as TryTestCaseInput, auditContext(req), untilCallerLeaves(res)), 'Channel test');
  }

  static async runSaved(req: Request, res: Response): Promise<void> {
    const result = await ChannelTestService.runSaved(channelOf(req), req.body as RunTestCasesInput, auditContext(req), untilCallerLeaves(res));
    const { format } = req.query as unknown as RunTestCasesQuery;
    if (result.ok && format === 'junit') {
      // So that `curl --fail-with-body` fails a job, and still gives it the report.
      res.status(result.value.passed ? 200 : 422).type('application/xml').send(junitReport(result.value));
      return;
    }
    answer(req, res, result, 'Run of test cases');
  }

  static async replay(req: Request, res: Response): Promise<void> {
    const result = await ChannelReplayService.replay(channelOf(req), req.body as ReplayInput, mapsToRead(req), untilCallerLeaves(res));
    if (result.ok && !await recordReplay(req, res, result.value.messages)) return;
    answer(req, res, result, 'Replay of messages');
  }

  static async replayOne(req: Request, res: Response): Promise<void> {
    const result = await ChannelReplayService.replayOne(channelOf(req), Number(req.params['msgId']), mapsToRead(req), untilCallerLeaves(res));
    if (result.ok && !await recordReplay(req, res, [result.value.message])) return;
    answer(req, res, result, 'Replay of a message');
  }

  static async list(req: Request, res: Response): Promise<void> {
    answer(req, res, await ChannelTestCaseService.list(channelOf(req)), 'List of test cases');
  }

  static async getById(req: Request, res: Response): Promise<void> {
    answer(req, res, await ChannelTestCaseService.getById(channelOf(req), caseOf(req)), 'Read of a test case');
  }

  static async create(req: Request, res: Response): Promise<void> {
    answer(req, res, await ChannelTestCaseService.create(channelOf(req), req.body as CreateTestCaseInput, auditContext(req)), 'Save of a test case', 201);
  }

  static async replace(req: Request, res: Response): Promise<void> {
    answer(req, res, await ChannelTestCaseService.replace(channelOf(req), caseOf(req), req.body as ReplaceTestCaseInput, auditContext(req)), 'Save of a test case');
  }

  static async delete(req: Request, res: Response): Promise<void> {
    answer(req, res, await ChannelTestCaseService.delete(channelOf(req), caseOf(req), auditContext(req)), 'Delete of a test case');
  }
}
