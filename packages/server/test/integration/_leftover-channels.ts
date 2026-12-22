// Fails a run that leaves channels, their partitions or messages of no channel in the database: those of earlier runs got in the way of a later one, or slowed it (#615, #627).
import pg from 'pg';
import { isTestDatabaseConfigured } from './_test-database.js';

/** Channels by id, partitions by name, and the ids of no channel that messages have. Without the demo content's: its seed makes them once, and a later run finds them. */
async function present(): Promise<ReadonlyMap<string, string>> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const tables = await client.query<{ name: string }>(`SELECT partrelid::regclass::text AS name FROM pg_partitioned_table WHERE pg_get_partkeydef(partrelid) = 'LIST (channel_id)'`);
    const { rows } = await client.query<{ key: string; label: string }>(`
      WITH demo AS (SELECT replace(id::text, '-', '_') AS suffix FROM channels WHERE name LIKE 'Example: %')
      SELECT id::text AS key, name AS label FROM channels WHERE name NOT LIKE 'Example: %'
      UNION ALL
      SELECT c.relname, c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE c.relkind = 'r' AND c.relname ~ '_p_[0-9a-f]{8}(_[0-9a-f]{4}){3}_[0-9a-f]{12}$' AND right(c.relname, 36) NOT IN (SELECT suffix FROM demo)
      UNION ALL
      SELECT DISTINCT 'rows ' || r.channel_id, 'messages of no channel ' || r.channel_id FROM (
        ${tables.rows.map((t) => `SELECT channel_id FROM ${t.name}`).join(' UNION ')}) r
       WHERE NOT EXISTS (SELECT 1 FROM channels c WHERE c.id = r.channel_id)`);
    return new Map(rows.map((r) => [r.key, r.label]));
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (!isTestDatabaseConfigured()) return undefined;
  const before = await present();
  return async () => {
    const left = [...await present()].filter(([key]) => !before.has(key));
    if (left.length === 0) return;
    throw new Error(`Channels, partitions or messages left behind: ${String(left.length)}. Remove each in its suite with deleteTestChannel or madeUpChannelIds, or see the failed tests: ${left.map(([, label]) => label).join(', ')}`);
  };
}
