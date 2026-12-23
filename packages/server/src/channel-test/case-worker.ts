// The process that runs a test of a channel. It reads nothing of the server.

import { Worker } from 'node:worker_threads';
import { thrownText, UNREADABLE_ERROR, workerEntry } from '@galvanigraph/engine';
import type { CaseMessage } from './case-messages.js';
import { TEST_RUN_MEMORY_GROWTH_MB } from '../lib/test-run-limits.js';
import { notRun, runCase, type CaseJob } from './run-case.js';

/** The server reads it on its main thread. */
const MAX_RESULT_CHARS = 10 * 1024 * 1024;

/** Ends only once it is sent. */
function tell(message: CaseMessage, exitCode?: number): void {
  process.send?.(message, () => { if (exitCode !== undefined) process.exit(exitCode); });
}

// What a script threw and nothing caught. Its getters must not run here (see script-test-worker.ts).
const uncaught = (value: unknown): void => { tell({ type: 'FAILED', error: thrownText(value, UNREADABLE_ERROR) }, 1); };
process.on('unhandledRejection', uncaught);
process.on('uncaughtException', uncaught);
// The server stopped or crashed.
process.on('disconnect', () => { process.exit(1); });

const guard = workerEntry(import.meta.url, 'case-guard-worker');
new Worker(guard.url, {
  execArgv: guard.execArgv, env: guard.env, workerData: { limitBytes: process.memoryUsage.rss() + TEST_RUN_MEMORY_GROWTH_MB * 2 ** 20 },
}).once('online', () => { tell({ type: 'READY' }); });

process.once('message', (job: CaseJob) => {
  void runCase(job).then(
    (result) => {
      const fits = JSON.stringify(result).length <= MAX_RESULT_CHARS;
      tell({ type: 'DONE', result: fits ? result : notRun(`The result is larger than the ${String(MAX_RESULT_CHARS / 2 ** 20)} MB a test may give.`, result.durationMs) }, 0);
    },
    uncaught,
  );
});
