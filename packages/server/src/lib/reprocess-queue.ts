import { errorInfo, retryWaitMs, settleUnlessAborted, settleWithin } from '@galvanigraph/core-util';
import type { RuntimeQueue } from '@galvanigraph/engine';
import { tryCatch } from 'stderr-lib';
import logger from './logger.js';

/** Of one run of the queue, from a start to a stop. */
export interface ReprocessRun {
  readonly stop: AbortSignal;
  /** What it knows of the job it works on. */
  job: {
    readonly id: string;
    /** The position of the item that it has put through the channel last. */
    ranHere: number | null;
    /** The next message may not begin before (ms since the epoch). */
    notBefore: number;
    /** How often in a row an item failed for a reason that may pass. */
    tries: number;
  } | null;
}

export interface ReprocessQueueConfig {
  readonly channelId: string;
  /** Resolves once crash recovery is through. */
  readonly recovered: () => Promise<void>;
  /** Does what is next of the channel's job, and says how long to wait before the next call, or `NO_JOB`. A failure is tried again. */
  readonly step: (run: ReprocessRun) => Promise<number | 'NO_JOB'>;
}

const RETRY_MS = 1_000;

/** Runs the reprocess job of a channel while the channel runs (D-680). The store has the job: a start finds one that a stop or a crash left. */
export class ReprocessQueue implements RuntimeQueue {
  private stopping: AbortController | null = null;
  private ended: Promise<void> = Promise.resolve();
  private woken = false;
  private wakeUp = (): void => undefined;

  constructor(private readonly config: ReprocessQueueConfig) {}

  start(): void {
    if (this.stopping) return;
    const stopping = new AbortController();
    this.stopping = stopping;
    this.ended = this.ended.then(() => this.work(stopping.signal));
  }

  /** After a job is in the store. */
  wake(): void {
    this.woken = true;
    this.wakeUp();
  }

  /** The message under way ends first. */
  async stop(): Promise<void> {
    this.stopping?.abort();
    this.stopping = null;
    await this.ended;
  }

  /** The channel's halt signal is what ends the message under way. */
  halt(): Promise<void> {
    return this.stop();
  }

  private async work(stop: AbortSignal): Promise<void> {
    if (!(await settleUnlessAborted(this.config.recovered(), stop))) return;
    const run: ReprocessRun = { stop, job: null };
    let failures = 0;
    while (!stop.aborted) {
      this.woken = false;
      const next = await tryCatch(() => this.config.step(run));
      if (next.ok) {
        failures = 0;
        await this.rest(next.value, stop);
        continue;
      }
      failures += 1;
      logger.error({ channelId: this.config.channelId, ...errorInfo(next.error) }, 'A step of the reprocess job failed; it is tried again');
      await this.rest(retryWaitMs(failures, RETRY_MS), stop);
    }
  }

  private async rest(wait: number | 'NO_JOB', stop: AbortSignal): Promise<void> {
    if (wait === 0 || this.woken) return;
    const wake = new Promise<void>((resolve) => { this.wakeUp = resolve; });
    await (wait === 'NO_JOB' ? settleUnlessAborted(wake, stop) : settleWithin(wake, wait, stop));
  }
}
