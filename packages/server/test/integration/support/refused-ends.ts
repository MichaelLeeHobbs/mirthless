import type { ServerModules } from '../_setup.js';

type Pool = ServerModules['pool'];

/** From now on the channel's messages are sent, and the store takes neither that they were nor that they are at an end. */
export async function refuseEnds(pool: Pool, channelId: string): Promise<void> {
  await pool.query("CREATE FUNCTION itest_refuse_ends() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'end refused'; END $$");
  await pool.query(`CREATE TRIGGER itest_refuse_ends BEFORE UPDATE ON connector_messages FOR EACH ROW
    WHEN (NEW.channel_id = '${channelId}' AND NEW.meta_data_id > 0 AND NEW.status = 'SENT') EXECUTE FUNCTION itest_refuse_ends()`);
  await pool.query(`CREATE TRIGGER itest_refuse_ends BEFORE UPDATE ON messages FOR EACH ROW
    WHEN (NEW.channel_id = '${channelId}' AND NEW.processed) EXECUTE FUNCTION itest_refuse_ends()`);
}

export async function takeEnds(pool: Pool): Promise<void> {
  await pool.query('DROP FUNCTION IF EXISTS itest_refuse_ends() CASCADE');
}
