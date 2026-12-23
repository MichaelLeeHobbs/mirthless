import { sql, type SQL } from 'drizzle-orm';
import type { DbTransaction } from './db.js';

/** Of its saved or its last deployed configuration: an edit that was not deployed yet has no part in where its images are. */
const hasListener = (channelId: string): SQL => sql`(
  EXISTS (SELECT 1 FROM channels c WHERE c.id = ${channelId} AND c.source_connector_type = 'DICOM')
  OR EXISTS (SELECT 1 FROM channel_deployments d WHERE d.channel_id = ${channelId} AND d.channel->>'sourceConnectorType' = 'DICOM')
)`;

/** In the transaction that deletes these messages of the channel, before it does. `which` is a condition on `messages`. */
export async function recordDeletedMessages(tx: Pick<DbTransaction, 'execute'>, channelId: string, which: SQL): Promise<void> {
  await tx.execute(sql`
    INSERT INTO image_removals (channel_id, message_id, correlation_id)
    SELECT channel_id, id, correlation_id FROM messages WHERE channel_id = ${channelId} AND ${which} AND ${hasListener(channelId)}
    ON CONFLICT DO NOTHING
  `);
}

/** In the transaction that purges a deleted channel. It stands for every image the channel has stored until now. */
export async function recordPurgedChannel(tx: Pick<DbTransaction, 'execute'>, channelId: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO image_removals (channel_id) SELECT ${channelId}::uuid WHERE ${hasListener(channelId)}
    ON CONFLICT (channel_id, message_id) DO UPDATE SET created_at = now(), looked_at = NULL, missing_since = NULL
  `);
}

/** In the transaction that brings a deleted channel back: its next images are not those of the purge. Whether images of the purge may be left. */
export async function endPurge(tx: Pick<DbTransaction, 'execute'>, channelId: string): Promise<boolean> {
  const { rowCount } = await tx.execute(sql`DELETE FROM image_removals WHERE channel_id = ${channelId} AND message_id IS NULL`);
  return (rowCount ?? 0) > 0;
}
