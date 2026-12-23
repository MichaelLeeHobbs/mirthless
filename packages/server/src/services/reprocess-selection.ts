// The messages that a reprocess job would take, and why it leaves out the others (D-680).

import { createHash } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { CONTENT_TYPE, REPROCESS_JOB_MAX_ITEMS, REPROCESS_LEFT_OUT, type ReprocessLeftOut, type ReprocessPreviewInput } from '@galvanigraph/core-models';
import type { db } from '../lib/db.js';
import { messageConditions } from '../lib/message-filter.js';
import { ServiceError } from '../lib/service-error.js';
import { messages } from '../db/schema/index.js';
import { isForItsNumber } from './message.service.js';

type Reader = Pick<typeof db, 'execute'>;

export interface SelectionQuery {
  readonly channelId: string;
  readonly input: ReprocessPreviewInput;
  /** The newest message to look at. */
  readonly throughId: number;
  /** Those a queue sends to: of any other, a message on its queue goes nowhere. */
  readonly queuing: readonly number[];
}

export interface SelectedItem {
  readonly messageId: number;
  readonly originalId: number;
  readonly metaDataId: number | null;
  readonly receivedAt: string;
}

export interface Selection {
  readonly items: readonly SelectedItem[];
  readonly leftOut: Readonly<Partial<Record<ReprocessLeftOut, number>>>;
  /** Of `items`: equal for the same ones only. */
  readonly digest: string;
}

/** As one value: spread into a parameter for each, 100,000 would be more than a statement takes. */
export function idList(ids: readonly (number | null)[]): SQL {
  return sql`${`{${ids.map((id) => id ?? 'NULL').join(',')}}`}::bigint[]`;
}

function matching({ channelId, input }: SelectionQuery): SQL | undefined {
  return input.messageIds === undefined
    ? messageConditions(channelId, input.filter ?? { status: undefined })
    : and(eq(messages.channelId, channelId), inArray(messages.id, [...input.messageIds]));
}

/** `f` is a message of the same original as `m`, itself included. */
const SAME_ORIGINAL = sql.raw('(f.id = m.original_id OR f.original_message_id = m.original_id)');

/** Of the message `f`: a connector with one of these. */
function connector(channelId: string, condition: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM connector_messages WHERE channel_id = ${channelId} AND message_id = f.id AND ${condition})`;
}

function anyCopy(channelId: string, condition: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM messages f WHERE f.channel_id = ${channelId} AND ${SAME_ORIGINAL} AND ${condition})`;
}

function olderCopy({ input }: SelectionQuery, partition: SQL): SQL {
  return sql`WHEN ${input.again} AND m.id < max(m.id) OVER (PARTITION BY ${partition}) THEN ${REPROCESS_LEFT_OUT.OLDER_COPY}`;
}

function notStored({ channelId }: SelectionQuery, metaDataId: SQL, contentType: number): SQL {
  return sql`WHEN NOT EXISTS (SELECT 1 FROM message_content c WHERE c.channel_id = ${channelId} AND c.message_id = m.id AND c.meta_data_id = ${metaDataId} AND c.content_type = ${contentType}) THEN ${REPROCESS_LEFT_OUT.NOT_STORED}`;
}

function wholeMessages(query: SelectionQuery): SQL {
  const { channelId, input, queuing } = query;
  const sent = queuing.length === 0 ? sql`false` : sql`meta_data_id IN (${sql.join(queuing.map((id) => sql`${id}`), sql`, `)}) AND ${isForItsNumber(channelId)} IS TRUE`;
  return sql`
    SELECT m.id, m.original_id, NULL::int AS meta_data_id, m.received_at, CASE
      WHEN ${anyCopy(channelId, sql`(f.processed IS FALSE OR ${connector(channelId, sql`(status = 'PENDING' OR (status = 'QUEUED' AND ${sent}))`)})`)} THEN ${REPROCESS_LEFT_OUT.IN_WORK}
      WHEN ${anyCopy(channelId, connector(channelId, sql`status = 'QUEUED'`))} THEN ${REPROCESS_LEFT_OUT.QUEUE_HELD}
      ${olderCopy(query, sql`m.original_id`)}
      WHEN NOT ${input.again} AND (${anyCopy(channelId, sql`f.id > m.id`)} OR EXISTS (
        SELECT 1 FROM reprocess_items i JOIN reprocess_jobs j ON j.id = i.job_id
        WHERE j.channel_id = ${channelId} AND i.original_id = m.original_id AND i.new_message_id > m.id
      )) THEN ${REPROCESS_LEFT_OUT.REPROCESSED}
      ${notStored(query, sql`0`, CONTENT_TYPE.RAW)}
    END AS left_out
    FROM matched m`;
}

