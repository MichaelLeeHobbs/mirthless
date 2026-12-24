import { errorInfo, retryWaitMs, settleUnlessAborted } from '@galvanigraph/core-util';
import { WokenQueue } from '@galvanigraph/engine';
import { tryCatch } from 'stderr-lib';
import logger from './logger.js';

/** What a step gets, and what it leaves for the next. */
export interface ReprocessRun {
  readonly stop: AbortSignal;
  /** What it knows of the job it works on. */
  job: {
    readonly id: string;
    /** The position of the last item whose new message nothing here may run again: it ran, or crash recovery had its turn with it. */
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
export class ReprocessQueue extends WokenQueue {
  /** Kept over a stop: a message that ran before it is not run again after it. */
  private job: ReprocessRun['job'] = null;

  constructor(private readonly config: ReprocessQueueConfig) { super(); }

  protected async work(stop: AbortSignal): Promise<void> {
    if (!(await settleUnlessAborted(this.config.recovered(), stop))) return;
    let failures = 0;
    while (!stop.aborted) {
      this.woken = false;
      const next = await tryCatch(() => this.step(stop));
      if (next.ok) {
        failures = 0;
        if (next.value !== 0) await this.sleep(stop, next.value === 'NO_JOB' ? undefined : next.value);
        continue;
      }
      failures += 1;
      logger.error({ channelId: this.config.channelId, ...errorInfo(next.error) }, 'A step of the reprocess job failed; it is tried again');
      await this.sleep(stop, retryWaitMs(failures, RETRY_MS));
    }
  }

  private async step(stop: AbortSignal): Promise<number | 'NO_JOB'> {
    const run: ReprocessRun = { stop, job: this.job };
    try {
      return await this.config.step(run);
    } finally {
      this.job = run.job;
    }
  }
}
