const LONGEST_WAIT_MS = 60_000;

/** Doubles with each failure in a row, up to a minute, or to `baseMs` when that is longer. */
export function retryWaitMs(failures: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** (failures - 1), Math.max(baseMs, LONGEST_WAIT_MS));
}

/** The same for a source that polls on a timer: which ticks it lets pass while its partner is away. */
export class PollBackoff {
  private failures = 0;
  private skipped = 0;

  constructor(private readonly intervalMs: number) {}

  /** Asked once for each tick. */
  due(): boolean {
    if (this.skipped === 0) return true;
    this.skipped -= 1;
    return false;
  }

  failed(): void {
    this.failures += 1;
    this.skipped = Math.floor(retryWaitMs(this.failures, this.intervalMs) / this.intervalMs) - 1;
  }

  worked(): void {
    this.failures = 0;
    this.skipped = 0;
  }
}
