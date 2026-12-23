import { tryCatch, type Result } from 'stderr-lib';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { waitsOnReceipt } from '../db/schema/index.js';

export interface RequeueResult {
  readonly requeuedCount: number;
}

export interface QueueDepthResult {
  readonly depth: number;
}

export interface QueueOf {
  readonly channelId: string;
  /** 0 for the messages that wait on receipt. */
  readonly metaDataId: number;
}

export interface QueueState extends QueueOf {
  readonly waiting: number;
  readonly oldestAgeMs: number | null;
}

/** The next read takes the place of one that takes this long. */
export const QUEUE_READ_MS = 30_000;

export class QueueManagerService {
  static async requeueFailed(
    channelId: string,
    maxRetries: number,
  ): Promise<Result<RequeueResult>> {
    return tryCatch(async () => {
      const result = await db.execute<{ count: string }>(sql`
        UPDATE connector_messages
        SET status = 'QUEUED',
            send_attempts = send_attempts + 1
        WHERE channel_id = ${channelId}
          AND status = 'ERROR'
          AND send_attempts < ${maxRetries}
        RETURNING COUNT(*) OVER() AS count
      `);

      const row = result.rows[0];
      return { requeuedCount: Number(row?.count ?? 0) };
    });
  }

  /**
   * What waits on each of these queues, in one statement. A message that is being sent waits too: a queue
   * whose only message is tried again would otherwise be empty at one read and not at the next.
   */
  static async readQueues(queues: readonly QueueOf[]): Promise<Result<readonly QueueState[]>> {
    return tryCatch(async () => {
      if (queues.length === 0) return [];
      const wanted = JSON.stringify(queues.map(({ channelId, metaDataId }) => ({ channel_id: channelId, meta_data_id: metaDataId })));
      const waiting = (which: SQL): SQL => sql`
        SELECT COUNT(*) AS waiting, EXTRACT(EPOCH FROM now() - MIN(received_at)) * 1000 AS oldest_age_ms
        FROM connector_messages WHERE channel_id = q.channel_id AND ${which}`;
      const result = await db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${String(QUEUE_READ_MS)}`));
        return tx.execute<{ channel_id: string; meta_data_id: number; waiting: string; oldest_age_ms: string | null }>(sql`
          WITH q AS (SELECT * FROM jsonb_to_recordset(${wanted}::jsonb) AS w(channel_id uuid, meta_data_id int))
          SELECT q.*, w.* FROM q CROSS JOIN LATERAL (${waiting(sql`meta_data_id = q.meta_data_id AND status IN ('QUEUED', 'PENDING')`)}) w WHERE q.meta_data_id > 0
          UNION ALL
          SELECT q.*, w.* FROM q CROSS JOIN LATERAL (${waiting(waitsOnReceipt())}) w WHERE q.meta_data_id = 0
        `);
      }, { accessMode: 'read only' });
      return result.rows.map((row) => ({
        channelId: row.channel_id, metaDataId: Number(row.meta_data_id), waiting: Number(row.waiting),
        oldestAgeMs: row.oldest_age_ms === null ? null : Number(row.oldest_age_ms),
      }));
    });
  }

  static async getQueueDepth(
    channelId: string,
    metaDataId: number,
  ): Promise<Result<QueueDepthResult>> {
    return tryCatch(async () => {
      const result = await db.execute<{ count: string }>(sql`
        SELECT COUNT(*) AS count
        FROM connector_messages
        WHERE channel_id = ${channelId}
          AND meta_data_id = ${metaDataId}
          AND status = 'QUEUED'
      `);

      const row = result.rows[0];
      return { depth: Number(row?.count ?? 0) };
    });
  }
}
