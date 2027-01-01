import { errorInfo } from '@galvanigraph/core-util';
import type { PgBoss } from 'pg-boss';
import { tryCatch, type Result } from 'stderr-lib';
import { getBoss } from '../lib/queue.js';
import { NEVER_SAVED_REVISION, SettingsService } from './settings.service.js';
import { DataPrunerService, type PruneAllResult } from './data-pruner.service.js';
import { PRUNER_CRON, PRUNER_ENABLED, PRUNER_JOB, scheduleOf, type PrunerSchedule } from './pruner-schedule.js';
import { inTurn } from '../lib/channel-turns.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { foundOrThrow } from '../lib/service-error.js';
import logger from '../lib/logger.js';

interface ScheduleRevisions {
  readonly enabled: number;
  readonly cronExpression: number;
}

/** What is left out stays as it is stored. A revision is the one the setting was read at (D-697). */
export interface PrunerScheduleChange {
  readonly enabled?: boolean | undefined;
  readonly cronExpression?: string | undefined;
  readonly revisions?: { readonly [K in keyof ScheduleRevisions]?: number | undefined } | undefined;
}

export interface PrunerScheduleStatus extends PrunerSchedule {
  readonly revisions: ScheduleRevisions;
  readonly lastRunAt: string | null;
  readonly lastRunResult: PrunerLastRunResult | null;
}

export interface PrunerLastRunResult extends Pick<PruneAllResult, 'channelsPruned' | 'totalDeleted' | 'failedChannelIds'> {
  /** The run as a whole: nothing is known of what it did. */
  readonly failed: boolean;
  readonly completedAt: string;
}

const NOTHING_PRUNED = { channelsPruned: 0, totalDeleted: 0, failedChannelIds: [] };

let lastRunResult: PrunerLastRunResult | null = null;
let lastRunAt: string | null = null;
let workerRegistered = false;

async function readEnabled(): Promise<boolean> {
  return scheduleOf(foundOrThrow(await SettingsService.getByKey(PRUNER_ENABLED))?.value, null).enabled;
}

async function readSchedule(): Promise<Pick<PrunerScheduleStatus, 'enabled' | 'cronExpression' | 'revisions'>> {
  const enabled = foundOrThrow(await SettingsService.getByKey(PRUNER_ENABLED));
  const cron = foundOrThrow(await SettingsService.getByKey(PRUNER_CRON));
  return {
    ...scheduleOf(enabled?.value, cron?.value),
    revisions: { enabled: enabled?.revision ?? NEVER_SAVED_REVISION, cronExpression: cron?.revision ?? NEVER_SAVED_REVISION },
  };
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
    logger.error(errorInfo(result.error), enabled.ok ? 'Auto data pruner failed' : 'Whether the auto data pruner is on could not be read: nothing pruned');
    return;
  }
  const { channelsPruned, totalDeleted, failedChannelIds } = result.value;
  lastRunResult = { channelsPruned, totalDeleted, failedChannelIds, failed: false, completedAt: now };
  if (failedChannelIds.length > 0) {
    logger.error({ result: result.value }, 'Auto data pruner completed, but not everything could be pruned');
  } else {
    logger.info({ result: result.value }, 'Auto data pruner completed');
  }
}

async function startInTurn(boss: PgBoss): Promise<void> {
  // pg-boss v10+ requires explicit queue creation.
  if (!workerRegistered) {
    await boss.createQueue(PRUNER_JOB);
    await boss.work(PRUNER_JOB, runScheduled);
    workerRegistered = true;
  }

  // After the worker: when this fails, a schedule an earlier start stored still runs.
  const { enabled, cronExpression } = await readSchedule();

  if (enabled) {
    await boss.schedule(PRUNER_JOB, cronExpression, {});
    logger.info({ cron: cronExpression }, 'Pruner scheduler started');
  } else {
    // Only an orderly stop removes it, so one of a server that crashed can be left.
    await boss.unschedule(PRUNER_JOB);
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

      await inTurn(PRUNER_JOB, () => startInTurn(boss));
    });
  }

  static async stop(): Promise<Result<void>> {
    return tryCatch(async () => {
      const boss = getBoss();
      if (!boss) return;

      await boss.unschedule(PRUNER_JOB);
      logger.info({ component: 'pruner' }, 'Pruner scheduler stopped');
    });
  }

  static async getStatus(): Promise<Result<PrunerScheduleStatus>> {
    return tryCatch(async () => {
      return { ...(await readSchedule()), lastRunAt, lastRunResult };
    });
  }

  static async updateSchedule(
    { enabled, cronExpression, revisions }: PrunerScheduleChange,
    context?: AuditContext,
  ): Promise<Result<PrunerScheduleStatus>> {
    return tryCatch(async () => {
      const saved = await SettingsService.bulkUpsert([
        ...(enabled === undefined ? [] : [{
          key: PRUNER_ENABLED,
          value: String(enabled),
          type: 'boolean' as const,
          description: 'Enable automatic data pruning',
          category: 'pruner',
          revision: revisions?.enabled,
        }]),
        ...(cronExpression === undefined ? [] : [{
          key: PRUNER_CRON,
          value: cronExpression,
          type: 'string' as const,
          description: 'Cron expression for data pruner schedule',
          category: 'pruner',
          revision: revisions?.cronExpression,
        }]),
      ], context);
      if (!saved.ok) throw saved.error;
      return { ...(await readSchedule()), lastRunAt, lastRunResult };
    });
  }

  /** Tests only. */
  static _reset(): void {
    lastRunResult = null;
    lastRunAt = null;
    workerRegistered = false;
  }
}
