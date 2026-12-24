// All that makes a new message of an old one, or puts one back on a queue, takes one lock for its channel
// first, and checks after it (D-680).

import type { JobItem } from '@galvanigraph/engine';
import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { REPROCESS_ITEM_STATE, REPROCESS_JOB_STATE } from '@galvanigraph/core-models';
import type { DbTransaction } from '../lib/db.js';
import { ServiceError } from '../lib/service-error.js';
import { reprocessItems, reprocessJobs } from '../db/schema/index.js';

/** Before any other lock of the transaction. */
export async function lockReprocessing(tx: Pick<DbTransaction, 'execute'>, channelId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`reprocess:${channelId}`}, 0))`);
}

export interface Reprocess {
  readonly channelId: string;
  /** The message as it was first received. */
  readonly originalMessageId: number;
  /** For a resend: its destination. */
  readonly metaDataId?: number | undefined;
  /** What asks for it, when that is a job. */
  readonly jobItem?: JobItem | undefined;
}

export function isItem({ jobId, position }: JobItem): SQL | undefined {
  return and(eq(reprocessItems.jobId, jobId), eq(reprocessItems.position, position));
}

/** Throws unless the message may be reprocessed now. Takes the lock, so it comes before what it allows, in one transaction with it. */
export async function claimReprocess(tx: DbTransaction, { channelId, originalMessageId, metaDataId, jobItem }: Reprocess): Promise<void> {
  await lockReprocessing(tx, channelId);
  const waiting = tx.select({ jobId: reprocessItems.jobId }).from(reprocessItems)
    .innerJoin(reprocessJobs, eq(reprocessJobs.id, reprocessItems.jobId));
  const isWaiting = and(eq(reprocessJobs.channelId, channelId), eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING), eq(reprocessItems.state, REPROCESS_ITEM_STATE.WAITING));
  if (jobItem) {
    const [mine] = await waiting.where(and(isWaiting, isItem(jobItem))).limit(1);
    if (!mine) throw new ServiceError('CONFLICT', 'The reprocess job has ended, or is done with this message.');
    return;
  }
  const [inJob] = await waiting.where(and(
    isWaiting,
    eq(reprocessItems.originalId, originalMessageId),
    metaDataId === undefined ? undefined : or(isNull(reprocessItems.metaDataId), eq(reprocessItems.metaDataId, metaDataId)),
  )).limit(1);
  if (inJob) throw new ServiceError('CONFLICT', 'The reprocess job that runs on this channel still has this message, or a copy of it, to do. Wait until it is done, or cancel the job.');
}

/** In the transaction of `claimReprocess`. */
export async function markReprocessed(tx: DbTransaction, jobItem: JobItem, newMessageId: number | null): Promise<void> {
  await tx.update(reprocessItems).set({ state: REPROCESS_ITEM_STATE.DONE, newMessageId }).where(isItem(jobItem));
  await tx.update(reprocessJobs).set({ progressedAt: sql`now()` }).where(eq(reprocessJobs.id, jobItem.jobId));
}
