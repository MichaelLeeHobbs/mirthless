// Which process a script gets. The channels share the processes, and one that loops or waits must
// leave the others some (D-574).

import { availableParallelism, totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';

export interface PoolLimits {
  /** The growth at which a process is ended. */
  readonly memoryLimitMb: number;
  readonly processes: number;
  /** In how many of them the scripts of one channel may compute at once. */
  readonly perChannel: number;
  /** What a script may leave, and what its calls under way may carry, by what the server needs to read it. */
  readonly crossingMb: number;
}

const MEMORY_LIMIT_MB = { MIN: 256, MAX: 1_024 } as const;
const PER_CHANNEL = { MIN: 2, MAX: 6 } as const;
const CHANNELS_AT_FULL_USE = 3;
/** What the server needs for itself. Both are resident memory from the soak test. */
const SERVER_MB = 448;
const PROCESS_MB = 96;
const MAX_CROSSING_MB = 256;
/** One script may fill no more of the server's heap, and all that one channel can compute at once no more than half. */
const HEAP_SHARES = 4;

export interface Machine {
  readonly cores: number;
  readonly memoryMb: number;
  /** That the server's heap may grow to. */
  readonly heapMb: number;
}

export function thisMachine(): Machine {
  // 0, or more than there is, without a limit.
  const container = process.constrainedMemory() || Infinity;
  return {
    cores: availableParallelism(),
    memoryMb: Math.min(totalmem(), container) / 2 ** 20,
    heapMb: getHeapStatistics().heap_size_limit / 2 ** 20,
  };
}

function clamp(value: number, { MIN, MAX }: { readonly MIN: number; readonly MAX: number }): number {
  return Math.min(MAX, Math.max(MIN, value));
}

export function poolLimits({ cores, memoryMb, heapMb }: Machine, memoryLimitMb?: number): PoolLimits {
  const wanted = CHANNELS_AT_FULL_USE * clamp(cores - 1, PER_CHANNEL);
  const processes = Math.max(CHANNELS_AT_FULL_USE, Math.min(wanted, Math.floor((memoryMb - SERVER_MB) / PROCESS_MB)));
  const perChannel = Math.floor(processes / CHANNELS_AT_FULL_USE);
  return {
    memoryLimitMb: memoryLimitMb ?? Math.floor(clamp(memoryMb / 4, MEMORY_LIMIT_MB)),
    processes,
    perChannel,
    crossingMb: Math.floor(Math.min(MAX_CROSSING_MB, heapMb / Math.max(HEAP_SHARES, 2 * perChannel))),
  };
}

export interface PooledRun {
  readonly channel: string;
  /** It has made its calls and does nothing until one is answered. */
  readonly waiting: boolean;
}

export interface PooledProcess {
  readonly runs: Iterable<PooledRun>;
}

function computes({ runs }: PooledProcess, channel?: string): boolean {
  for (const run of runs) if (!run.waiting && (channel === undefined || run.channel === channel)) return true;
  return false;
}

function isOnly({ runs }: PooledProcess, channel: string): boolean {
  for (const run of runs) if (run.channel !== channel) return false;
  return true;
}

function isEmpty({ runs }: PooledProcess): boolean {
  for (const _ of runs) return false;
  return true;
}

/** In how many processes the channel's scripts compute. */
export function shareOf(processes: Iterable<PooledProcess>, channel: string): number {
  let share = 0;
  for (const process of processes) if (computes(process, channel)) share += 1;
  return share;
}

/**
 * A process for a script of a channel that has some of its share left, `start` for a new one, or null
 * when it has to wait. One script that waits for a call shares its process before the pool is full only
 * with nobody: what ends a process ends every script in it.
 */
export function placeFor<P extends PooledProcess>(channel: string, ready: readonly P[], mayStart: boolean): P | 'start' | null {
  const empty = ready.find(isEmpty);
  if (empty) return empty;
  if (mayStart) return 'start';
  const free = ready.filter((process) => !computes(process));
  // Not only when the pool is busy with others: a script that waits for a channel's answer waits for that channel's scripts.
  return free.find((process) => isOnly(process, channel)) ?? free[0] ?? null;
}
