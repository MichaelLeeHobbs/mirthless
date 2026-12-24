// Reprocess jobs: what a job would do, its start, its cancel and its record (D-680). `reprocess-step.ts` does the work.

import { createHash } from 'node:crypto';
import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import {
  AUDIT_ACTION, EVENT_NAME, REPROCESS_END, REPROCESS_ITEM_STATE, REPROCESS_ITEMS_PAGE, REPROCESS_JOB_STATE,
  type ReprocessEnd, type ReprocessItemPage, type ReprocessItemsQuery, type ReprocessJobState, type ReprocessJobView, type ReprocessPreview,
  type ReprocessPreviewInput, type ReprocessStartInput,
} from '@galvanigraph/core-models';
import { getEngine, type DeployedChannel } from '../engine.js';
import { stableJson } from '../lib/channel-files/stable-json.js';
import { db, type DbTransaction } from '../lib/db.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { ServiceError } from '../lib/service-error.js';
import { whyNotTaking } from '../lib/taking-messages.js';
import { channelDeployments, reprocessItems, reprocessJobs, users } from '../db/schema/index.js';
import { AuditService } from './audit.service.js';
import { EventService } from './event.service.js';
import { MessageService } from './message.service.js';
import { lockReprocessing } from './reprocess-claims.js';
import { deliveredTo, idList, selectForReprocess, type SelectionQuery } from './reprocess-selection.js';

/** Nobody expects old orders to go out when a channel is started a week later. */
export const NO_PROGRESS = sql`interval '24 hours'`;
const KEPT = sql`interval '30 days'`;

export type ReprocessJob = typeof reprocessJobs.$inferSelect;

/**
 * Tells what a channel runs with. Not its revision: a redeploy with another code template keeps that, and a
 * configuration value can point a destination at another host. A restart keeps `deployed_at`.
 */
export async function deploymentDigest(reader: Pick<typeof db, 'select'>, { channelId, configMap }: Pick<DeployedChannel, 'channelId' | 'configMap'>): Promise<string> {
  const [row] = await reader.select({ deployedAt: channelDeployments.deployedAt }).from(channelDeployments).where(eq(channelDeployments.channelId, channelId));
  return createHash('sha256').update(stableJson({ deployedAt: row?.deployedAt.toISOString() ?? null, configMap })).digest('hex');
}

function runningChannel(channelId: string): DeployedChannel {
  const deployed = getEngine().getRuntime(channelId);
  const why = deployed ? whyNotTaking(deployed.runtime) : 'not deployed';
  if (!deployed || why !== null) throw new ServiceError('CONFLICT', `Channel is ${why ?? 'not deployed'}; deploy and start it to reprocess messages.`);
  return deployed;
}

/** Throws for one that a resend cannot go to. */
function chosenDestinations({ config }: DeployedChannel, { destinations }: ReprocessPreviewInput): DeployedChannel['config']['destinations'] {
  if (destinations === undefined) return config.destinations.filter((d) => d.enabled);
  return [...new Set(destinations)].map((id) => {
    const found = config.destinations.find((d) => d.metaDataId === id);
    if (!found) throw new ServiceError('INVALID_INPUT', `The deployed channel has no destination ${String(id)}.`);
    if (!found.enabled) throw new ServiceError('CONFLICT', `Destination "${found.name}" is switched off.`);
    if (found.queueMode === 'NEVER') throw new ServiceError('CONFLICT', `Destination "${found.name}" does not queue, and only a queue can send a message to one destination alone. Reprocess the whole messages instead.`);
    return found;
  });
}

function queryFor(deployed: DeployedChannel, input: ReprocessPreviewInput, throughId: number): SelectionQuery {
  return {
    channelId: deployed.channelId, input, throughId,
    queuing: deployed.config.destinations.filter((d) => d.enabled && d.queueMode !== 'NEVER').map((d) => d.metaDataId),
  };
}

function span(times: readonly string[]): Pick<ReprocessPreview, 'receivedFrom' | 'receivedTo'> {
  const sorted = [...times].sort();
  return { receivedFrom: sorted[0] ?? null, receivedTo: sorted.at(-1) ?? null };
}

