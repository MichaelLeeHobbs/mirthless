// The main thread of a script process with its guard, in a loop that no time limit stops.

import { Worker } from 'node:worker_threads';
import { GUARD_WORDS, residentMb, type GuardStart } from '../../script-process-protocol.js';
import { scriptWatchBuffer, watchScript } from '../../script-watch.js';
import { workerEntry } from '../../worker-entry.js';

const [limitMs = '', loopMs = ''] = process.argv.slice(2);
const runs = new Int32Array(new SharedArrayBuffer(8));
const start: GuardStart = {
  runs: runs.buffer as SharedArrayBuffer, watch: scriptWatchBuffer(), memoryLimitMb: 100_000, limits: { graceMs: 500, tickMs: 20 },
};
const entry = workerEntry(new URL('../../script-process.ts', import.meta.url).href, 'script-guard');
const guard = new Worker(entry.url, { workerData: start, execArgv: entry.execArgv, env: entry.env });
guard.once('message', () => {
  Atomics.store(runs, GUARD_WORDS.BEFORE_MB, residentMb());
  Atomics.store(runs, GUARD_WORDS.RUNS, 1);
  Atomics.notify(runs, GUARD_WORDS.RUNS);
  const end = Date.now() + Number(loopMs);
  watchScript(Number(limitMs), 'c', () => { while (Date.now() < end) { /* stuck */ } });
  process.exit(0);
});
