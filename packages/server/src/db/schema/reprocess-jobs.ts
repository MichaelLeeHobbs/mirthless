import { sql } from 'drizzle-orm';
import { bigint, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { ReprocessEnd, ReprocessItemState, ReprocessJobState } from '@galvanigraph/core-models';
import { channels } from './channels.js';

/** D-680. */
export const reprocessJobs = pgTable('reprocess_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  /** Read again before each message. No foreign key: a user who is deleted may no longer do it. */
  startedBy: uuid('started_by').notNull(),
  /** Null: each message is reprocessed whole. */
  destinations: integer('destinations').array(),
  ratePerMinute: integer('rate_per_minute').notNull(),
  /** What the person confirmed, as `deploymentDigest` tells one from another. */
  deployment: text('deployment').notNull(),
  state: text('state').notNull().default('RUNNING').$type<ReprocessJobState>(),
  endReason: text('end_reason').$type<ReprocessEnd>(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  progressedAt: timestamp('progressed_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('reprocess_jobs_one_running_idx').on(table.channelId).where(sql`state = 'RUNNING'`),
  index('reprocess_jobs_channel_idx').on(table.channelId, table.startedAt),
]);

export const reprocessItems = pgTable('reprocess_items', {
  jobId: uuid('job_id').notNull().references(() => reprocessJobs.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  messageId: bigint('message_id', { mode: 'number' }).notNull(),
  /** The message as it was first received, which its copies name too. */
  originalId: bigint('original_id', { mode: 'number' }).notNull(),
  /** Null: the whole message. */
  metaDataId: integer('meta_data_id'),
  state: text('state').notNull().default('WAITING').$type<ReprocessItemState>(),
  newMessageId: bigint('new_message_id', { mode: 'number' }),
  reason: text('reason'),
}, (table) => [
  primaryKey({ columns: [table.jobId, table.position] }),
  index('reprocess_items_original_idx').on(table.jobId, table.originalId),
  index('reprocess_items_waiting_idx').on(table.jobId, table.position).where(sql`state = 'WAITING'`),
]);
