import { setTimeout as sleep } from 'node:timers/promises';

/** What Windows answers when another program has the file open, or a delete of it is not finished (#709). */
const IN_USE: readonly unknown[] = ['EBUSY', 'EPERM'];

/** About 1.5 seconds in all. */
const WAITS_MS: readonly number[] = [50, 100, 200, 400, 800];

function isInUse(err: unknown): boolean {
  return err instanceof Error && 'code' in err && IN_USE.includes(err.code);
}

/**
 * Tries a delete or move again while the file is in use, then rejects with the last failure, at
 * once when `signal` aborts. By the next try the file may have been written again, or another one
 * may have its name: `act` must check that, or act on a name that no other file gets.
 */
export async function retryWhileInUse<T>(act: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const wait of WAITS_MS) {
    try {
      return await act();
    } catch (err) {
      if (!isInUse(err)) throw err;
      const waited = await sleep(wait, true, signal === undefined ? {} : { signal }).catch(() => false);
      if (!waited) throw err;
    }
  }
  return act();
}
