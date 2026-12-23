// One version of a channel, and a run of one message through it: for test cases and for a replay.

import type { Result } from 'stderr-lib';
import type { ChannelTestCase, ChannelTestResult, TestChannelVersion } from '@galvanigraph/core-models';
import { caseJob, configurationNotGiven } from '../channel-test/case-job.js';
import { runCaseInProcess } from '../channel-test/case-process.js';
import type { ReplayOf } from '../channel-test/run-case.js';
import { config } from '../config/index.js';
import { ServiceError } from '../lib/service-error.js';
import { CASE_LIMIT_MS, CASES_RUN_LIMIT_MS } from '../lib/test-run-limits.js';
import { inTestTurn, TEST_TURN_WAIT_MS } from '../lib/test-turn.js';
import { ConfigMapService, type ConfigMapEntry } from './config-map.service.js';
import { DeploymentRecordService, type DeploymentBundle } from './deployment-record.service.js';

export function valueOf<T>(result: Result<T>): T {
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

export interface Tested {
  readonly bundle: DeploymentBundle;
  readonly entries: readonly ConfigMapEntry[];
}

export async function tested(channelId: string, version: TestChannelVersion): Promise<Tested> {
  return { bundle: await bundleFor(channelId, version), entries: valueOf(await ConfigMapService.list()) };
}

export interface CaseToRun {
  readonly given: ChannelTestCase;
  readonly replayOf?: ReplayOf;
}

export async function runOne({ bundle, entries }: Tested, { given, replayOf }: CaseToRun, signal: AbortSignal, waitMs?: number): Promise<ChannelTestResult> {
  const job = await caseJob(bundle, given, config.SCRIPT_HTTP_ALLOWED_HOSTS);
  const ran = await inTestTurn(signal, () => runCaseInProcess(replayOf === undefined ? job : { ...job, replayOf }, signal), waitMs);
  return { ...ran, missing: { ...ran.missing, configuration: configurationNotGiven(bundle, given, entries) } };
}

/** The time of a run of several messages, waits and starts included. */
export class RunTime {
  readonly #limit = AbortSignal.timeout(CASES_RUN_LIMIT_MS);
  /** A message that starts later could be cut off. */
  readonly #lastStart = performance.now() + CASES_RUN_LIMIT_MS - CASE_LIMIT_MS;

  /** `caller`: aborts when nobody waits for the run. */
  constructor(private readonly caller: AbortSignal) {}

  get msLeft(): number {
    return this.caller.aborted || this.#limit.aborted ? 0 : Math.max(0, Math.floor(this.#lastStart - performance.now()));
  }

  get isOver(): boolean {
    return this.#limit.aborted;
  }

  get signal(): AbortSignal {
    return AbortSignal.any([this.caller, this.#limit]);
  }
}

type Reached = { readonly result: ChannelTestResult } | { readonly notReached: 'NO_TIME' | 'BUSY'; readonly why: string };

/** The messages that are done keep their results when the server is too busy for the next one. */
export async function runUnlessBusy(channel: Tested, one: CaseToRun, time: RunTime): Promise<Reached> {
  const noTime = { notReached: 'NO_TIME', why: 'The run had no time left for it. Run it by its id.' } as const;
  const { msLeft } = time;
  if (msLeft === 0) return noTime;
  try {
    const result = await runOne(channel, one, time.signal, Math.min(msLeft, TEST_TURN_WAIT_MS));
    return time.isOver && result.outcome === 'NOT_RUN' ? noTime : { result };
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'CONFLICT') return { notReached: 'BUSY', why: error.message };
    throw error;
  }
}
