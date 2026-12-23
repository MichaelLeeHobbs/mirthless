// Watches the memory of a test's process from a thread of its own, as a script can hold the main one. The heap
// limit does not count ArrayBuffers, and no other limit ends a process that has filled the machine (D-574).

import { writeSync } from 'node:fs';
import { workerData } from 'node:worker_threads';
import { TOO_MUCH_MEMORY } from './case-messages.js';

const SAMPLE_MS = 20;

/** Longer than the server lets a test run: for a script that no limit stops when the server is gone. */
const MAX_LIFE_MS = 30_000;

const { limitBytes } = workerData as { readonly limitBytes: number };

setInterval(() => {
  if (process.memoryUsage.rss() <= limitBytes) return;
  // Straight to the pipe: what a stream holds is lost with the process.
  writeSync(2, TOO_MUCH_MEMORY);
  process.kill(process.pid, 'SIGKILL');
}, SAMPLE_MS);

setTimeout(() => { process.kill(process.pid, 'SIGKILL'); }, MAX_LIFE_MS);
