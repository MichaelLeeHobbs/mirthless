import type { Request, Response } from 'express';
import type { Result } from 'stderr-lib';
import type { CreateTestCaseInput, ReplaceTestCaseInput, RunTestCasesInput, RunTestCasesQuery, TryTestCaseInput } from '@galvanigraph/core-models';
import { ChannelTestCaseService } from '../services/channel-test-case.service.js';
import { ChannelTestService } from '../services/channel-test.service.js';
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
