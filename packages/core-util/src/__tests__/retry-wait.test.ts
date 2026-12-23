import { describe, expect, it } from 'vitest';
import { retryWaitMs } from '../retry-wait.js';

describe('retryWaitMs', () => {
  it('doubles from the base up to a minute', () => {
    expect([1, 2, 3, 4, 5, 6].map((failures) => retryWaitMs(failures, 5_000))).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  });

  it('stays the base when that is above a minute', () => {
    expect([1, 2, 9].map((failures) => retryWaitMs(failures, 300_000))).toEqual([300_000, 300_000, 300_000]);
  });

  it('stays a minute after more failures than a number can double', () => {
    expect(retryWaitMs(5_000, 100)).toBe(60_000);
  });
});
