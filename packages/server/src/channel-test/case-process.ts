// Runs a test of a channel in a process of its own (D-603): only the operating system can end some scripts, and
// a fatal error of V8 in a thread ends the server with it (D-574).

import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workerEntry } from '@galvanigraph/engine';
import type { ChannelTestResult } from '@galvanigraph/core-models';
import { TEST_RUN_START_LIMIT_MS } from '../lib/test-run-limits.js';
import { TOO_MUCH_MEMORY, type CaseMessage } from './case-messages.js';
import { notRun, type CaseJob } from './run-case.js';

/** Every script of the channel, each within its own limit. */
const CASE_LIMIT_MS = 15_000;
/** The engine and the connectors take about 40 MB of it. */
const HEAP_MB = 128;
/** The time zone and the language of what a script writes. Nothing else of the server's environment, which holds its database URL and JWT secret. */
const PASSED_ON = /^(?:TZ|LANG|LC_\w+)$/;
/** V8 says that it is out of memory near the start of what it writes. */
const KEPT_ERROR_OUTPUT = 16 * 1024;

const MEMORY_TEXT = 'The channel used more memory than a test allows, and the test was stopped.';

export interface CaseLimits {
  readonly startMs: number;
  readonly caseMs: number;
}

const LIMITS: CaseLimits = { startMs: TEST_RUN_START_LIMIT_MS, caseMs: CASE_LIMIT_MS };

function start(): ChildProcess {
  const entry = workerEntry(import.meta.url, 'case-worker');
  return fork(fileURLToPath(entry.url), {
    execArgv: [...entry.execArgv, `--max-old-space-size=${String(HEAP_MB)}`],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => PASSED_ON.test(name))), ...entry.env },
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
}

/** Never rejects: a test that could not be run to its end is a result that says why. The process is gone when it resolves. */
export function runCaseInProcess(job: CaseJob, signal: AbortSignal, limits: CaseLimits = LIMITS): Promise<ChannelTestResult> {
  const began = performance.now();
  return new Promise((resolve) => {
    let result: ChannelTestResult | null = null;
    let errorOutput = '';
    const child = start();
    const end = (error: string): void => {
      result ??= notRun(error, Math.round(performance.now() - began));
      child.kill('SIGKILL');
    };
    let timer = setTimeout(() => {
      end(`The test could not start within ${String(limits.startMs / 1000)} s. The server may be busy; try again.`);
    }, limits.startMs);
    const left = (): void => { end('The test was stopped: nobody waits for its result.'); };
    signal.addEventListener('abort', left, { once: true });
    if (signal.aborted) left();

    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      if (errorOutput.length < KEPT_ERROR_OUTPUT) errorOutput += text;
    });
    child.on('message', (message: CaseMessage) => {
      if (message.type === 'READY') {
        clearTimeout(timer);
        timer = setTimeout(() => { end(`The test was stopped after ${String(limits.caseMs / 1000)} s.`); }, limits.caseMs);
        child.send(job);
      } else if (message.type === 'DONE') {
        result ??= message.result;
      } else {
        end(`The test failed: ${message.error}`);
      }
    });
    // Also when it could not be started, or was gone before it had its case.
    child.on('error', (error) => { end(`The test failed: ${error.message}`); });
    child.on('close', (code, killedBy) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', left);
      const outOfMemory = errorOutput.includes(TOO_MUCH_MEMORY) || errorOutput.includes('heap out of memory');
      resolve(result ?? notRun(
        outOfMemory ? MEMORY_TEXT : `The test ended unexpectedly (${killedBy ?? `exit code ${String(code)}`}).`,
        Math.round(performance.now() - began),
      ));
    });
  });
}
