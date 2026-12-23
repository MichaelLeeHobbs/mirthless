import { describe, expect, it } from 'vitest';
import { placeFor, poolLimits, shareOf, thisMachine, type PooledProcess } from '../script-pool.js';

const process = (...runs: readonly string[]): PooledProcess => ({
  runs: runs.map((run) => ({ channel: run.replace('?', ''), waiting: run.endsWith('?') })),
});

describe('poolLimits', () => {
  it.each([
    ['a small container', { cores: 1, memoryMb: 512, heapMb: 256 }, { memoryLimitMb: 256, processes: 3, perChannel: 1, crossingMb: 64 }],
    ['one with room for more', { cores: 4, memoryMb: 1_024, heapMb: 560 }, { memoryLimitMb: 256, processes: 6, perChannel: 2, crossingMb: 140 }],
    ['one with less memory than that', { cores: 1, memoryMb: 200, heapMb: 100 }, { memoryLimitMb: 256, processes: 3, perChannel: 1, crossingMb: 25 }],
    ['a server of 4 cores', { cores: 4, memoryMb: 2_048, heapMb: 1_024 }, { memoryLimitMb: 512, processes: 9, perChannel: 3, crossingMb: 170 }],
    ['a large one', { cores: 64, memoryMb: 65_536, heapMb: 4_144 }, { memoryLimitMb: 1_024, processes: 18, perChannel: 6, crossingMb: 256 }],
  ])('leaves two thirds of the processes to the other channels, and half of the heap, on %s', (_, machine, limits) => {
    expect(poolLimits(machine)).toEqual(limits);
  });

  it('takes the memory limit that is set', () => {
    expect(poolLimits({ cores: 4, memoryMb: 2_048, heapMb: 1_024 }, 100).memoryLimitMb).toBe(100);
  });

  it('knows how much this machine has', () => {
    const { cores, memoryMb, heapMb } = thisMachine();
    expect(heapMb).toBeGreaterThan(64);
    expect(cores).toBeGreaterThanOrEqual(1);
    expect(memoryMb).toBeGreaterThan(64);
    expect(memoryMb).toBeLessThan(2 ** 24);
  });
});

describe('placeFor', () => {
  it('gives an empty process before it starts one', () => {
    const empty = process();
    expect(placeFor('a', [process('a'), empty], true)).toBe(empty);
  });

  it('starts one before two scripts share one', () => {
    expect(placeFor('a', [process('a?')], true)).toBe('start');
  });

  it('shares one where every script waits, of its own channel first', () => {
    const own = process('a?', 'a?');
    expect(placeFor('a', [process('b?'), process('a?', 'b?'), own], false)).toBe(own);
    const other = process('b?');
    expect(placeFor('a', [process('a'), other], false)).toBe(other);
  });

  it('lets a script wait while one computes in each process', () => {
    expect(placeFor('a', [process('a?', 'b'), process('b')], false)).toBeNull();
  });
});

describe('shareOf', () => {
  it('counts the processes in which a script of the channel computes', () => {
    expect(shareOf([process('a', 'a'), process('a?'), process('b'), process('b?', 'a')], 'a')).toBe(2);
  });
});
