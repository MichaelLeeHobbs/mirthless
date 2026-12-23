// The input and the result of a test can hold PHI, so neither is stored or logged; the audit record has counts and outcomes.

import { tryCatch, type Result } from 'stderr-lib';
import {
  AUDIT_ACTION,
  type RunTestCasesInput, type TestCaseRun, type TestCasesRun, type TestVerdict,
  type TriedTestCase, type TryTestCaseInput,
} from '@galvanigraph/core-models';
import { missingCount, testDifferences, testVerdict } from '@galvanigraph/core-util';
import { notRun } from '../channel-test/run-case.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { ServiceError, valueOrThrow } from '../lib/service-error.js';
import { AuditService } from './audit.service.js';
import { ChannelTestCaseService } from './channel-test-case.service.js';
import { runOne, RunTime, runUnlessBusy, tested } from './channel-test-run.js';

/** Enough to say what happened. */
const SHOWN_ERROR = 1_000;

/** Withholds a result that is not recorded (D-312). */
async function audit(channelId: string, context: AuditContext | undefined, failed: boolean, attributes: Readonly<Record<string, unknown>>): Promise<void> {
  valueOrThrow(await AuditService.recordOrRefuse({
    action: AUDIT_ACTION.CHANNEL_TEST_RUN, outcome: failed ? 'FAILURE' : 'SUCCESS',
    userId: context?.userId ?? null, channelId, ipAddress: context?.ipAddress ?? null, attributes: { ...attributes },
  }));
}

function countOf(runs: readonly TestCaseRun[], verdict: TestVerdict): number {
  return runs.filter((run) => run.verdict === verdict).length;
}

export class ChannelTestService {
  /**
   * One message through the whole channel, with nothing sent or stored. A channel that fails, and a test
   * that is stopped, are results, not errors.
   */
  static async try(channelId: string, { version, case: given, expected }: TryTestCaseInput, context: AuditContext | undefined, signal: AbortSignal): Promise<Result<TriedTestCase>> {
    return tryCatch(async () => {
      const result = await runOne(await tested(channelId, version), { given }, signal);
      const { outcome, destinations, missing } = result;
      await audit(channelId, context, outcome === 'NOT_RUN', {
        version, cases: 1, outcome, destinations: destinations.length,
        missing: missingCount(missing),
      });
      const found = expected === undefined ? [] : testDifferences(expected, result);
      return { verdict: expected === undefined ? null : testVerdict(found, result), differences: found, result };
    });
  }

  /** Saved cases, one after the other. Each waits its turn, so another person's test runs between two of them. */
  static async runSaved(channelId: string, { version, ids }: RunTestCasesInput, context: AuditContext | undefined, signal: AbortSignal): Promise<Result<TestCasesRun>> {
    return tryCatch(async () => {
      const stored = valueOrThrow(await ChannelTestCaseService.listWhole(channelId));
      const gone = ids?.find((id) => !stored.some((one) => one.id === id));
      if (gone !== undefined) throw new ServiceError('NOT_FOUND', `Test case ${gone} not found`);
      const channel = await tested(channelId, version);
      const time = new RunTime(signal);

      const cases: TestCaseRun[] = [];
      for (const { id, name, revision, case: given, expected } of stored.filter((one) => ids === undefined || ids.includes(one.id))) {
        const ran = await runUnlessBusy(channel, { given }, time);
        const result = 'result' in ran ? ran.result : notRun(ran.why);
        const found = testDifferences(expected, result);
        cases.push({
          id, name, revision, verdict: testVerdict(found, result), error: result.error?.slice(0, SHOWN_ERROR) ?? null, missing: missingCount(result.missing), durationMs: result.durationMs,
          differences: result.outcome === 'NOT_RUN' ? [] : found.map(({ metaDataId, what }) => ({ metaDataId, what })),
        });
      }
      const counts = { passed: countOf(cases, 'PASSED'), failed: countOf(cases, 'FAILED'), incomplete: countOf(cases, 'INCOMPLETE'), notRun: countOf(cases, 'NOT_RUN') };
      await audit(channelId, context, counts.notRun > 0, { version, cases: cases.length, ...counts });
      return { channelName: channel.bundle.channel.name, passed: cases.length > 0 && counts.passed === cases.length, cases };
    });
  }
}