/** A resend leaves no new message, so the status at the destination is all that tells of it. */
function forDestinations(query: SelectionQuery, destinations: readonly number[]): SQL {
  const { channelId, input } = query;
  const there = (status: SQL): SQL => anyCopy(channelId, connector(channelId, sql`meta_data_id = d.id AND ${status}`));
  const open = (condition: SQL): SQL => anyCopy(channelId, sql`f.processed IS FALSE AND ${connector(channelId, condition)}`);
  return sql`
    SELECT m.id, m.original_id, d.id AS meta_data_id, m.received_at, CASE
      WHEN ${there(sql`(status = 'PENDING' OR (status = 'QUEUED' AND ${isForItsNumber(channelId)} IS TRUE))`)}
        OR ${open(sql`(meta_data_id = d.id AND status = 'RECEIVED') OR (meta_data_id = 0 AND status IN ('RECEIVED', 'TRANSFORMED'))`)} THEN ${REPROCESS_LEFT_OUT.IN_WORK}
      WHEN ${there(sql`status = 'QUEUED'`)} THEN ${REPROCESS_LEFT_OUT.QUEUE_HELD}
      WHEN NOT ${input.again} AND ${there(sql`status IN ('SENT', 'RECEIVED')`)} THEN ${REPROCESS_LEFT_OUT.DELIVERED}
      ${olderCopy(query, sql`m.original_id, d.id`)}
      WHEN NOT ${input.again} AND ${anyCopy(channelId, sql`f.id > m.id`)} THEN ${REPROCESS_LEFT_OUT.REPROCESSED}
      ${notStored(query, sql`d.id`, CONTENT_TYPE.SENT)}
    END AS left_out
    FROM matched m CROSS JOIN unnest(${idList(destinations)}) AS d(id)`;
}

/** In the order in which they are to be reprocessed. */
export async function selectForReprocess(reader: Reader, query: SelectionQuery): Promise<Selection> {
  const destinations = query.input.destinations === undefined ? null : [...new Set(query.input.destinations)];
  const most = Math.floor(REPROCESS_JOB_MAX_ITEMS / (destinations?.length ?? 1));
  const { rows } = await reader.execute<{ id: string; original_id: string; meta_data_id: number | null; received_at: string; left_out: ReprocessLeftOut | null }>(sql`
    WITH matched AS MATERIALIZED (
      SELECT ${messages.id}, ${messages.receivedAt}, coalesce(${messages.originalMessageId}, ${messages.id}) AS original_id
      FROM ${messages} WHERE ${matching(query)} AND ${messages.id} <= ${query.throughId} LIMIT ${most + 1}
    )
    SELECT id, original_id, meta_data_id::int, to_json(received_at) #>> '{}' AS received_at, left_out
    FROM (${destinations === null ? wholeMessages(query) : forDestinations(query, destinations)}) AS classified
    ORDER BY classified.id, meta_data_id`);
  if (rows.length > most * (destinations?.length ?? 1)) {
    throw new ServiceError('INVALID_INPUT', `More than ${String(most)} messages match, and one job takes no more${destinations === null ? '' : ` for ${String(destinations.length)} destinations`}. Narrow the filter, for example to a shorter time.`);
  }
  const leftOut: Partial<Record<ReprocessLeftOut, number>> = {};
  for (const { left_out: reason } of rows) if (reason !== null) leftOut[reason] = (leftOut[reason] ?? 0) + 1;
  const items = rows.filter((row) => row.left_out === null)
    .map((row) => ({ messageId: Number(row.id), originalId: Number(row.original_id), metaDataId: row.meta_data_id, receivedAt: new Date(row.received_at).toISOString() }));
  return { items, leftOut, digest: createHash('sha256').update(items.map((i) => `${String(i.messageId)}:${String(i.metaDataId)}`).join(',')).digest('hex') };
}

/** How many of the originals each destination has already, by `metaDataId`: itself or a copy, and also where that is not known. */
export async function deliveredTo(reader: Reader, channelId: string, items: readonly SelectedItem[]): Promise<ReadonlyMap<number, number>> {
  const { rows } = await reader.execute<{ meta_data_id: number; delivered: number }>(sql`
    SELECT connector_messages.meta_data_id, count(DISTINCT m.original_id)::int AS delivered
    FROM unnest(${idList([...new Set(items.map((i) => i.originalId))])}) AS m(original_id)
    JOIN messages f ON f.channel_id = ${channelId} AND ${SAME_ORIGINAL}
    JOIN connector_messages ON connector_messages.channel_id = ${channelId} AND connector_messages.message_id = f.id
    WHERE connector_messages.meta_data_id > 0 AND (connector_messages.status = 'SENT' OR (connector_messages.status = 'RECEIVED' AND f.processed))
    GROUP BY connector_messages.meta_data_id`);
  return new Map(rows.map((row) => [row.meta_data_id, row.delivered]));
}
