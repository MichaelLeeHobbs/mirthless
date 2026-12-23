// The input and the result of a test can hold PHI, so neither is stored or logged; the audit record has counts and outcomes.

import { tryCatch, type Result } from 'stderr-lib';
import {
  AUDIT_ACTION,
  type ChannelTestCase, type ChannelTestResult, type RunTestCasesInput, type TestCaseRun, type TestCasesRun, type TestChannelVersion, type TestVerdict,
  type TriedTestCase, type TryTestCaseInput,
} from '@galvanigraph/core-models';
import { missingCount, testDifferences, testVerdict } from '@galvanigraph/core-util';
import { caseJob, configurationNotGiven } from '../channel-test/case-job.js';
import { runCaseInProcess } from '../channel-test/case-process.js';
import { notRun } from '../channel-test/run-case.js';
import { config } from '../config/index.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { ServiceError } from '../lib/service-error.js';
import { CASE_LIMIT_MS, CASES_RUN_LIMIT_MS } from '../lib/test-run-limits.js';
import { inTestTurn, TEST_TURN_WAIT_MS } from '../lib/test-turn.js';
import { AuditService } from './audit.service.js';
import { ChannelTestCaseService } from './channel-test-case.service.js';
import { ConfigMapService, type ConfigMapEntry } from './config-map.service.js';
import { DeploymentRecordService, type DeploymentBundle } from './deployment-record.service.js';

/** A case that starts later could be cut off. */
const LAST_START_MS = CASES_RUN_LIMIT_MS - CASE_LIMIT_MS;
const NO_TIME = 'The run had no time left for it. Run it by its id.';
/** Enough to say what happened. */
const SHOWN_ERROR = 1_000;

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

async function bundleFor(channelId: string, version: TestChannelVersion): Promise<DeploymentBundle> {
  if (version === 'SAVED') return valueOf(await DeploymentRecordService.loadSaved(channelId));
  const recorded = valueOf(await DeploymentRecordService.listRecorded([channelId])).get(channelId);
  if (recorded?.kind === 'deployed') return recorded.bundle;
  const why = recorded !== undefined && 'reason' in recorded ? recorded.reason : 'it is not deployed';
  throw new ServiceError('CONFLICT', `The deployed version of the channel cannot be tested: ${why}`);
}

/** Withholds a result that is not recorded (D-312). */
async function audit(channelId: string, context: AuditContext | undefined, failed: boolean, attributes: Readonly<Record<string, unknown>>): Promise<void> {
  valueOf(await AuditService.recordOrRefuse({
    action: AUDIT_ACTION.CHANNEL_TEST_RUN, outcome: failed ? 'FAILURE' : 'SUCCESS',
    userId: context?.userId ?? null, channelId, ipAddress: context?.ipAddress ?? null, attributes: { ...attributes },
  }));
}

interface Tested {
  readonly bundle: DeploymentBundle;
  readonly entries: readonly ConfigMapEntry[];
}

async function tested(channelId: string, version: TestChannelVersion): Promise<Tested> {
  return { bundle: await bundleFor(channelId, version), entries: valueOf(await ConfigMapService.list()) };
}

async function runOne({ bundle, entries }: Tested, given: ChannelTestCase, signal: AbortSignal, waitMs?: number): Promise<ChannelTestResult> {
  const job = await caseJob(bundle, given, config.SCRIPT_HTTP_ALLOWED_HOSTS);
  const ran = await inTestTurn(signal, () => runCaseInProcess(job, signal), waitMs);
  return { ...ran, missing: { ...ran.missing, configuration: configurationNotGiven(bundle, given, entries) } };
}

interface TimeForCase {
  /** That nobody waits for the run. */
  readonly signal: AbortSignal;
  /** The end of the whole run. */
  readonly limit: AbortSignal;
  readonly msLeft: number;
}

/** The cases that are done keep their results when the server is too busy for the next one. */
async function runUnlessBusy(channel: Tested, given: ChannelTestCase, { signal, limit, msLeft }: TimeForCase): Promise<ChannelTestResult> {
  if (msLeft <= 0 || signal.aborted || limit.aborted) return notRun(NO_TIME, 0);
  try {
    const result = await runOne(channel, given, AbortSignal.any([signal, limit]), Math.min(msLeft, TEST_TURN_WAIT_MS));
    return limit.aborted && result.outcome === 'NOT_RUN' ? notRun(NO_TIME, result.durationMs) : result;
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'CONFLICT') return notRun(error.message, 0);
    throw error;
  }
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
      const result = await runOne(await tested(channelId, version), given, signal);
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
      const stored = valueOf(await ChannelTestCaseService.listWhole(channelId));
      const gone = ids?.find((id) => !stored.some((one) => one.id === id));
      if (gone !== undefined) throw new ServiceError('NOT_FOUND', `Test case ${gone} not found`);
      const channel = await tested(channelId, version);
      const limit = AbortSignal.timeout(CASES_RUN_LIMIT_MS);
      const lastStart = performance.now() + LAST_START_MS;

      const cases: TestCaseRun[] = [];
      for (const { id, name, revision, case: given, expected } of stored.filter((one) => ids === undefined || ids.includes(one.id))) {
        const result = await runUnlessBusy(channel, given, { signal, limit, msLeft: Math.floor(lastStart - performance.now()) });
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
