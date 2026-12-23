// A thread of a script process that ends the process: its main thread is busy with the script when
// that is needed, and one that runs into its heap limit takes seconds to die (D-574).

import { writeSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { GUARD_WORDS, guardWords, residentMb, type GuardReason, type GuardStart } from './script-process-protocol.js';
import { readScriptWatch, StuckDetector } from './script-watch.js';

const STDERR = 2;

function endProcess(reason: GuardReason): void {
  try {
    writeSync(STDERR, guardWords(reason));
  } finally {
    process.kill(process.pid, 'SIGKILL');
  }
}

const { runs, watch, memoryLimitMb, limits } = workerData as GuardStart;
const words = new Int32Array(runs);
const running = (): boolean => Atomics.load(words, GUARD_WORDS.RUNS) > 0;
// Nobody writes to this one: a wait for it is a sleep that needs no event loop.
const never = new Int32Array(new SharedArrayBuffer(4));

parentPort?.postMessage('guarding');
for (;;) {
  Atomics.wait(words, GUARD_WORDS.RUNS, 0);
  const detector = new StuckDetector(limits);
  let last = performance.now();
  while (running()) {
    Atomics.wait(never, 0, 0, limits.tickMs);
    const now = performance.now();
    if (detector.tick(readScriptWatch(watch), now - last)) endProcess('time');
    last = now;
    if (running() && residentMb() - Atomics.load(words, GUARD_WORDS.BEFORE_MB) > memoryLimitMb) endProcess('memory');
  }
}