/** What a job was asked for, without a text or a value somebody searched for: those can be a patient's (D-312). */
function askedFor({ filter, messageIds, destinations, again }: ReprocessPreviewInput): Record<string, unknown> {
  const { contentSearch, metaDataValue, ...rest } = filter ?? {};
  return {
    ...(filter === undefined ? { messageIds } : { filter: { ...rest, ...(contentSearch ? { contentSearch: true } : {}), ...(metaDataValue === undefined ? {} : { metaDataValue: true }) } }),
    destinations: destinations ?? null, again,
  };
}

interface Ending {
  readonly job: Pick<ReprocessJob, 'id' | 'channelId'>;
  readonly state: Exclude<ReprocessJobState, 'RUNNING'>;
  readonly reason?: ReprocessEnd | undefined;
  /** Who, when a person ended it. */
  readonly by?: AuditContext | undefined;
}

/** False when the job had ended before. After it has returned, the job makes no further message. */
export async function endJob({ job, state, reason, by }: Ending): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockReprocessing(tx, job.channelId);
    const ended = await tx.update(reprocessJobs).set({ state, endReason: reason ?? null, endedAt: sql`now()` })
      .where(and(eq(reprocessJobs.id, job.id), eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING)))
      .returning({ startedBy: reprocessJobs.startedBy });
    if (!ended[0]) return false;
    // An event refers to the user, who may be deleted: that is one reason why a job ends.
    const [starter] = await tx.select({ id: users.id }).from(users).where(eq(users.id, ended[0].startedBy)).for('key share');
    const counts = await tx.select({ state: reprocessItems.state, items: count() }).from(reprocessItems).where(eq(reprocessItems.jobId, job.id)).groupBy(reprocessItems.state);
    const of = (wanted: string): number => counts.find((c) => c.state === wanted)?.items ?? 0;
    await EventService.createInTx(tx, {
      level: state === REPROCESS_JOB_STATE.ENDED || of(REPROCESS_ITEM_STATE.FAILED) > 0 ? 'WARN' : 'INFO', name: EVENT_NAME.REPROCESS_JOB_ENDED, outcome: 'SUCCESS',
      userId: by?.userId ?? starter?.id ?? null, channelId: job.channelId, serverId: null, ipAddress: by?.ipAddress ?? null,
      attributes: { jobId: job.id, state, reason: reason ?? null, done: of('DONE'), failed: of('FAILED'), left: of('WAITING') },
    });
    return true;
  });
}

/** Read apart from the rows, by the new message or, for a resend, by the row that was queued again. */
async function progressOf(job: ReprocessJob): Promise<Pick<ReprocessJobView, 'total' | 'done' | 'failed' | 'ended'>> {
  const { rows } = await db.execute<{ total: number; done: number; failed: number; error: number; open: number }>(sql`
    SELECT count(*)::int AS total,
      (count(*) FILTER (WHERE i.state = 'DONE'))::int AS done, (count(*) FILTER (WHERE i.state = 'FAILED'))::int AS failed,
      (count(*) FILTER (WHERE o.error))::int AS error, (count(*) FILTER (WHERE o.open AND NOT o.error))::int AS open
    FROM reprocess_items i LEFT JOIN LATERAL (
      SELECT bool_or(c.status = 'ERROR') AS error, bool_or(c.status IN ('RECEIVED', 'TRANSFORMED', 'QUEUED', 'PENDING')) AS open
      FROM connector_messages c
      WHERE c.channel_id = ${job.channelId} AND c.message_id = coalesce(i.new_message_id, i.message_id) AND (i.meta_data_id IS NULL OR c.meta_data_id = i.meta_data_id)
    ) o ON i.state = 'DONE'
    WHERE i.job_id = ${job.id}`);
  const { total, done, failed, error, open } = rows[0]!;
  return { total, done, failed, ended: { error, underWay: open } };
}

function waitsFor(job: ReprocessJob): string | null {
  if (job.state !== REPROCESS_JOB_STATE.RUNNING) return null;
  const deployed = getEngine().getRuntime(job.channelId);
  return deployed ? whyNotTaking(deployed.runtime) : 'UNDEPLOYED';
}

