// The process that runs a test of a channel. It has none of the server's environment, and reads nothing of the server.

import { Worker } from 'node:worker_threads';
import { thrownText, UNREADABLE_ERROR, workerEntry } from '@galvanigraph/engine';
import type { CaseMessage } from './case-messages.js';
import { runCase, type CaseJob } from './run-case.js';

/** Beyond what the process has when it has loaded. */
const MAX_MEMORY_GROWTH_BYTES = 256 * 1024 * 1024;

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
  execArgv: guard.execArgv, env: guard.env, workerData: { limitBytes: process.memoryUsage.rss() + MAX_MEMORY_GROWTH_BYTES },
}).once('online', () => { tell({ type: 'READY' }); });

process.once('message', (job: CaseJob) => {
  void runCase(job).then(
    (result) => { tell({ type: 'DONE', result }, 0); },
    uncaught,
  );
});
