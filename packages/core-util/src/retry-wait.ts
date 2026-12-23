const LONGEST_WAIT_MS = 60_000;

/** Doubles with each failure in a row, up to a minute, or to `baseMs` when that is longer. */
export function retryWaitMs(failures: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** (failures - 1), Math.max(baseMs, LONGEST_WAIT_MS));
}