async function findJob(channelId: string, jobId: string): Promise<ReprocessJob> {
  const [job] = await db.select().from(reprocessJobs).where(and(eq(reprocessJobs.id, jobId), eq(reprocessJobs.channelId, channelId)));
  if (!job) throw new ServiceError('NOT_FOUND', 'Reprocess job not found');
  return job;
}

/** The list as it is now, unless the person confirmed another one or another deployment. */
async function confirmedItems(tx: DbTransaction, deployed: DeployedChannel, input: ReprocessStartInput): Promise<Awaited<ReturnType<typeof selectForReprocess>>['items']> {
  if (await deploymentDigest(tx, deployed) !== input.confirmed.deployment) {
    throw new ServiceError('CONFLICT', 'The channel was deployed anew since you looked. Look again at what the job would do.');
  }
  const { items, digest } = await selectForReprocess(tx, queryFor(deployed, input, input.confirmed.throughId));
  if (digest !== input.confirmed.list) throw new ServiceError('CONFLICT', 'The messages to reprocess are not the same any more as when you looked. Look again at what the job would do.');
  if (items.length === 0) throw new ServiceError('INVALID_INPUT', 'No message is left to reprocess.');
  return items;
}

export class ReprocessJobService {
  static async preview(channelId: string, input: ReprocessPreviewInput): Promise<Result<ReprocessPreview>> {
    return tryCatch(async () => {
      const deployed = runningChannel(channelId);
      const destinations = chosenDestinations(deployed, input);
      const [latest, deployment] = await Promise.all([MessageService.getLatestMessageId(channelId), deploymentDigest(db, deployed)]);
      if (!latest.ok) throw latest.error;
      const throughId = latest.value;
      const { items, leftOut, digest } = await selectForReprocess(db, queryFor(deployed, input, throughId));
      const delivered = await deliveredTo(db, channelId, items);
      return {
        items: items.length, messages: new Set(items.map((i) => i.messageId)).size, ...span(items.map((i) => i.receivedAt)),
        destinations: destinations.map(({ metaDataId, name }) => ({ metaDataId, name, delivered: delivered.get(metaDataId) ?? 0 })),
        leftOut, confirmed: { throughId, list: digest, deployment },
      };
    });
  }

