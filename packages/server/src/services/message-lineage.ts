import { sql } from 'drizzle-orm';
import { db } from '../lib/db.js';

/** A message can be reprocessed any number of times. */
const MAX_LATER = 100;

export interface MessageLineage {
  /** The message as it was first received, or null when this one is. */
  readonly original: { readonly messageId: number; readonly stored: boolean } | null;
  /** Made from the same original after this message, the oldest first. */
  readonly later: readonly number[];
  readonly moreLater: boolean;
}

export async function messageLineage(channelId: string, messageId: number, originalMessageId: number | null): Promise<MessageLineage> {
  const root = originalMessageId ?? messageId;
  const { rows: later } = await db.execute<{ id: string }>(sql`
    SELECT id FROM messages WHERE channel_id = ${channelId} AND original_message_id = ${root} AND id > ${messageId} ORDER BY id LIMIT ${MAX_LATER + 1}`);
  const { rows: stored } = originalMessageId === null ? { rows: [] } : await db.execute(sql`SELECT 1 FROM messages WHERE channel_id = ${channelId} AND id = ${root}`);
  return {
    original: originalMessageId === null ? null : { messageId: originalMessageId, stored: stored.length > 0 },
    later: later.slice(0, MAX_LATER).map(({ id }) => Number(id)),
    moreLater: later.length > MAX_LATER,
  };
}
