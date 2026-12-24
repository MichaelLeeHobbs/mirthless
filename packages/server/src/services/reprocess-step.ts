// One step of a channel's reprocess job (D-680): at most one message.

import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { REPROCESS_END, REPROCESS_ITEM_STATE, REPROCESS_JOB_STATE, type Permission, type ReprocessEnd } from '@galvanigraph/core-models';
import type { JobItem } from '@galvanigraph/engine';
import type { DeployedChannel } from '../engine.js';
import { holdsOnChannel } from '../lib/channel-scope.js';
import { errorResponse } from '../lib/controller-helpers.js';
import { db } from '../lib/db.js';
import { loadUserStanding } from '../lib/principal.js';
import type { ReprocessRun } from '../lib/reprocess-queue.js';
import { isServiceError } from '../lib/service-error.js';
import { whyNotTaking } from '../lib/taking-messages.js';
import { reprocessItems, reprocessJobs } from '../db/schema/index.js';
import { MessageReprocessService } from './message-reprocess.service.js';
import { isItem } from './reprocess-claims.js';
import { deploymentDigest, endJob, NO_PROGRESS, type ReprocessJob } from './reprocess-job.service.js';

const NEEDED = ['messages:reprocess', 'messages:read'] as const satisfies readonly Permission[];
/** Between two looks at a message that the channel is not through with, or at a channel that takes none. */
const LOOK_AGAIN_MS = 250;
const MINUTE_MS = 60_000;
const MOST_TRIES = 5;

type Item = typeof reprocessItems.$inferSelect;
type RunOfJob = ReprocessRun & { readonly job: NonNullable<ReprocessRun['job']> };

async function runningJob(channelId: string): Promise<{ readonly job: ReprocessJob; readonly idle: boolean } | undefined> {
  const [row] = await db.select({ job: reprocessJobs, idle: sql<boolean>`${reprocessJobs.progressedAt} < now() - ${NO_PROGRESS}` }).from(reprocessJobs)
    .where(and(eq(reprocessJobs.channelId, channelId), eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING)));
  return row;
}

async function mayGoOn({ startedBy, channelId }: ReprocessJob): Promise<boolean> {
  const standing = await loadUserStanding(startedBy);
  if (!standing?.enabled) return false;
  for (const permission of NEEDED) if (!(await holdsOnChannel(standing.grants, permission, channelId))) return false;
  return true;
}

async function whyEnd({ job, idle }: { readonly job: ReprocessJob; readonly idle: boolean }, deployed: DeployedChannel): Promise<ReprocessEnd | null> {
  if (await deploymentDigest(db, deployed) !== job.deployment) return REPROCESS_END.DEPLOYED_ANEW;
  if (idle) return REPROCESS_END.NO_PROGRESS;
  return await mayGoOn(job) ? null : REPROCESS_END.NOT_ALLOWED;
}

/** The item done last whose new message the channel is not through with. One that waits on a destination's queue is through: the queue keeps the order. */
async function notThrough(job: ReprocessJob): Promise<{ readonly position: number; readonly messageId: number } | null> {
  const [last] = await db.select({ position: reprocessItems.position, messageId: reprocessItems.newMessageId }).from(reprocessItems)
    .where(and(eq(reprocessItems.jobId, job.id), eq(reprocessItems.state, REPROCESS_ITEM_STATE.DONE))).orderBy(desc(reprocessItems.position)).limit(1);
  if (last === undefined || last.messageId === null) return null;
  const { rows } = await db.execute(sql`
    SELECT 1 FROM messages m WHERE m.channel_id = ${job.channelId} AND m.id = ${last.messageId} AND m.processed IS FALSE AND EXISTS (
      SELECT 1 FROM connector_messages c WHERE c.channel_id = ${job.channelId} AND c.message_id = m.id
        AND (c.status = 'RECEIVED' OR (c.meta_data_id = 0 AND c.status = 'TRANSFORMED')))`);
  return rows.length === 0 ? null : { position: last.position, messageId: last.messageId };
}

