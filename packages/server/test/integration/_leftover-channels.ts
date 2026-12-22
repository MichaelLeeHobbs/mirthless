// Fails a run that leaves channels in the database: the ones of earlier runs got in the way of a later one (#615).
import pg from 'pg';
import { isTestDatabaseConfigured } from './_test-database.js';

interface Channel { readonly id: string; readonly name: string }

/** Without the demo content's. Its seed makes them once, and a later run finds them. */
async function channels(): Promise<readonly Channel[]> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<Channel>("SELECT id, name FROM channels WHERE name NOT LIKE 'Example: %' ORDER BY created_at")).rows;
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (!isTestDatabaseConfigured()) return undefined;
  const before = new Set((await channels()).map((c) => c.id));
  return async () => {
    const left = (await channels()).filter((c) => !before.has(c.id));
    if (left.length === 0) return;
    throw new Error(`Channels left behind: ${String(left.length)}. Remove each in its suite with deleteTestChannel, or see the failed tests: ${left.map((c) => c.name).join(', ')}`);
  };
}
