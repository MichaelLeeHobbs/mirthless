import { inArray, sql } from 'drizzle-orm';
import { fromDrizzle } from 'pg-boss';
import { db, type DbTransaction } from '../lib/db.js';
import { getBoss, scheduleProblem } from '../lib/queue.js';
import { inTurn } from '../lib/channel-turns.js';
import { ServiceError } from '../lib/service-error.js';
import { systemSettings } from '../db/schema/index.js';

export const PRUNER_JOB = 'data-pruner-auto';
export const PRUNER_ENABLED = 'pruner.enabled';
export const PRUNER_CRON = 'pruner.cron_expression';
const PRUNER_SETTINGS: readonly string[] = [PRUNER_ENABLED, PRUNER_CRON];

export interface PrunerSchedule {
  readonly enabled: boolean;
  readonly cronExpression: string;
}

export function scheduleOf(enabled: string | null | undefined, cron: string | null | undefined): PrunerSchedule {
  return { enabled: enabled === 'true', cronExpression: cron ?? '0 3 * * *' };
}

async function storedSchedule(tx: DbTransaction): Promise<PrunerSchedule> {
  const rows = await tx.select({ key: systemSettings.key, value: systemSettings.value }).from(systemSettings).where(inArray(systemSettings.key, [...PRUNER_SETTINGS]));
  const valueOf = (key: string): string | null | undefined => rows.find((r) => r.key === key)?.value;
  return scheduleOf(valueOf(PRUNER_ENABLED), valueOf(PRUNER_CRON));
}

/** One stored before this was checked does not stand in the way of turning the pruner off. */
function refuseUnusableTime(before: PrunerSchedule, { enabled, cronExpression }: PrunerSchedule): void {
  if (!enabled && cronExpression === before.cronExpression) return;
  const problem = scheduleProblem(cronExpression);
  if (problem !== null) throw new ServiceError('INVALID_INPUT', `cronExpression (the setting ${PRUNER_CRON}) is "${cronExpression}", which is no time the job queue can use: ${problem}`);
}

async function putInForce(tx: DbTransaction, { enabled, cronExpression }: PrunerSchedule): Promise<void> {
  const boss = getBoss();
  // Turning it off needs no queue: each job asks the setting.
  if (enabled && !boss) throw new ServiceError('UNAVAILABLE', 'The job queue is not running, so the pruner cannot be scheduled.');
  const inTheSave = { db: fromDrizzle(tx, sql) };
  if (enabled) await boss?.schedule(PRUNER_JOB, cronExpression, {}, inTheSave);
  else await boss?.unschedule(PRUNER_JOB, '', inTheSave);
}

/**
 * Runs a change of the settings `keys` in a transaction. When one of them is the pruner's, the job
 * queue's schedule changes in it too: both or neither (D-449, D-456). `schedule` is then what is in force.
 */
export async function changeSettings<T>(keys: readonly string[], change: (tx: DbTransaction) => Promise<T>): Promise<{ readonly value: T; readonly schedule: PrunerSchedule | null }> {
  if (!keys.some((key) => PRUNER_SETTINGS.includes(key))) return { value: await db.transaction(change), schedule: null };
  return inTurn(PRUNER_JOB, () => db.transaction(async (tx) => {
    const before = await storedSchedule(tx);
    const value = await change(tx);
    const schedule = await storedSchedule(tx);
    refuseUnusableTime(before, schedule);
    await putInForce(tx, schedule);
    return { value, schedule };
  }));
}
