import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import { tryCatch, type Result } from 'stderr-lib';
import { getBoss } from '../lib/queue.js';
import { SettingsService } from './settings.service.js';
import { DataPrunerService, type PruneAllResult } from './data-pruner.service.js';
import { inTurn } from '../lib/channel-turns.js';
import { emitEvent } from '../lib/event-emitter.js';
import { foundOrThrow, ServiceError } from '../lib/service-error.js';
import logger from '../lib/logger.js';

const JOB_NAME = 'data-pruner-auto';
const DEFAULT_CRON = '0 3 * * *';

export interface PrunerScheduleStatus {
  readonly enabled: boolean;
  readonly cronExpression: string;
  readonly lastRunAt: string | null;
  readonly lastRunResult: PrunerLastRunResult | null;
}

export interface PrunerLastRunResult extends Pick<
  PruneAllResult,
  'channelsPruned' | 'totalDeleted' | 'failedChannelIds' | 'expiredRecordsDeleted' | 'expiredRecordsComplete' | 'expiredRecordsFailed'
> {
  /** The run as a whole: nothing is known of what it did. */
  readonly failed: boolean;
  readonly completedAt: string;
}

const NOTHING_PRUNED = { channelsPruned: 0, totalDeleted: 0, failedChannelIds: [], expiredRecordsDeleted: 0, expiredRecordsComplete: true, expiredRecordsFailed: false };

export interface UpdatePrunerScheduleInput {
  readonly enabled: boolean;
  readonly cronExpression: string;
}

let lastRunResult: PrunerLastRunResult | null = null;
let lastRunAt: string | null = null;
let workerRegistered = false;

async function readEnabled(): Promise<boolean> {
  return foundOrThrow(await SettingsService.getByKey('pruner.enabled'))?.value === 'true';
}

async function readSchedule(): Promise<UpdatePrunerScheduleInput> {
  const enabled = await readEnabled();
  const cron = foundOrThrow(await SettingsService.getByKey('pruner.cron_expression'));
  return { enabled, cronExpression: cron?.value ?? DEFAULT_CRON };
}

/** A job may come from a schedule that should be gone, or have been sent before the pruner was turned off. */
async function runScheduled(): Promise<void> {
  const enabled = await tryCatch(readEnabled);
  if (enabled.ok && !enabled.value) {
    logger.info({ component: 'pruner' }, 'Auto data pruner is off: nothing pruned');
    return;
  }
  if (enabled.ok) logger.info({ component: 'pruner' }, 'Auto data pruner triggered');
  const result = enabled.ok ? await DataPrunerService.pruneAll() : enabled;
  const now = new Date().toISOString();
  lastRunAt = now;

  if (!result.ok) {
    lastRunResult = { ...NOTHING_PRUNED, failed: true, completedAt: now };
    logger.error({ errMsg: result.error.message, stack: result.error.stack }, enabled.ok ? 'Auto data pruner failed' : 'Whether the auto data pruner is on could not be read: nothing pruned');
    return;
  }
  const { channelsPruned, totalDeleted, failedChannelIds, expiredRecordsDeleted, expiredRecordsComplete, expiredRecordsFailed } = result.value;
  lastRunResult = { channelsPruned, totalDeleted, failedChannelIds, expiredRecordsDeleted, expiredRecordsComplete, expiredRecordsFailed, failed: false, completedAt: now };
  if (failedChannelIds.length > 0 || expiredRecordsFailed) {
    logger.error({ result: result.value }, 'Auto data pruner completed, but not everything could be pruned');
  } else {
    logger.info({ result: result.value }, 'Auto data pruner completed');
  }
}

async function startInTurn(boss: PgBoss): Promise<void> {
  // pg-boss v10+ requires explicit queue creation.
  if (!workerRegistered) {
    await boss.createQueue(JOB_NAME);
    await boss.work(JOB_NAME, runScheduled);
    workerRegistered = true;
  }

  // After the worker: when this fails, a schedule an earlier start stored still runs.
  const { enabled, cronExpression } = await readSchedule();

  if (enabled) {
    await boss.schedule(JOB_NAME, cronExpression, {});
    logger.info({ cron: cronExpression }, 'Pruner scheduler started');
  } else {
    // Only an orderly stop removes it, so one of a server that crashed can be left.
    await boss.unschedule(JOB_NAME);
    logger.info({ component: 'pruner' }, 'Pruner scheduler disabled');
  }
}

export class PrunerSchedulerService {
  static async start(): Promise<Result<void>> {
    return tryCatch(async () => {
      const boss = getBoss();
      if (!boss) {
        logger.warn({ component: 'pruner' }, 'pg-boss not available, pruner scheduler not started');
        return;
      }

      await inTurn(JOB_NAME, () => startInTurn(boss));
    });
  }

  static async stop(): Promise<Result<void>> {
    return tryCatch(async () => {
      const boss = getBoss();
      if (!boss) return;

      await boss.unschedule(JOB_NAME);
      logger.info({ component: 'pruner' }, 'Pruner scheduler stopped');
    });
  }

  static async getStatus(): Promise<Result<PrunerScheduleStatus>> {
    return tryCatch(async () => {
      return { ...(await readSchedule()), lastRunAt, lastRunResult };
    });
  }

  static async updateSchedule(
    input: UpdatePrunerScheduleInput,
  ): Promise<Result<PrunerScheduleStatus>> {
    return inTurn(JOB_NAME, () => tryCatch(async () => {
      const { enabled, cronExpression } = input;
      const boss = getBoss();
      // Turning it off needs no queue: each job asks the setting.
      if (enabled && !boss) throw new ServiceError('UNAVAILABLE', 'The job queue is not running, so the pruner cannot be scheduled.');

      const saved = await SettingsService.bulkUpsert([
        {
          key: 'pruner.enabled',
          value: String(enabled),
          type: 'boolean',
          description: 'Enable automatic data pruning',
          category: 'pruner',
        },
        {
          key: 'pruner.cron_expression',
          value: cronExpression,
          type: 'string',
          description: 'Cron expression for data pruner schedule',
          category: 'pruner',
        },
      ], undefined, async (tx) => {
        const inTheSave = { db: fromDrizzle(tx, sql) };
        if (enabled) await boss?.schedule(JOB_NAME, cronExpression, {}, inTheSave);
        else await boss?.unschedule(JOB_NAME, '', inTheSave);
      });
      if (!saved.ok) throw saved.error;
      logger.info({ cron: cronExpression }, enabled ? 'Pruner schedule updated' : 'Pruner schedule disabled');

      emitEvent({
        level: 'INFO', name: 'DATA_PRUNER_SCHEDULE_UPDATED', outcome: 'SUCCESS',
        userId: null, channelId: null, serverId: null, ipAddress: null,
        attributes: { enabled, cronExpression },
      });

      return { enabled, cronExpression, lastRunAt, lastRunResult };
    }));
  }

  /** Tests only. */
  static _reset(): void {
    lastRunResult = null;
    lastRunAt = null;
    workerRegistered = false;
  }
}
