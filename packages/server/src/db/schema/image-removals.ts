import { bigint, boolean, pgTable, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

/**
 * Deleted messages of DICOM channels whose stored images may have to go: nothing else tells a deleted
 * message from one that was never stored (D-559). A row without a message is the purge of a whole channel.
 *
 * No foreign key to `channels`: a purge holds that row while it waits for a partition, and a delete that
 * waits for the key while it holds messages could end in a deadlock with it.
 */
export const imageRemovals = pgTable('image_removals', {
  channelId: uuid('channel_id').notNull(),
  messageId: bigint('message_id', { mode: 'number' }),
  correlationId: uuid('correlation_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** When its images were last looked for and it had to stay. */
  lookedAt: timestamp('looked_at', { withTimezone: true }),
  /** Since when it was not found. A folder that is away can look empty. */
  missingSince: timestamp('missing_since', { withTimezone: true }),
  /** Set before its images are touched, so that a run that is cut off is known of. */
  removing: boolean('removing').notNull().default(false),
}, (table) => [
  unique('image_removals_channel_message_key').on(table.channelId, table.messageId).nullsNotDistinct(),
]);
