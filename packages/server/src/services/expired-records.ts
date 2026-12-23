import { tryCatch, type Result } from 'stderr-lib';
import { sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { emitEvent } from '../lib/event-emitter.js';
import logger from '../lib/logger.js';

const BATCH_ROWS = 1_000;

export interface ExpiredRecords {
  readonly deleted: number;
  /** The number deleted, by collection id. */
  readonly byCollection: Readonly<Record<string, number>>;
}

/**
 * Only what both clocks say has expired: the server's, which gave the record its life, and the
 * database's, since one that jumped ahead would delete every record with a life. A row that someone is
 * changing is left for the next run, and the condition holds for the row as it is when it is deleted.
 */
async function deleteBatch(now: string): Promise<readonly string[]> {
  const { rows } = await db.execute<{ collection_id: string }>(sql`
    WITH expired AS (
      SELECT id FROM collection_records
      WHERE expire_at < LEAST(${now}::timestamptz, now())
      ORDER BY expire_at
      LIMIT ${BATCH_ROWS}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM collection_records r USING expired
    WHERE r.id = expired.id AND r.expire_at < LEAST(${now}::timestamptz, now())
    RETURNING r.collection_id
  `);
  return rows.map((row) => row.collection_id);
}

/** What was deleted before a failure is in the event, the failure in the result. */
export async function deleteExpiredRecords(): Promise<Result<ExpiredRecords>> {
  const now = new Date().toISOString();
  const byCollection: Record<string, number> = {};
  let deleted = 0;
  const run = await tryCatch(async () => {
    for (;;) {
      const batch = await deleteBatch(now);
      deleted += batch.length;
      for (const id of batch) byCollection[id] = (byCollection[id] ?? 0) + 1;
      // As it goes, and at WARN, which production may be cut down to: a server that is stopped meanwhile does not get to the event.
      if (batch.length > 0) logger.warn({ deleted, byCollection }, 'Deleted expired collection records');
      if (batch.length < BATCH_ROWS) return { deleted, byCollection };
    }
  });
  if (deleted > 0) {
    emitEvent({
      level: run.ok ? 'INFO' : 'ERROR',
      name: 'EXPIRED_RECORDS_DELETED',
      outcome: run.ok ? 'SUCCESS' : 'FAILURE',
      userId: null, channelId: null, serverId: null, ipAddress: null,
      attributes: { deleted, byCollection },
    });
  }
  return run;
}
