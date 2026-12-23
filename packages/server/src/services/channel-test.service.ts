// The input and the result of a test can hold PHI, so neither is stored or logged; the audit record has counts and outcomes.

import { tryCatch, type Result } from 'stderr-lib';
import { AUDIT_ACTION, type ChannelTestResult, type RunChannelTestInput } from '@galvanigraph/core-models';
import { caseJob, configurationNotGiven } from '../channel-test/case-job.js';
import { runCaseInProcess } from '../channel-test/case-process.js';
import { config } from '../config/index.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { ServiceError, valueOrThrow } from '../lib/service-error.js';
import { inTestTurn } from '../lib/test-turn.js';
import { AuditService } from './audit.service.js';
import { ConfigMapService } from './config-map.service.js';
import { DeploymentRecordService, type DeploymentBundle } from './deployment-record.service.js';

async function bundleFor(channelId: string, version: RunChannelTestInput['version']): Promise<DeploymentBundle> {
  if (version === 'SAVED') return valueOrThrow(await DeploymentRecordService.loadSaved(channelId));
  const recorded = valueOrThrow(await DeploymentRecordService.listRecorded([channelId])).get(channelId);
  if (recorded?.kind === 'deployed') return recorded.bundle;
  const why = recorded !== undefined && 'reason' in recorded ? recorded.reason : 'it is not deployed';
  throw new ServiceError('CONFLICT', `The deployed version of the channel cannot be tested: ${why}`);
}

/** Withholds a result that is not recorded (D-312). */
async function audit(channelId: string, version: RunChannelTestInput['version'], context: AuditContext | undefined, result: ChannelTestResult): Promise<void> {
  const { missing } = result;
  valueOrThrow(await AuditService.recordOrRefuse({
    action: AUDIT_ACTION.CHANNEL_TEST_RUN,
    outcome: result.outcome === 'NOT_RUN' ? 'FAILURE' : 'SUCCESS',
    userId: context?.userId ?? null, channelId, ipAddress: context?.ipAddress ?? null,
    attributes: {
      version, cases: 1, outcome: result.outcome, destinations: result.destinations.length,
      missing: missing.calls.length + missing.answers.length + missing.configuration.length,
    },
  }));
}

export class ChannelTestService {
  /**
   * One message through the whole channel, with nothing sent or stored. A channel that fails, and a test
   * that is stopped, are results, not errors.
   */
  static async run(channelId: string, { version, case: given }: RunChannelTestInput, context: AuditContext | undefined, signal: AbortSignal): Promise<Result<ChannelTestResult>> {
    return tryCatch(async () => {
      const bundle = await bundleFor(channelId, version);
      const entries = valueOrThrow(await ConfigMapService.list());
      const job = await caseJob(bundle, given, config.SCRIPT_HTTP_ALLOWED_HOSTS);
      const ran = await inTestTurn(signal, () => runCaseInProcess(job, signal));
      const result = { ...ran, missing: { ...ran.missing, configuration: configurationNotGiven(bundle, given, entries) } };
      await audit(channelId, version, context, result);
      return result;
    });
  }
}
