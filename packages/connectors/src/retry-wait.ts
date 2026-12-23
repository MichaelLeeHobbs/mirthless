import { retryWaitMs } from '@galvanigraph/core-util';

/** `retryWaitMs` for a source that polls on a timer: which ticks it lets pass while its partner is away. */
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
