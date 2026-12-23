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
        AND mc.content ILIKE ${containsPattern(filter.contentSearch)})`);
  }
  if (filter.metaDataColumn !== undefined) {
    const having = (match: SQL | undefined): SQL => sql`(SELECT mcm.message_id FROM ${messageCustomMetadata} mcm WHERE mcm.channel_id = ${channelId} AND mcm.meta_data_id = 0 AND ${match})`;
    // An array, so that Postgres looks the value up first. With IN it takes a rare value for a common one, and reads
    // the channel's messages from the newest until it has a page of them, which for an MRN is every message.
    conditions.push(filter.metaDataValue === undefined
      ? sql`${messages.id} IN ${having(sql`mcm.metadata ? ${filter.metaDataColumn}`)}`
      : sql`${messages.id} = ANY(ARRAY${having(or(...typedValues(filter.metaDataValue).map((value) => sql`mcm.metadata @> ${JSON.stringify({ [filter.metaDataColumn!]: value })}::jsonb`)))})`);
  }
  return and(...conditions);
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