  static async start(channelId: string, input: ReprocessStartInput, context: AuditContext): Promise<Result<{ readonly id: string; readonly items: number }>> {
    return tryCatch(async () => {
      const startedBy = context.userId;
      if (!startedBy) throw new ServiceError('UNAUTHORIZED', 'Sign in to reprocess messages');
      const deployed = runningChannel(channelId);
      chosenDestinations(deployed, input);
      const job = await db.transaction(async (tx) => {
        await lockReprocessing(tx, channelId);
        if (await tx.$count(reprocessJobs, and(eq(reprocessJobs.channelId, channelId), eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING))) > 0) {
          throw new ServiceError('CONFLICT', 'A reprocess job runs on this channel already. Wait until it has ended, or cancel it.');
        }
        const items = await confirmedItems(tx, deployed, input);
        const [row] = await tx.insert(reprocessJobs).values({
          channelId, startedBy, destinations: input.destinations === undefined ? null : [...new Set(input.destinations)],
          ratePerMinute: input.ratePerMinute, deployment: input.confirmed.deployment,
        }).returning({ id: reprocessJobs.id });
        const { id } = row!;
        await tx.execute(sql`
          INSERT INTO reprocess_items (job_id, position, message_id, original_id, meta_data_id)
          SELECT ${id}, t.position, t.message_id, t.original_id, t.meta_data_id
          FROM unnest(${idList(items.map((i) => i.messageId))}, ${idList(items.map((i) => i.originalId))}, ${idList(items.map((i) => i.metaDataId))})
            WITH ORDINALITY AS t(message_id, original_id, meta_data_id, position)`);
        const { ratePerMinute, filter } = input;
        const record = { jobId: id, ...askedFor(input), items: items.length, ratePerMinute };
        await AuditService.recordInTx(tx, {
          action: AUDIT_ACTION.MESSAGES_REPROCESS_STARTED, outcome: 'SUCCESS', userId: startedBy, channelId, ipAddress: context.ipAddress ?? null,
          attributes: filter === undefined ? record : { ...record, filter },
        });
        await EventService.createInTx(tx, {
          level: 'INFO', name: EVENT_NAME.REPROCESS_JOB_STARTED, outcome: 'SUCCESS', userId: startedBy, channelId, serverId: null, ipAddress: context.ipAddress ?? null, attributes: record,
        });
        return { id, items: items.length };
      });
      deployed.reprocessQueue.wake();
      return job;
    });
  }

  /** The newest job of the channel, or null. */
  static async latest(channelId: string): Promise<Result<ReprocessJobView | null>> {
    return tryCatch(async () => {
      const [row] = await db.select({ job: reprocessJobs, startedBy: users.username }).from(reprocessJobs).leftJoin(users, eq(users.id, reprocessJobs.startedBy))
        .where(eq(reprocessJobs.channelId, channelId)).orderBy(desc(reprocessJobs.startedAt), desc(reprocessJobs.id)).limit(1);
      if (!row) return null;
      const { job, startedBy } = row;
      return {
        id: job.id, state: job.state, endReason: job.endReason, startedBy, startedAt: job.startedAt.toISOString(), endedAt: job.endedAt?.toISOString() ?? null,
        destinations: job.destinations, ratePerMinute: job.ratePerMinute, ...await progressOf(job), waitsFor: waitsFor(job),
      };
    });
  }

  static async items(channelId: string, jobId: string, { page, state }: ReprocessItemsQuery): Promise<Result<ReprocessItemPage>> {
    return tryCatch(async () => {
      const job = await findJob(channelId, jobId);
      const where = and(eq(reprocessItems.jobId, job.id), state === undefined ? undefined : eq(reprocessItems.state, state));
      const [[total], items] = await Promise.all([
        db.select({ items: count() }).from(reprocessItems).where(where),
        db.select({
          messageId: reprocessItems.messageId, metaDataId: reprocessItems.metaDataId, state: reprocessItems.state,
          newMessageId: reprocessItems.newMessageId, reason: reprocessItems.reason,
        }).from(reprocessItems).where(where).orderBy(asc(reprocessItems.position)).limit(REPROCESS_ITEMS_PAGE).offset((page - 1) * REPROCESS_ITEMS_PAGE),
      ]);
      return { items, total: total?.items ?? 0 };
    });
  }

  static async cancel(channelId: string, jobId: string, by: AuditContext): Promise<Result<void>> {
    return tryCatch(async () => {
      const job = await findJob(channelId, jobId);
      if (!(await endJob({ job, state: REPROCESS_JOB_STATE.CANCELLED, by }))) throw new ServiceError('CONFLICT', 'The job has ended already.');
    });
  }

  /** Of a channel that was deleted, whose queue is gone and would not notice. */
  static async endOfDeleted(channelId: string): Promise<Result<void>> {
    return tryCatch(async () => {
      const [job] = await db.select().from(reprocessJobs).where(and(eq(reprocessJobs.channelId, channelId), eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING)));
      if (job) await endJob({ job, state: REPROCESS_JOB_STATE.ENDED, reason: REPROCESS_END.CHANNEL_DELETED });
    });
  }

  /** Ends those whose channel was not started for a day, and deletes the rows of old ones. */
  static async cleanUp(): Promise<Result<void>> {
    return tryCatch(async () => {
      const idle = await db.select().from(reprocessJobs).where(and(eq(reprocessJobs.state, REPROCESS_JOB_STATE.RUNNING), sql`${reprocessJobs.progressedAt} < now() - ${NO_PROGRESS}`));
      for (const job of idle) await endJob({ job, state: REPROCESS_JOB_STATE.ENDED, reason: REPROCESS_END.NO_PROGRESS });
      await db.delete(reprocessJobs).where(sql`${reprocessJobs.endedAt} < now() - ${KEPT}`);
    });
  }
}
