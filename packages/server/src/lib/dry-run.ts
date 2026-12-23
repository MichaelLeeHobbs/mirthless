import { db, type DbTransaction } from './db.js';

class TakenBack extends Error {}

/** What `work` returns, with nothing kept of what it wrote through its transaction. It must write nothing else. */
export async function dryRun<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> {
  const results: T[] = [];
  try {
    await db.transaction(async (tx) => {
      results.push(await work(tx));
      throw new TakenBack();
    });
  } catch (err) {
    if (!(err instanceof TakenBack)) throw err;
  }
  return results[0] as T;
}
