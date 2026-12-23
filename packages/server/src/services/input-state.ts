import { sql, type SQL } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { INPUT_STATE, type InputState } from '@galvanigraph/connectors';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { channels } from '../db/schema/index.js';
import { db } from '../lib/db.js';

/** A statement locks each partition it names, with its indexes, and Postgres has room for a limited number of locks. */
const CHANNELS_PER_STATEMENT = 50;

/** The messages with one correlation id. */
interface Family extends Record<string, unknown> {
  readonly correlationId: string;
  readonly messages: number;
  readonly newest: string;
  readonly done: boolean;
}

const noMessage = (correlationId: string): Family => ({ correlationId, messages: 0, newest: '0', done: true });

/**
 * The messages with each of these ids in these channels. They are done when each has ended, nothing waits on a
 * queue, and every destination that failed one has delivered it since, by a resend or in a later reprocess of
 * that same message: a channel can be handed several messages with one id. A source fails as a destination does,
 * unless a destination of its message is why: then a resend of that one is enough. What the source has stored
 * tells which, so without its raw content it has failed. It has got past that once every destination has a
 * reprocess, since one that a destination filtered may have been filtered for want of its source map (#756).
 *
 * It names `messages` first, as a new channel's partitions are made (D-434). `OFFSET 0` and `LIMIT 1` keep the
 * planner from reading whole partitions of the later tables: it does not know how few messages the first gives.
 */
export function familiesQuery(correlationIds: readonly string[], channelIds: readonly string[]): SQL {
  const ids = sql.join(correlationIds.map((id) => sql`${id}::uuid`), sql`, `);
  const named = sql.join(channelIds.map((id) => sql`${id}::uuid`), sql`, `);
  return sql`
    WITH found AS MATERIALIZED (
      SELECT channel_id, id, coalesce(original_message_id, id) AS original_id, correlation_id, processed FROM messages WHERE channel_id IN (${named}) AND correlation_id IN (${ids})
    ), by_connector AS (
      SELECT found.correlation_id,
        bool_or(sent.waiting)
          OR coalesce(max(found.id) FILTER (WHERE sent.failed), 0) > coalesce(max(found.id) FILTER (WHERE sent.delivered AND NOT sent.failed), 0) AS open
      FROM found CROSS JOIN LATERAL (
        SELECT cm.meta_data_id, cm.status, cm.status IN ('QUEUED', 'PENDING') AS waiting,
          CASE
            WHEN cm.status IN ('SENT', 'FILTERED', 'QUEUED', 'PENDING') THEN false
            WHEN cm.meta_data_id > 0 THEN true
            ELSE (SELECT array_agg(c.content_type) IS DISTINCT FROM ARRAY[${CONTENT_TYPE.RAW}::int] FROM message_content c WHERE c.channel_id IN (${named}) AND c.channel_id = found.channel_id
                AND c.message_id = found.id AND c.meta_data_id = 0 AND c.content_type IN (${CONTENT_TYPE.RAW}, ${CONTENT_TYPE.PROCESSING_ERROR}))
              OR (SELECT true FROM connector_messages d WHERE d.channel_id IN (${named}) AND d.channel_id = found.channel_id
                AND d.message_id = found.id AND d.meta_data_id > 0 LIMIT 1) IS NULL
          END AS failed,
          CASE
            WHEN cm.meta_data_id > 0 THEN cm.status = 'SENT'
            ELSE coalesce((SELECT bool_and(d.status = 'SENT') FROM connector_messages d WHERE d.channel_id IN (${named}) AND d.channel_id = found.channel_id
              AND d.message_id = found.id AND d.meta_data_id > 0), false)
          END AS delivered
        FROM connector_messages cm
        WHERE cm.channel_id IN (${named}) AND cm.channel_id = found.channel_id AND cm.message_id = found.id
        OFFSET 0
      ) AS sent
      GROUP BY found.correlation_id, found.channel_id, found.original_id, sent.meta_data_id
    )
    SELECT found.correlation_id AS "correlationId", count(*)::int AS messages, max(found.id)::text AS newest,
      bool_and(found.processed) AND NOT coalesce((SELECT bool_or(open) FROM by_connector b WHERE b.correlation_id = found.correlation_id), false) AS done
    FROM found GROUP BY found.correlation_id`;
}

