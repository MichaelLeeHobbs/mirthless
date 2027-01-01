import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { CONTENT_TYPE, type MessageFilter } from '@galvanigraph/core-models';
import { connectorMessages, messageContent, messageCustomMetadata, messages } from '../db/schema/index.js';
import { containsPattern } from './like.js';

/** The messages of a channel that a filter names, as a condition on `messages`: for the list and its export, which must hold the same ones (#835). */
export function messageConditions(channelId: string, filter: MessageFilter): SQL | undefined {
  const conditions = [eq(messages.channelId, channelId)];

  if (filter.messageId !== undefined) conditions.push(eq(messages.id, filter.messageId));
  if (filter.receivedFrom !== undefined) conditions.push(sql`${messages.receivedAt} >= ${filter.receivedFrom.toISOString()}`);
  if (filter.receivedTo !== undefined) conditions.push(sql`${messages.receivedAt} <= ${filter.receivedTo.toISOString()}`);

  const connector = connectorCondition(filter);
  if (connector !== undefined) {
    conditions.push(sql`${messages.id} IN (SELECT cm.message_id FROM ${connectorMessages} cm WHERE cm.channel_id = ${channelId} AND ${connector})`);
  }
  if (filter.contentSearch !== undefined && filter.contentSearch !== '') {
    conditions.push(sql`${messages.id} IN (
      SELECT mc.message_id FROM ${messageContent} mc
      WHERE mc.channel_id = ${channelId} AND mc.content_type NOT IN (${CONTENT_TYPE.SCRIPT_LOG}, ${CONTENT_TYPE.HAND_OFF})
        AND NOT mc.is_encrypted AND mc.content ILIKE ${containsPattern(filter.contentSearch)})`);
  }
  if (filter.metaDataColumn !== undefined) {
    const match = filter.metaDataValue === undefined
      ? sql`mcm.metadata ? ${filter.metaDataColumn}`
      : or(...typedValues(filter.metaDataValue).map((value) => sql`mcm.metadata @> ${JSON.stringify({ [filter.metaDataColumn!]: value })}::jsonb`));
    conditions.push(sql`${messages.id} IN (SELECT mcm.message_id FROM ${messageCustomMetadata} mcm WHERE mcm.channel_id = ${channelId} AND mcm.meta_data_id = 0 AND ${match})`);
  }
  return and(...conditions);
}

/** So many matches by status or metadata value are found in about 0.1 seconds. With more, the newest page is mostly quicker to come by. */
export const FIND_FIRST_LIMIT = 10_000;
/** Lower for a text, as finding all matches of one reads all the content that the channel has stored. */
const FIND_FIRST_TEXT_LIMIT = 100;

/** Up to how many matches of a filter `matchedMessages` finds first: none when the `messages` table alone answers it. */
export function findFirstLimit(filter: MessageFilter): number {
  if (filter.contentSearch !== undefined && filter.contentSearch !== '') return FIND_FIRST_TEXT_LIMIT;
  return (filter.status?.length ?? 0) > 0 || filter.metaDataId !== undefined || filter.metaDataColumn !== undefined ? FIND_FIRST_LIMIT : 0;
}

/**
 * The messages that `where` matches, as a table with the name `messages`, to put in order and cut into a page.
 * `total` is how many there are; up to `findFirst` of them are all found before they are put in order. Left to itself,
 * Postgres takes a few matches for many, and reads the messages from the newest until it has a page of them, which is
 * every message when there are fewer (D-645).
 */
export function matchedMessages(where: SQL | undefined, total: number, findFirst: number): SQL {
  const matching = sql`SELECT * FROM ${messages} WHERE ${where ?? sql`true`}`;
  return total <= findFirst
    ? sql`(WITH matched AS MATERIALIZED (${matching}) SELECT * FROM matched) messages`
    : sql`(${matching}) messages`;
}

/** What a column can hold for a typed value, by its type, and without the spaces that a pasted one can bring. Containment (`@>`) finds each by the index, which `->>` does not use. */
function typedValues(text: string): ReadonlyArray<string | number | boolean> {
  const number = text.trim() === '' ? NaN : Number(text);
  const lower = text.trim().toLowerCase();
  return [...new Set([text, text.trim()]), ...(Number.isFinite(number) ? [number] : []), ...(lower === 'true' || lower === 'false' ? [lower === 'true'] : [])];
}

/** The status and the connector are of one and the same connector message. */
function connectorCondition(filter: MessageFilter): SQL | undefined {
  const { status, metaDataId } = filter;
  return and(
    status === undefined || status.length === 0 ? undefined : sql`cm.status IN (${sql.join(status.map((s) => sql`${s}`), sql`, `)})`,
    metaDataId === undefined ? undefined : sql`cm.meta_data_id = ${metaDataId}`,
  );
}
