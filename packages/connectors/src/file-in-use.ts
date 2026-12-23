import { setTimeout as sleep } from 'node:timers/promises';

/** What Windows answers when another program has the file open, or a delete of it is not finished (#709). */
const IN_USE: readonly unknown[] = ['EBUSY', 'EPERM'];

/** About 1.5 seconds in all. */
const WAITS_MS: readonly number[] = [50, 100, 200, 400, 800];

function isInUse(err: unknown): boolean {
  return err instanceof Error && 'code' in err && IN_USE.includes(err.code);
}

/**
 * Tries a delete or move again while the file is in use, then rejects with the last failure. The
 * program that has it may be writing it, or another file may have its name by the next try, so
 * `act` checks each time that the file is still the one it is meant for.
 */
export async function retryWhileInUse<T>(act: () => Promise<T>): Promise<T> {
  for (const wait of WAITS_MS) {
    try {
      return await act();
    } catch (err) {
      if (!isInUse(err)) throw err;
    }
    await sleep(wait);
  }
  return act();
}