async function failItem(item: Item, reason: string): Promise<void> {
  await db.transaction(async (tx) => {
    const failed = await tx.update(reprocessItems).set({ state: REPROCESS_ITEM_STATE.FAILED, reason })
      .where(and(isItem(item), eq(reprocessItems.state, REPROCESS_ITEM_STATE.WAITING))).returning({ position: reprocessItems.position });
    if (failed.length > 0) await tx.update(reprocessJobs).set({ progressedAt: sql`now()` }).where(eq(reprocessJobs.id, item.jobId));
  });
}

/** After an error: whether the item is still to do. Its new message can be stored although the answer to that was lost. */
async function isStillToDo({ jobId, position }: JobItem): Promise<boolean> {
  const [row] = await db.select({ position: reprocessItems.position }).from(reprocessItems).innerJoin(reprocessJobs, eq(reprocessJobs.id, reprocessItems.jobId))
    .where(and(isItem({ jobId, position }), eq(reprocessItems.state, REPROCESS_ITEM_STATE.WAITING), eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING)));
  return row !== undefined;
}

async function runItem({ channelId, runtime }: DeployedChannel, job: ReprocessJob, item: Item, { stop, job: here }: RunOfJob): Promise<void> {
  const by = { userId: job.startedBy, ipAddress: null, jobItem: { jobId: job.id, position: item.position }, onStored: () => { here.ranHere = item.position; } };
  const result = item.metaDataId === null
    ? await MessageReprocessService.reprocessMessage(channelId, item.messageId, by)
    : await MessageReprocessService.resendDestination(channelId, item.messageId, item.metaDataId, by);
  // One that a stop or a pause refused is still to do.
  if (result.ok || stop.aborted || whyNotTaking(runtime) !== null || !(await isStillToDo(by.jobItem))) {
    here.tries = 0;
    return;
  }
  here.tries += 1;
  const forGood = isServiceError(result.error) && result.error.code !== 'INTERNAL';
  if (!forGood && here.tries < MOST_TRIES) throw result.error;
  here.tries = 0;
  await failItem(item, errorResponse(result.error).message);
}

/** How long to wait before the next step, or that the channel has no job. */
export async function reprocessStep(deployed: DeployedChannel, run: ReprocessRun): Promise<number | 'NO_JOB'> {
  const found = await runningJob(deployed.channelId);
  if (!found) return 'NO_JOB';
  const { job } = found;
  if (run.job?.id !== job.id) run.job = { id: job.id, ranHere: null, notBefore: 0, tries: 0 };
  const here = run.job;
  // Before the pace: a job that is to end should not wait for that.
  const reason = await whyEnd(found, deployed);
  if (reason !== null) {
    await endJob({ job, state: REPROCESS_JOB_STATE.ENDED, reason });
    return 0;
  }
  if (whyNotTaking(deployed.runtime) !== null) return LOOK_AGAIN_MS;
  const open = await notThrough(job);
  // One that ran here ended without its end being stored: it is left to recovery, as any message is, since running it again could send it twice.
  if (open !== null && open.position !== here.ranHere) {
    if (!(await deployed.finishMessage(open.messageId, run.stop))) return LOOK_AGAIN_MS;
    here.ranHere = open.position;
    return 0;
  }

  const [item] = await db.select().from(reprocessItems)
    .where(and(eq(reprocessItems.jobId, job.id), eq(reprocessItems.state, REPROCESS_ITEM_STATE.WAITING))).orderBy(asc(reprocessItems.position)).limit(1);
  if (!item) {
    await endJob({ job, state: REPROCESS_JOB_STATE.DONE });
    return 0;
  }
  const early = here.notBefore - Date.now();
  if (early > 0) return early;
  here.notBefore = Date.now() + MINUTE_MS / job.ratePerMinute;
  await runItem(deployed, job, item, { stop: run.stop, job: here });
  return 0;
}
