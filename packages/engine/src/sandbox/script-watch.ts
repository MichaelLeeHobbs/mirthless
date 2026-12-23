// What the sandbox is running, in memory another thread can read while this one is stuck in it:
// node:vm's time limit does not stop every script.

/** [0] sequence, [1] the running script's limit in ms (0: none). */
const WORDS = { SEQUENCE: 0, LIMIT_MS: 1 } as const;

const words = new Int32Array(new SharedArrayBuffer(8));

export interface ScriptWatch {
  /** Changes at every sign of life. */
  readonly sequence: number;
  readonly limitMs: number;
}

/** Run a script's synchronous call, showing it while it runs. */
export function watchScript<T>(limitMs: number, run: () => T): T {
  Atomics.store(words, WORDS.LIMIT_MS, limitMs);
  Atomics.add(words, WORDS.SEQUENCE, 1);
  try {
    return run();
  } finally {
    Atomics.store(words, WORDS.LIMIT_MS, 0);
    Atomics.add(words, WORDS.SEQUENCE, 1);
  }
}

export function scriptWatchBuffer(): SharedArrayBuffer {
  return words.buffer as SharedArrayBuffer;
}

export function readScriptWatch(shared: SharedArrayBuffer): ScriptWatch {
  const read = new Int32Array(shared);
  return { sequence: Atomics.load(read, WORDS.SEQUENCE), limitMs: Atomics.load(read, WORDS.LIMIT_MS) };
}

export interface StuckLimits {
  readonly graceMs: number;
  readonly tickMs: number;
}

/**
 * Says when one script has run past its limit and the grace with no sign of life. A tick counts for
 * at most two intervals, so a suspended machine or a paused container does not count as running.
 */
export class StuckDetector {
  private sequence: number | null = null;
  private ranMs = 0;

  constructor(private readonly limits: StuckLimits) {}

  tick(watch: ScriptWatch, elapsedMs: number): boolean {
    if (watch.limitMs === 0 || watch.sequence !== this.sequence) {
      this.sequence = watch.sequence;
      this.ranMs = 0;
      return false;
    }
    this.ranMs += Math.min(elapsedMs, 2 * this.limits.tickMs);
    return this.ranMs > watch.limitMs + this.limits.graceMs;
  }
}
