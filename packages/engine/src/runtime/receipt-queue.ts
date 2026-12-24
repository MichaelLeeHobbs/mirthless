import { retryWaitMs, settleWithin, tryCatch, type Result } from '@galvanigraph/core-util';
import { WokenQueue } from './woken-queue.js';

export interface ReceiptQueueConfig {
  /** Resolves false when `stop` was aborted first. Asked at each start. */
  readonly mayBegin: (stop: AbortSignal) => Promise<boolean>;
  /** The first messages of the channel that are not finished, in the order they came in, without `except`. */
  readonly unfinished: (except: readonly number[], limit: number) => Promise<Result<readonly number[]>>;
  /** False when nothing was done to the message, so that it can be run again. It begins no message once `stop` is aborted. */
  readonly run: (messageId: number, stop: AbortSignal) => Promise<boolean>;
  /** Once for each run of failures: what waits is not processed until it works again. */
  readonly onHeld: (error: Error) => Promise<void>;
}

const PAGE_SIZE = 100;
const RETRY_MS = 1_000;

/**
 * Runs the messages of a channel that answers on receipt, one at a time and in order (D-501). The store is the
 * queue: this holds no list of what waits, so what a stop or a crash leaves is found at the next start.
 */
export class ReceiptQueue extends WokenQueue {
  /** Since the last read. */
  private readonly ran = new Set<number>();
  /** Run here, and the store has them unfinished all the same: a write failed. Running one again could send it twice. */
  private readonly unrecorded = new Set<number>();

  constructor(private readonly config: ReceiptQueueConfig) { super(); }

  /** Whether it has run here, and the store may not show it. */
  hasRun(messageId: number): boolean {
    return this.ran.has(messageId) || this.unrecorded.has(messageId);
  }

  protected async work(stop: AbortSignal): Promise<void> {
    if (stop.aborted || !(await this.config.mayBegin(stop))) return;
    let failures = 0;
    while (!stop.aborted) {
      this.woken = false;
      const passed = await tryCatch(() => this.pass(stop, () => { failures = 0; }));
      if (!passed.ok) {
        failures += 1;
        if (failures === 1) await this.config.onHeld(passed.error);
        await settleWithin(new Promise(() => undefined), retryWaitMs(failures, RETRY_MS), stop);
      } else if (passed.value === 'NONE_LEFT') {
        failures = 0;
        await this.sleep(stop);
      }
    }
  }

  /** Reads from the oldest each time: of two messages that come in at once, the lower number can be stored last. */
  private async pass(stop: AbortSignal, worked: () => void): Promise<'NONE_LEFT' | 'MAY_HAVE_MORE'> {
    const read = await this.config.unfinished([...this.unrecorded], PAGE_SIZE);
    if (!read.ok) throw read.error;
    const [again, waiting] = [read.value.filter((id) => this.ran.has(id)), read.value.filter((id) => !this.ran.has(id))];
    for (const id of again) this.unrecorded.add(id);
    this.ran.clear();
    for (const messageId of waiting) {
      if (stop.aborted) break;
      const ran = await this.config.run(messageId, stop);
      if (!ran && stop.aborted) break;
      if (!ran) throw new Error(`Message ${String(messageId)} could not be read, or how it went not be saved; the server log says why`);
      worked();
      this.ran.add(messageId);
    }
    return read.value.length === 0 ? 'NONE_LEFT' : 'MAY_HAVE_MORE';
  }
}
