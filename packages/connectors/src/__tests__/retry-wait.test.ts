import { describe, expect, it } from 'vitest';
import { PollBackoff } from '../retry-wait.js';

describe('PollBackoff', () => {
  /** Which of the next ticks poll, when each poll that is due fails. */
  function failingTicks(backoff: PollBackoff, ticks: number): number[] {
    const polled: number[] = [];
    for (let tick = 1; tick <= ticks; tick += 1) {
      if (!backoff.due()) continue;
      polled.push(tick);
      backoff.failed();
    }
    return polled;
  }

  it('lets more ticks pass after each failure, up to a minute', () => {
    const backoff = new PollBackoff(10_000);
    // The connect at the start.
    backoff.failed();
    expect(failingTicks(backoff, 27)).toEqual([1, 3, 7, 13, 19, 25]);
  });

  it('polls at every tick of an interval above a minute', () => {
    expect(failingTicks(new PollBackoff(120_000), 4)).toEqual([1, 2, 3, 4]);
  });

  it('begins again at the interval after a poll that worked', () => {
    const backoff = new PollBackoff(1_000);
    for (let i = 0; i < 5; i += 1) backoff.failed();
    backoff.worked();
    expect(failingTicks(backoff, 7)).toEqual([1, 2, 4]);
  });
});
