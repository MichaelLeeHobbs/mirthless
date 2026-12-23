import { sql, type SQL } from 'drizzle-orm';
import { pgTable, uuid, varchar, timestamp, boolean, integer, bigint, primaryKey, index } from 'drizzle-orm/pg-core';

export const MESSAGE_STATUS = {
  RECEIVED: 'RECEIVED',
  FILTERED: 'FILTERED',
  TRANSFORMED: 'TRANSFORMED',
  SENT: 'SENT',
  QUEUED: 'QUEUED',
  ERROR: 'ERROR',
  PENDING: 'PENDING',
} as const;

/** A message that the source has taken and whose first run has not begun (D-501). */
export const waitsOnReceipt = (): SQL => sql`meta_data_id = 0 AND status = 'RECEIVED' AND interrupted_runs < 0`;

export type MessageStatus = (typeof MESSAGE_STATUS)[keyof typeof MESSAGE_STATUS];

export const connectorMessages = pgTable('connector_messages', {
  channelId: uuid('channel_id').notNull(),
  messageId: bigint('message_id', { mode: 'number' }).notNull(),
  metaDataId: integer('meta_data_id').notNull(),
  status: varchar('status', { length: 20 }).notNull(),
  connectorName: varchar('connector_name', { length: 255 }),
  sendAttempts: integer('send_attempts').notNull().default(0),
  sendDate: timestamp('send_date', { withTimezone: true }),
  responseDate: timestamp('response_date', { withTimezone: true }),
  errorCode: integer('error_code').notNull().default(0),
  chainId: integer('chain_id').notNull().default(0),
  orderId: integer('order_id').notNull().default(0),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Runs that began and were not given back (D-495), so for an open message those that a server stop interrupted:
   * crash recovery's of the message on the source's row, the queue's of a send on its destination's. -1 on the
   * source's row until the first run of a message that was answered on receipt.
   */
  interruptedRuns: integer('interrupted_runs').notNull().default(0),
  /** False for what was stored while a save still gave a destination's number to another; see `channels.oldNumbers`. */
  numberKept: boolean('number_kept').notNull().default(true),
}, (table) => [
  primaryKey({ columns: [table.channelId, table.messageId, table.metaDataId] }),
  index('connector_messages_status_idx').on(table.channelId, table.metaDataId, table.status),
  index('connector_messages_queued_idx')
    .on(table.channelId, table.metaDataId, table.messageId)
    .where(sql`status = 'QUEUED'`),
  index('connector_messages_on_receipt_idx')
    .on(table.channelId, table.messageId)
    .where(waitsOnReceipt()),
]);

export type ConnectorMessage = typeof connectorMessages.$inferSelect;
export type NewConnectorMessage = typeof connectorMessages.$inferInsert;
