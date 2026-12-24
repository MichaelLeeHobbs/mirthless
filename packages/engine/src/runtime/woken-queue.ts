import { settleUnlessAborted, settleWithin } from '@galvanigraph/core-util';
import type { RuntimeQueue } from './channel-runtime.js';

/**
 * A queue whose work is in the store: it looks there, does what it finds, and sleeps until something is stored.
 * `work` sets `woken` to false before each look, so that what is stored while it looks is not slept over.
 */
export abstract class WokenQueue implements RuntimeQueue {
  protected woken = false;
  private stopping: AbortController | null = null;
  private ended: Promise<void> = Promise.resolve();
  private wakeUp = (): void => undefined;

  start(): void {
    if (this.stopping) return;
    const stopping = new AbortController();
    this.stopping = stopping;
    this.ended = this.ended.then(() => this.work(stopping.signal));
  }

  /** After something is in the store. */
  wake(): void {
    this.woken = true;
    this.wakeUp();
  }

  /** What is under way ends first; what is behind it stays for the next start. */
  async stop(): Promise<void> {
    this.stopping?.abort();
    this.stopping = null;
    await this.ended;
  }

  /** The channel's halt signal is what ends the message under way. */
  halt(): Promise<void> {
    return this.stop();
  }

  /** Begins nothing once `stop` is aborted, and never rejects. */
  protected abstract work(stop: AbortSignal): Promise<void>;

  /** Until it is woken, or for `ms` at most. */
  protected async sleep(stop: AbortSignal, ms?: number): Promise<void> {
    if (this.woken) return;
    const wake = new Promise<void>((resolve) => { this.wakeUp = resolve; });
    await (ms === undefined ? settleUnlessAborted(wake, stop) : settleWithin(wake, ms, stop));
  }
}
