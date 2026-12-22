import { sql, type SQL } from 'drizzle-orm';
import { MESSAGE_CHILD_TABLES } from '../services/message-delete-helper.js';

/** Give `channelId` as a constant, not a column: Postgres then plans and locks only that channel's partitions. */
export interface MessageCountRow extends Record<string, unknown> {
  readonly messages: string;
  /** Those that are not processed or that a destination has not sent yet. */
  readonly undelivered: string;
  readonly first: string | null;
  readonly last: string | null;
}

// A row an earlier delete left behind is of no message, so it is not an undelivered one.
// purge_deleted_channel (migration 0029) counts them the same way for its record.
export function messageCounts(channelId: SQL): SQL {
  return sql`
    SELECT count(*) AS messages, min(received_at) AS first, max(received_at) AS last, (
      SELECT count(*) FROM (
        SELECT id FROM messages WHERE channel_id = ${channelId} AND NOT processed
        UNION
        SELECT cm.message_id FROM connector_messages cm
        WHERE cm.channel_id = ${channelId} AND cm.status IN ('QUEUED', 'PENDING')
          AND EXISTS (SELECT 1 FROM messages m WHERE m.channel_id = ${channelId} AND m.id = cm.message_id)
      ) waiting
    ) AS undelivered
    FROM messages WHERE channel_id = ${channelId}
  `;
}

/** Rows that an earlier delete left behind are of no message, and hold content all the same. */
export function holdsMessageRows(channelId: SQL): SQL {
  const tables = ['messages', ...MESSAGE_CHILD_TABLES];
  return sql.join(tables.map((table) => sql`EXISTS (SELECT 1 FROM ${sql.identifier(table)} WHERE channel_id = ${channelId})`), sql` OR `);
}