async function familiesIn(correlationIds: readonly string[], channelIds: readonly string[]): Promise<Map<string, Family>> {
  const families = new Map<string, Family>();
  for (let from = 0; from < channelIds.length; from += CHANNELS_PER_STATEMENT) {
    const { rows } = await db.execute<Family>(familiesQuery(correlationIds, channelIds.slice(from, from + CHANNELS_PER_STATEMENT)));
    for (const row of rows) {
      const other = families.get(row.correlationId);
      families.set(row.correlationId, other === undefined ? row : {
        correlationId: row.correlationId,
        messages: row.messages + other.messages,
        newest: BigInt(row.newest) > BigInt(other.newest) ? row.newest : other.newest,
        done: row.done && other.done,
      });
    }
  }
  return families;
}

/**
 * Those of the families that are done in every channel. They are read again until a read finds no message that
 * the one before it did not: a message is stored before the one that handed it on ends, so what the last read
 * did not find is not there.
 */
async function doneEverywhere(ended: readonly Family[]): Promise<readonly Family[]> {
  if (ended.length === 0) return [];
  const settled: Family[] = [];
  const channelIds = (await db.select({ id: channels.id }).from(channels).orderBy(channels.id)).map(({ id }) => id);
  let open = ended;
  while (open.length > 0) {
    const now = await familiesIn(open.map(({ correlationId }) => correlationId), channelIds);
    const grown: Family[] = [];
    for (const before of open) {
      const family = now.get(before.correlationId) ?? noMessage(before.correlationId);
      if (!family.done) continue;
      if (family.messages === before.messages && family.newest === before.newest) settled.push(family);
      else grown.push(family);
    }
    open = grown;
  }
  return settled;
}

export const LEFT_BEHIND = { NO_MESSAGE: 'NO_MESSAGE', DONE: 'DONE' } as const;
export type LeftBehind = typeof LEFT_BEHIND[keyof typeof LEFT_BEHIND];

/**
 * Of the inputs whose messages in the channel of their source are gone: whether no channel has one left, or those
 * that have are done with it. One that is absent is needed, or its own channel has a message. That a message is
 * gone does not say that it was deleted: the caller knows that.
 */
export async function inputsLeftBehind(channelId: string, correlationIds: readonly string[]): Promise<Result<ReadonlyMap<string, LeftBehind>>> {
  return tryCatch(async () => {
    if (correlationIds.length === 0) return new Map();
    const own = await familiesIn(correlationIds, [channelId]);
    const settled = await doneEverywhere(correlationIds.filter((id) => !own.has(id)).map(noMessage));
    return new Map(settled.map(({ correlationId, messages }) => [correlationId, messages === 0 ? LEFT_BEHIND.NO_MESSAGE : LEFT_BEHIND.DONE]));
  });
}

/**
 * Whether a message of any channel can still need an input that the channel's source stored (see `InputLookup`).
 * The other channels are read only for an id whose messages here have all ended.
 */
export async function inputStates(channelId: string, correlationIds: readonly string[]): Promise<Result<ReadonlyMap<string, InputState>>> {
  return tryCatch(async () => {
    if (correlationIds.length === 0) return new Map();
    const own = await familiesIn(correlationIds, [channelId]);
    const states = new Map<string, InputState>([...own.keys()].map((id) => [id, INPUT_STATE.NEEDED]));
    for (const { correlationId, messages } of await doneEverywhere([...own.values()].filter(({ done }) => done))) {
      if (messages > 0) states.set(correlationId, INPUT_STATE.DONE);
    }
    return states;
  });
}
